/**
 * Builds the deployment bundle of each Bun variant: a directory whose `bootstrap` Lambda runs on
 * `provided.al2023`. Plain Node APIs only, so `sst.config.ts` and `scripts/build-local.ts` can
 * both call it.
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'

export type BunVariant = 'bun' | 'compile' | 'compile-trim' | 'aot' | 'aot-trim'
export type LambdaArch = 'x86_64' | 'arm64'

/** Relative to the repository root: SST bundles the config, so paths relative to this file don't survive. */
export const ENTRY = 'src/bun.ts'
const AOT_SHIM_SOURCE = 'infra/aot-shim.c'

/** The one Bun that builds every variant, and that the `bun` variant ships. */
export const bunBin = () => process.env.BUN_BIN || 'bun'

const run = (file: string, args: string[]) => execFileSync(file, args, { stdio: 'inherit' })
const read = (file: string, args: string[]) => execFileSync(file, args, { encoding: 'utf8' }).trim()

export const bunVersion = (bin: string) => read(bin, ['--version'])

/**
 * Where a build leaves what it was built with, e.g. `bun 1.5.0+9749a871a`: next to the
 * bundle rather than in it, so it doesn't add to what Lambda loads. infra/functions.ts deploys it
 * as the function's description.
 */
export const versionFile = (bundle: string) => `${bundle}.version`

export const toLambdaArch = (arch: string): LambdaArch => {
  if (arch === 'x64') return 'x86_64'
  if (arch === 'arm64') return 'arm64'
  throw new Error(`No Lambda architecture for ${arch}`)
}

/** `x86_64`, `arm64` or `x86_64,arm64`. */
export const parseLambdaArchs = (value: string): LambdaArch[] => {
  const archs = value.split(',').map((arch) => arch.trim())
  for (const arch of archs) {
    if (arch !== 'x86_64' && arch !== 'arm64') {
      throw new Error(`LAMBDA_ARCH must list x86_64 or arm64, not ${arch}`)
    }
  }
  return [...new Set(archs as LambdaArch[])]
}

/** `LAMBDA_ARCH`, or the build host's architecture, which the `--aot` variants can't escape. */
export const lambdaArchs = (): LambdaArch[] => {
  const fromEnv = process.env.LAMBDA_ARCH
  return fromEnv ? parseLambdaArchs(fromEnv) : [toLambdaArch(process.arch)]
}

/** The one architecture a build on this host is for. */
export const lambdaArch = (): LambdaArch => {
  const archs = lambdaArchs()
  if (archs.length > 1) {
    throw new Error(
      `Builds on this host take one LAMBDA_ARCH, not ${archs.join(',')}; bun run build builds both`
    )
  }
  return archs[0]!
}

const helpTexts = new Map<string, string>()

/**
 * `bun build` accepts flags it doesn't know without a word, so `--aot` or `--trim` on a Bun from
 * before 1.5 quietly builds a plain executable. Its help lists them once they're in.
 */
const supportsFlag = (bin: string, flag: string) => {
  let help = helpTexts.get(bin)
  if (help === undefined) {
    // Bun colors its help even when piped, so drop the ANSI codes before matching.
    help = stripVTControlCharacters(read(bin, ['build', '--help']))
    helpTexts.set(bin, help)
  }
  return new RegExp(`^\\s+${flag}\\s`, 'm').test(help)
}

/** The flags beyond `--compile` each variant needs from `bun build`. */
const NEEDED_FLAGS: Record<BunVariant, string[]> = {
  bun: [],
  compile: [],
  'compile-trim': ['--trim'],
  aot: ['--aot'],
  'aot-trim': ['--aot', '--trim'],
}

/** Why `variant` can't be built on this host for `arch`, or `undefined` when it can. */
export const unavailableReason = (variant: BunVariant, arch: LambdaArch) => {
  const needed = NEEDED_FLAGS[variant]
  if (!needed.length) return undefined
  if (needed.includes('--aot')) {
    if (process.platform !== 'linux') {
      return `--aot compiles for the build host only, and this host runs ${process.platform}`
    }
    if (toLambdaArch(process.arch) !== arch) {
      return `--aot can't cross-compile from ${toLambdaArch(process.arch)} to ${arch}`
    }
  }
  const bin = bunBin()
  const missing = needed.filter((flag) => !supportsFlag(bin, flag))
  if (missing.length) {
    return `${bin} (bun ${bunVersion(bin)}) has no ${missing.join(' or ')}; it needs Bun 1.5 or later`
  }
  return undefined
}

