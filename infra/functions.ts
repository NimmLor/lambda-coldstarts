import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  aotShimBundle,
  type BunVariant,
  buildBunBundle,
  type LambdaArch,
  lambdaArchs,
  needsAotShim,
  unavailableReason,
  versionFile,
} from './build'
import { createCmrFunctions } from './cmr'
import { buildCmrBundle, type CmrSpec, cmrHandler } from './cmr-build'
import { buildLlrtBundle, LLRT_HANDLER, type LlrtVariant, llrtUnavailableReason } from './llrt'

type NodeRuntime = 'nodejs22.x' | 'nodejs24.x' | 'nodejs26.x'
/** The runtimes Lambda Web Functions offer. */
export type WebRuntime = 'nodejs24.x' | 'nodejs26.x'

/**
 * A variant whose bundle this repo builds: one that runs on `provided.al2023`, or, with `cmr`, on a
 * customer-managed runtime, its runtime image and code built by infra/cmr-build.ts and deployed by
 * infra/cmr.ts.
 */
export type BuiltVariant =
  | { id: string; kind: 'bun'; variant: BunVariant }
  | { id: string; kind: 'llrt'; variant: LlrtVariant }
  | ({ id: string; kind: 'cmr' } & CmrSpec)

export type Variant =
  | BuiltVariant
  | { id: string; kind: 'node'; runtime: NodeRuntime }
  // A Lambda Web Function rather than a function, deployed by infra/web-function.ts.
  | { id: string; kind: 'web'; runtime: WebRuntime }
  // Lambda MicroVM images, deployed by infra/microvm.ts: Lambda's Node.js 24 container, or with
  // `bun`, src/microvm.ts as that Bun executable. At `sizes` in MB, or at infra/microvm.ts's.
  | { id: string; kind: 'microvm'; bun?: 'aot-trim'; sizes?: number[] }

export const VARIANTS: Variant[] = [
  { id: 'BunRuntime', kind: 'bun', variant: 'bun' },
  { id: 'BunCompile', kind: 'bun', variant: 'compile' },
  { id: 'BunCompileTrim', kind: 'bun', variant: 'compile-trim' },
  { id: 'BunCompileAot', kind: 'bun', variant: 'aot' },
  { id: 'BunCompileAotTrim', kind: 'bun', variant: 'aot-trim' },
  // The handler bundle as JavaScript, and as the bytecode `llrt compile` makes of it; see infra/llrt.ts.
  { id: 'Llrt', kind: 'llrt', variant: 'llrt' },
  { id: 'LlrtBytecode', kind: 'llrt', variant: 'llrt-bytecode' },
  // LLRT's Lambda builds that embed the common AWS SDK clients, and all of them.
  { id: 'LlrtStdSdk', kind: 'llrt', variant: 'llrt-std-sdk' },
  { id: 'LlrtFullSdk', kind: 'llrt', variant: 'llrt-full-sdk' },
  { id: 'Node22', kind: 'node', runtime: 'nodejs22.x' },
  { id: 'Node24', kind: 'node', runtime: 'nodejs24.x' },
  // Generally available since 2026-11-20, after a public preview from August 2026. The aws provider
  // pinned in sst.config.ts is the first SST can use that accepts it.
  { id: 'Node26', kind: 'node', runtime: 'nodejs26.x' },
  // Only on arm64, with the 2 GB every Web Function gets.
  { id: 'Node24Web', kind: 'web', runtime: 'nodejs24.x' },
  { id: 'Node26Web', kind: 'web', runtime: 'nodejs26.x' },
  // Only on arm64, at 0.5, 1 and 2 GB; see infra/microvm.ts.
  { id: 'Node24MicroVm', kind: 'microvm' },
  // Customer-managed runtimes; see infra/cmr.ts. Node24, BunRuntime and Llrt with the runtime in an
  // image rather than Lambda's or the function's .zip: the same Node.js image, the same bun
  // executable or LLRT build, on the same OS.
  { id: 'Node24Cmr', kind: 'cmr', runtime: 'node24' },
  // Node24Cmr's image with the Node.js 27 alpha in place of Node.js 24, which no Lambda runtime has.
  { id: 'Node27Cmr', kind: 'cmr', runtime: 'node27' },
  { id: 'BunRuntimeCmr', kind: 'cmr', runtime: 'bun' },
  { id: 'LlrtCmr', kind: 'cmr', runtime: 'llrt' },
  // BunRuntimeCmr on Bun's Alpine image instead.
  { id: 'BunRuntimeCmrAlpine', kind: 'cmr', runtime: 'bun-alpine' },
]

