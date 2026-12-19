import { expect, test } from 'bun:test'
import { aotShimBundle, needsAotShim } from './build'

test('only an --aot executable on a Lambda no larger than its 256 MB table gets the shim', () => {
  const sizes = [128, 256, 512, 1024, 1769]
  expect(sizes.filter((mb) => needsAotShim('aot', mb))).toEqual([128, 256])
  expect(sizes.filter((mb) => needsAotShim('aot-trim', mb))).toEqual([128, 256])
  for (const variant of ['bun', 'compile', 'compile-trim'] as const) {
    expect(sizes.filter((mb) => needsAotShim(variant, mb))).toEqual([])
  }
})

test('the shim bundle sits next to the bundle it wraps', () => {
  expect(aotShimBundle('dist/arm64/BunCompileAot')).toBe('dist/arm64/BunCompileAot.shim')
})
