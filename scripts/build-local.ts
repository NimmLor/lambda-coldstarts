/**
 * Builds every Bun and LLRT variant into ./dist/<arch>/<Variant> and, on Linux, runs each `bootstrap` against a
 * fake Lambda Runtime API: a quick check that a bundle starts and answers before deploying it, an
 * --aot variant's with and without its shim. The customer-managed runtime variants build their
 * runtime image's context and their code, and the ones whose runtime runs here get the same check.
 * On arm64, it builds the MicroVMs' Bun servers too, and asks each for a report over HTTP.
 *
 *   bun scripts/build-local.ts [BunCompile ...]
 */
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { serve } from 'bun'
import {
  aotShimBundle,
  buildMicrovmServer,
  lambdaArch,
  toLambdaArch,
  unavailableReason,
} from '../infra/build'
import { runsLocally } from '../infra/cmr-build'
import { buildBundle, handlerOf, unavailable, VARIANTS } from '../infra/functions'

const arch = lambdaArch()
const canRun = process.platform === 'linux' && toLambdaArch(process.arch) === arch
const wanted = process.argv.slice(2)

const dirSize = async (dir: string) => {
  let total = 0
  for await (const file of new Bun.Glob('*').scan({ cwd: dir, onlyFiles: true })) {
    total += (await stat(path.join(dir, file))).size
  }
  return total
}

/**
 * What `/lambda-entrypoint.sh` of Lambda's base images does when the Runtime API is there: it sets
 * `_HANDLER` from its one argument and execs `/var/runtime/bootstrap` without it, here `$0`.
 */
const BASE_IMAGE_ENTRYPOINT = 'export _HANDLER="$1"; exec "$0"'

/**
 * How Lambda starts a customer-managed runtime from `runtimeDir`: its Dockerfile's ENTRYPOINT, or
 * else the base image's entrypoint script, with the handler as the only argument.
 */
const cmrCommand = async (runtimeDir: string, handler: string) => {
  const bootstrap = path.join(runtimeDir, 'bootstrap')
  const dockerfile = await Bun.file(path.join(runtimeDir, 'Dockerfile')).text()
  const entrypoint = dockerfile.match(/^ENTRYPOINT (\[.*\])$/m)?.[1]
  if (!entrypoint) return ['sh', '-c', BASE_IMAGE_ENTRYPOINT, bootstrap, handler]
  const [file] = JSON.parse(entrypoint) as string[]
  if (file !== '/var/runtime/bootstrap') throw new Error(`Can't run ENTRYPOINT ${entrypoint} here`)
  return [bootstrap, handler]
}

/**
 * Starts `bootstrap` with the code in `taskRoot`, hands it two events and measures until it asks
 * for the first one. A customer-managed runtime's bootstrap lives in `runtimeDir` and starts as
 * `cmrCommand` says, without the `_HANDLER` Lambda sets for the others.
 */