/** Tags every benchmarked function, which is how PerfMeasure's permissions pick them; see infra/perf.ts. */
export const BENCH_TAG = { key: 'bench', value: 'target' }

/** Settings every variant shares, so only the runtime and memory differ between them. */
const shared = (id: string, architecture: LambdaArch, memoryMb: number) => ({
  architecture,
  memory: `${memoryMb} MB` as const,
  timeout: '10 seconds' as const,
  url: true,
  environment: { VARIANT: id },
  tags: { [BENCH_TAG.key]: BENCH_TAG.value },
  // Live mode would route invocations to this machine, which measures nothing.
  dev: false as const,
})

/**
 * `LAMBDA_MEMORY=512,1769` deploys every variant with each of those MB; unset, with all of these.
 * 1769 MB is one full vCPU.
 */
const memorySizes = () => {
  const sizes = (process.env.LAMBDA_MEMORY ?? '128,256,512,1024,1769')
    .split(',')
    .map((mb) => Number(mb.trim()))
  const invalid = sizes.filter((mb) => !Number.isInteger(mb) || mb < 128 || mb > 10240)
  if (invalid.length)
    throw new Error(`LAMBDA_MEMORY must list MB from 128 to 10240, not ${invalid.join(', ')}`)
  return [...new Set(sizes)]
}

/** `VARIANTS=BunCompile,Node24` deploys just those; unset deploys all of them. */
export const selected = () => {
  const only = process.env.VARIANTS?.split(',').map((id) => id.trim())
  if (!only) return VARIANTS
  const unknown = only.filter((id) => !VARIANTS.some((v) => v.id === id))
  if (unknown.length) throw new Error(`Unknown VARIANTS: ${unknown.join(', ')}`)
  return VARIANTS.filter((v) => only.includes(v.id))
}

/**
 * With more than one architecture, each function's id says which it runs on: `BunCompileArm64`. With
 * more than one memory size, it then says how much it has: `BunCompileArm64M128`.
 */
const ARCH_SUFFIX: Record<LambdaArch, string> = { x86_64: 'X64', arm64: 'Arm64' }

/**
 * What Lambda's `_HANDLER` is: Bun's executables poll the Runtime API themselves, LLRT imports a
 * module. A customer-managed runtime gets it as its last argument, and decides what it means.
 */
export const handlerOf = (v: BuiltVariant) =>
  v.kind === 'cmr' ? cmrHandler(v.runtime) : v.kind === 'llrt' ? LLRT_HANDLER : 'bootstrap'

/** Why `v` can't be built on this host for `arch`, or `undefined` when it can. */
export const unavailable = (v: BuiltVariant, arch: LambdaArch) =>
  v.kind === 'bun'
    ? unavailableReason(v.variant, arch)
    : v.kind === 'llrt'
      ? llrtUnavailableReason(v.variant, arch)
      : // Nothing in a runtime image is compiled for the host, so any host builds either architecture.
        undefined

/** Builds `v` for `arch` into `bundle` and returns it; `cacheDir` keeps downloads between builds. */
export const buildBundle = (
  v: BuiltVariant,
  options: { bundle: string; arch: LambdaArch; cacheDir: string }
) =>
  v.kind === 'bun'
    ? buildBunBundle({ variant: v.variant, ...options })
    : v.kind === 'llrt'
      ? buildLlrtBundle({ variant: v.variant, ...options })
      : buildCmrBundle({ spec: v, ...options })