const assertAvailable = (variant: BunVariant, arch: LambdaArch) => {
  const reason = unavailableReason(variant, arch)
  if (reason) throw new Error(`Can't build the ${variant} variant: ${reason}`)
}

const writeBootstrap = (bundle: string, script: string) =>
  writeFileSync(path.join(bundle, 'bootstrap'), `#!/bin/sh\n${script}\n`, {
    mode: 0o755,
  })

/**
 * The Linux Bun executable the `bun` variant ships next to its bundle: the build host's own when it
 * is Linux on the same architecture, otherwise the same version from npm.
 */
export const linuxBunExecutable = (arch: LambdaArch, cacheDir: string) => {
  const bin = bunBin()
  if (process.platform === 'linux' && toLambdaArch(process.arch) === arch) {
    return read(bin, ['-e', 'process.stdout.write(process.execPath)'])
  }
  const version = bunVersion(bin)
  const pkg = `@oven/bun-linux-${arch === 'arm64' ? 'aarch64' : 'x64'}`
  const dir = path.join(cacheDir, `${pkg.replace('/', '-')}-${version}`)
  const executable = path.join(dir, 'package', 'bin', 'bun')
  if (!existsSync(executable)) {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    try {
      run('npm', ['pack', `${pkg}@${version}`, '--pack-destination', dir])
    } catch (error) {
      throw new Error(
        `No ${pkg}@${version} on npm. Build on Linux ${arch}, or use a released Bun.`,
        { cause: error }
      )
    }
    const tarball = readdirSync(dir).find((name) => name.endsWith('.tgz'))
    if (!tarball) throw new Error(`npm pack left no tarball in ${dir}`)
    run('tar', ['-xzf', path.join(dir, tarball), '-C', dir])
  }
  return executable
}

/**
 * The table the AOT runtime maps at startup, in MB. It maps it without MAP_NORESERVE and aborts
 * when that fails, and Linux refuses any one mapping larger than the machine's RAM.
 */
const AOT_TABLE_MB = 256

/**
 * Whether `variant` starts at `memoryMb` only with aot-shim.c preloaded: an `--aot` executable on
 * a Lambda with no more memory than the table it maps. Every other function runs its executable
 * as it is, without a shell and a preload ahead of it. 128 MB is known to need the shim; 256 MB
 * gets it because the table is as large as all of its memory.
 */
export const needsAotShim = (variant: BunVariant, memoryMb: number) =>
  (variant === 'aot' || variant === 'aot-trim') && memoryMb <= AOT_TABLE_MB

/**
 * Next to an `--aot` variant's `bundle`: the same executable behind the shim, for the sizes
 * `needsAotShim` names.
 */
export const aotShimBundle = (bundle: string) => `${bundle}.shim`

/**
 * Builds `aotShimBundle(bundle)` from the `bootstrap` executable in `bundle`: the executable as
 * `app`, aot-shim.c compiled, and a `bootstrap` that preloads the one into the other.
 */
const buildAotShimBundle = (bundle: string) => {
  const shimBundle = aotShimBundle(bundle)
  rmSync(shimBundle, { recursive: true, force: true })
  mkdirSync(shimBundle, { recursive: true })
  const executable = path.join(bundle, 'bootstrap')
  const app = path.join(shimBundle, 'app')
  try {
    // The same file twice: a link keeps it from doubling what dist/ and CI's artifact hold.
    linkSync(executable, app)
  } catch {
    copyFileSync(executable, app)
  }
  try {
    run(process.env.CC || 'cc', [
      '-shared',
      '-fPIC',
      '-O2',
      '-o',
      path.join(shimBundle, 'aot-shim.so'),
      path.resolve(AOT_SHIM_SOURCE),
    ])
  } catch (error) {
    throw new Error('An --aot build needs a C compiler ($CC or cc) for the Lambda AOT shim', {
      cause: error,
    })
  }
  writeBootstrap(shimBundle, 'LD_PRELOAD="${0%/*}/aot-shim.so" exec "${0%/*}/app"')
  return shimBundle
}

