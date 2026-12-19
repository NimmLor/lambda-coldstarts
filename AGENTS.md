# lambda-coldstarts

Benchmarks Lambda cold starts across Bun, LLRT and Node. Layout, commands and env vars live in
`README.md`.

## Checks

- Before committing, run what CI runs: `bun run typecheck`, `bun lint --max-warnings 0`,
  `bun fmt --check`, `bun test`. Type check with `bun check`, never `tsc`.
- `typescript` is pinned to the exact version `bun check` matches, for editors:
  `bun -p process.versions.typescript`. Bump it and `@types/bun` together with the Bun in
  `infra/build-image.sh`.
- Commit titles are plain imperative sentences (`Give the site a social preview image`), no
  Conventional Commit prefix.

## Variants

- A new variant goes in `VARIANTS` in `infra/functions.ts`, `VARIANTS` in `web/src/data.ts` and a
  `--color-line-<id>` in `web/src/tokens.css`.
- A Web Function variant (`kind: 'web'`) is deployed by `infra/web-function.ts` and measured by
  `src/perf/web.ts`; give it `web` in `web/src/data.ts`.
- A MicroVM variant (`kind: 'microvm'`) is deployed by `infra/microvm.ts` and measured by
  `src/perf/microvm.ts`; give it `microvm` in `web/src/data.ts`. It resumes a snapshot, so its
  samples have no `initMs`: the site shows it only in its MicroVMs tab, by `roundTripMs`.
- A customer-managed runtime variant (`kind: 'cmr'`) is built by `infra/cmr-build.ts` and deployed
  by `infra/cmr.ts`; give it `cmr` with the variant it repackages in `web/src/data.ts`. Its
  Dockerfile runs nothing on the target architecture: it copies files, and `RUN`s only in a
  `--platform=$BUILDPLATFORM` stage. So either architecture builds anywhere without QEMU.
- One Bun builds every Bun variant: the release `infra/build-image.sh` pins. No canary, and no
  second Bun for some variants.
- An `--aot` executable is its bundle's `bootstrap`. The AOT shim goes only where it's needed: a
  second bundle, `<Variant>.shim`, for the memory sizes `needsAotShim` in `infra/build.ts` names.
- A Bun flag a variant needs goes in `NEEDED_FLAGS` in `infra/build.ts`: a Bun from before the flag
  accepts it silently and would build a plain executable under the variant's name.

## Site

- Self-host everything in `web/`: no Google Fonts, CDNs or third-party scripts, icons or styles,
  whatever the hallmark skill suggests. Fonts are woff2 files in `web/fonts`, icons SVGs in
  `web/src/icons`.
- Give every new page the same-origin Content-Security-Policy `<meta>` the others carry, and add
  it to the entrypoints in `web/build.ts`.