/** The file every built bundle of `v` has: its `bootstrap`, or its runtime image's Dockerfile. */
export const bundleMarker = (v: BuiltVariant) =>
  v.kind === 'cmr' ? path.join('runtime', 'Dockerfile') : 'bootstrap'

/**
 * The bundle of a Bun or LLRT variant: built on this host, or, with `BUN_BUNDLES`, the one
 * scripts/build-docker.ts left in `$BUN_BUNDLES/<arch>/<Variant>`. A string says why there is none.
 */
const bundleOf = (v: BuiltVariant, arch: LambdaArch) => {
  const prebuilt = process.env.BUN_BUNDLES
  if (prebuilt) {
    const bundle = path.resolve(prebuilt, arch, v.id)
    const marker = path.join(bundle, bundleMarker(v))
    if (existsSync(marker)) return { bundle }
    return { reason: `no ${marker}; bun run build builds it` }
  }
  const reason = unavailable(v, arch)
  if (reason) return { reason }
  return {
    bundle: buildBundle(v, {
      bundle: path.join($cli.paths.work, 'bun-lambda', arch, v.id),
      arch,
      cacheDir: path.join($cli.paths.work, 'bun-cache'),
    }),
  }
}

/** A deployed function: what PerfMeasure invokes it by, and its public URL. */
export type DeployedFunction = { name: $util.Output<string>; url: $util.Output<string> }

export const createFunctions = () => {
  const architectures = lambdaArchs()
  const memories = memorySizes()
  const functions: Record<string, DeployedFunction> = {}

  for (const architecture of architectures) {
    for (const v of selected()) {
      if (v.kind === 'web' || v.kind === 'microvm') continue
      // Built once, deployed at every memory size; see `needsAotShim` for the one exception.
      const { bundle, reason } =
        v.kind === 'node' ? { bundle: undefined, reason: undefined } : bundleOf(v, architecture)
      const version =
        bundle && existsSync(versionFile(bundle))
          ? readFileSync(versionFile(bundle), 'utf8')
          : undefined

      const idOf = (memoryMb: number) =>
        (architectures.length > 1 ? `${v.id}${ARCH_SUFFIX[architecture]}` : v.id) +
        (memories.length > 1 ? `M${memoryMb}` : '')

      if (v.kind === 'cmr') {
        if (!bundle) {
          console.warn(`Skipping ${v.id} on ${architecture}: ${reason}`)
          continue
        }
        // One runtime for every memory size, as a runtime publisher would share it.
        Object.assign(
          functions,
          createCmrFunctions({
            v,
            architecture,
            bundle,
            version,
            functions: memories.map((memoryMb) => {
              const { environment, tags } = shared(idOf(memoryMb), architecture, memoryMb)
              return { id: idOf(memoryMb), memoryMb, handler: handlerOf(v), environment, tags }
            }),
          })
        )
        continue
      }

      for (const memoryMb of memories) {
        const id = idOf(memoryMb)

        if (v.kind === 'node') {
          functions[id] = new sst.aws.Function(id, {
            ...shared(id, architecture, memoryMb),
            handler: 'src/node.handler',
            // SST's types stop at nodejs24.x; its builder passes any runtime through.
            runtime: v.runtime as 'nodejs24.x',
          })
          continue
        }

        if (!bundle) {
          console.warn(`Skipping ${id}: ${reason}`)
          continue
        }
        // An --aot executable starts behind the shim only at the sizes too small for it.
        const shimmed = v.kind === 'bun' && needsAotShim(v.variant, memoryMb)
        const sized = shimmed ? aotShimBundle(bundle) : bundle
        if (!existsSync(path.join(sized, bundleMarker(v)))) {
          console.warn(`Skipping ${id}: no ${sized}; bun run build builds it`)
          continue
        }
        functions[id] = new sst.aws.Function(id, {
          ...shared(id, architecture, memoryMb),
          bundle: sized,
          handler: handlerOf(v),
          runtime: 'provided.al2023',
          // What PerfMeasure records as the version, since the process can't tell: Bun reports
          // its release but not the commit, and LLRT not which of its builds it is.
          description: version,
        })
      }
    }
  }

  return functions
}