const smokeTest = async ({
  bootstrap,
  taskRoot,
  runtimeDir,
  handler,
  variant,
}: {
  bootstrap: string
  taskRoot: string
  runtimeDir?: string
  handler: string
  variant: string
}) => {
  const events = [{ rawPath: '/cold' }, { rawPath: '/warm' }]
  const responses: unknown[] = []
  let firstNextMs = 0
  const started = performance.now()
  let done!: () => void
  const finished = new Promise<void>((resolve) => (done = resolve))

  const server = serve({
    port: 0,
    async fetch(request: Request) {
      const { pathname } = new URL(request.url)
      if (pathname.endsWith('/next')) {
        firstNextMs ||= performance.now() - started
        const event = events.shift()
        if (!event) {
          done()
          return new Response('done', { status: 500 })
        }
        return Response.json(event, {
          headers: {
            'lambda-runtime-aws-request-id': crypto.randomUUID(),
            'lambda-runtime-deadline-ms': String(Date.now() + 10_000),
            'lambda-runtime-invoked-function-arn': 'arn:aws:lambda:local:0:function:smoke',
          },
        })
      }
      responses.push(await request.json())
      return new Response(null, { status: 202 })
    },
  })

  const command = runtimeDir ? await cmrCommand(runtimeDir, handler) : [bootstrap]
  const child = Bun.spawn(command, {
    env: {
      PATH: process.env.PATH,
      AWS_LAMBDA_RUNTIME_API: `127.0.0.1:${server.port}`,
      AWS_LAMBDA_FUNCTION_MEMORY_SIZE: '1769',
      // As Lambda sets them. LLRT serves invocations only with `_HANDLER`, and imports it from
      // here; a customer-managed runtime gets none and sets its own.
      ...(!runtimeDir && { _HANDLER: handler }),
      LAMBDA_TASK_ROOT: taskRoot,
      ...(runtimeDir && { LAMBDA_RUNTIME_DIR: runtimeDir }),
      VARIANT: variant,
    },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  await Promise.race([finished, child.exited, Bun.sleep(15_000)])
  child.kill()
  server.stop(true)

  const cold = responses[0] as { body?: string } | undefined
  if (!cold?.body) throw new Error(`${bootstrap} answered nothing`)
  const report = JSON.parse(cold.body)
  return {
    initMs: Math.round(firstNextMs * 10) / 10,
    startupMs: report.container.startupMs,
    rssMb: report.memory.rssMb,
    runtime: report.runtime,
    answered: responses.length,
  }
}

const rows: Record<string, unknown>[] = []
for (const v of VARIANTS) {
  // Only Bun, LLRT and the customer-managed runtimes have a bundle this repo builds.
  if (
    (v.kind !== 'bun' && v.kind !== 'llrt' && v.kind !== 'cmr') ||
    (wanted.length && !wanted.includes(v.id))
  )
    continue
  const reason = unavailable(v, arch)
  if (reason) {
    console.warn(`Skipping ${v.id}: ${reason}`)
    continue
  }
  const bundle = buildBundle(v, {
    bundle: path.resolve('dist', arch, v.id),
    arch,
    cacheDir: path.resolve('dist', '.cache'),
  })
  if (v.kind === 'cmr') {
    const [code, runtime] = ['code', 'runtime'].map((dir) => path.join(bundle, dir)) as [
      string,
      string,
    ]
    // The bundle is the function's .zip; the runtime image adds what its Dockerfile copies.
    const row: Record<string, unknown> = {
      variant: v.id,
      bundleMb: Math.round(((await dirSize(code)) / 1024 / 1024) * 10) / 10,
    }
    if (canRun && runsLocally(v.runtime)) {
      Object.assign(
        row,
        await smokeTest({
          bootstrap: path.join(runtime, 'bootstrap'),
          taskRoot: code,
          runtimeDir: runtime,
          handler: handlerOf(v),
          variant: v.id,
        })
      )
    }
    rows.push(row)
    continue
  }
  const row: Record<string, unknown> = {
    variant: v.id,
    bundleMb: Math.round(((await dirSize(bundle)) / 1024 / 1024) * 10) / 10,
  }
  if (canRun) {
    Object.assign(
      row,
      await smokeTest({
        bootstrap: path.join(bundle, 'bootstrap'),
        taskRoot: bundle,
        handler: handlerOf(v),
        variant: v.id,
      })
    )
  }
  rows.push(row)
  // An --aot variant's second bundle, which the smallest sizes deploy: the same check, through
  // its shell bootstrap and with the shim preloaded.
  const shimBundle = aotShimBundle(bundle)
  if (await Bun.file(path.join(shimBundle, 'bootstrap')).exists()) {
    const shimRow: Record<string, unknown> = {
      variant: `${v.id}, with shim`,
      bundleMb: Math.round(((await dirSize(shimBundle)) / 1024 / 1024) * 10) / 10,
    }
    if (canRun) {
      Object.assign(
        shimRow,
        await smokeTest({
          bootstrap: path.join(shimBundle, 'bootstrap'),
          taskRoot: shimBundle,
          handler: handlerOf(v),
          variant: v.id,
        })
      )
    }
    rows.push(shimRow)
  }
}

/** Starts a MicroVM's server and asks it for a report, as the MicroVM's first request would. */
const smokeTestServer = async (bundle: string) => {
  const app = path.join(bundle, 'app')
  const child = Bun.spawn([app], {
    env: { PATH: process.env.PATH, VARIANT: path.basename(bundle) },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  try {
    const deadline = Date.now() + 15_000
    for (;;) {
      // src/microvm.ts listens on the port Lambda routes to.
      const response = await fetch('http://127.0.0.1:8080/perf').catch(() => undefined)
      if (response?.ok) {
        const report = JSON.parse(await response.text())
        return {
          startupMs: report.container.startupMs,
          rssMb: report.memory.rssMb,
          runtime: report.runtime,
          answered: 1,
        }
      }
      if (Date.now() > deadline || child.exitCode !== null)
        throw new Error(`${app} answered nothing`)
      await Bun.sleep(100)
    }
  } finally {
    child.kill()
  }
}

// MicroVMs run on arm64 only.
for (const v of arch === 'arm64' ? VARIANTS : []) {
  if (v.kind !== 'microvm' || !v.bun || (wanted.length && !wanted.includes(v.id))) continue
  const reason = unavailableReason(v.bun, arch)
  if (reason) {
    console.warn(`Skipping ${v.id}: ${reason}`)
    continue
  }
  const bundle = buildMicrovmServer({
    variant: v.bun,
    bundle: path.resolve('dist', arch, v.id),
    arch,
  })
  const row: Record<string, unknown> = {
    variant: v.id,
    bundleMb: Math.round(((await dirSize(bundle)) / 1024 / 1024) * 10) / 10,
  }
  if (canRun) Object.assign(row, await smokeTestServer(bundle))
  rows.push(row)
}

console.table(rows)
if (!canRun) console.log(`Built for ${arch}; this host can't run them.`)