// Lambda's /var/task has neither, so a compiled executable shouldn't look for them on every cold start.
const NO_AUTOLOAD = ['--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig']

/** The `bun build` arguments of an `--aot` variant, short of `--outfile`; scripts/explain.ts adds `--explain`. */
export const aotBuildArgs = (variant: 'aot' | 'aot-trim', entry = path.resolve(ENTRY)) => [
  'build',
  entry,
  '--compile',
  '--aot',
  ...(variant === 'aot-trim' ? ['--trim'] : []),
  ...NO_AUTOLOAD,
]

/**
 * Builds `variant` into `bundle` (emptied first) and returns it. Every variant's `bootstrap` takes
 * its paths from `$0` rather than `$LAMBDA_TASK_ROOT`, so it runs outside Lambda as well. An
 * `--aot` variant gets `aotShimBundle(bundle)` as well, for the memory sizes that need the shim.
 */
export const buildBunBundle = ({
  variant,
  bundle,
  arch,
  cacheDir,
}: {
  variant: BunVariant
  bundle: string
  arch: LambdaArch
  /** Where downloaded Bun executables are kept between builds. */
  cacheDir: string
}) => {
  rmSync(bundle, { recursive: true, force: true })
  mkdirSync(bundle, { recursive: true })
  const entry = path.resolve(ENTRY)
  const target = `--target=bun-linux-${arch === 'arm64' ? 'arm64' : 'x64'}`
  const bin = bunBin()

  switch (variant) {
    case 'bun': {
      run(bin, [
        'build',
        entry,
        '--target=bun',
        '--format=esm',
        '--minify',
        '--outfile',
        path.join(bundle, 'index.js'),
      ])
      copyFileSync(linuxBunExecutable(arch, cacheDir), path.join(bundle, 'bun'))
      // /var/task is read-only, so skip the transpiler cache; --no-install keeps Bun off the network.
      writeBootstrap(
        bundle,
        'BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 exec "${0%/*}/bun" --no-install "${0%/*}/index.js"'
      )
      break
    }
    case 'compile':
    case 'compile-trim': {
      const trim = variant === 'compile-trim'
      assertAvailable(variant, arch)
      run(bin, [
        'build',
        entry,
        '--compile',
        ...(trim ? ['--trim'] : []),
        '--format=esm',
        '--minify',
        '--bytecode',
        target,
        ...NO_AUTOLOAD,
        '--outfile',
        path.join(bundle, 'bootstrap'),
      ])
      break
    }
    case 'aot':
    case 'aot-trim': {
      assertAvailable(variant, arch)
      run(bin, [...aotBuildArgs(variant, entry), '--outfile', path.join(bundle, 'bootstrap')])
      buildAotShimBundle(bundle)
      break
    }
  }
  // The version and the commit it was built from.
  writeFileSync(versionFile(bundle), `bun ${read(bin, ['--revision'])}`)
  return bundle
}

/** The HTTP server a MicroVM runs; see infra/microvm.ts. */
export const MICROVM_ENTRY = 'src/microvm.ts'

/**
 * src/microvm.ts as a `variant` executable, `app` in `bundle` (emptied first), for a MicroVM image,
 * and returns `bundle`. A MicroVM is a whole VM with 512 MB at least, more than the table
 * aot-shim.c is there for, so the executable runs without it.
 */
export const buildMicrovmServer = ({
  variant,
  bundle,
  arch,
}: {
  variant: 'aot-trim'
  bundle: string
  arch: LambdaArch
}) => {
  assertAvailable(variant, arch)
  rmSync(bundle, { recursive: true, force: true })
  mkdirSync(bundle, { recursive: true })
  const bin = bunBin()
  run(bin, [
    ...aotBuildArgs(variant, path.resolve(MICROVM_ENTRY)),
    '--outfile',
    path.join(bundle, 'app'),
  ])
  writeFileSync(versionFile(bundle), `bun ${read(bin, ['--revision'])}`)
  return bundle
}
