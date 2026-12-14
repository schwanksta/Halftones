import { describe, expect, it } from 'vitest'
import { applyEdgeDither, ditherParamsFor, maybeDitherEdges, stampScatter, plateScatterOverlays, previewScatterScale, upscaleLabels } from './edge-dither'
import type { SpotLabelData } from './spot-separation'
import { DEFAULT_SPOT_SETTINGS } from '../types'

/** Two inks split down the middle: label 0 on the left half, 1 on the right. */
function split(width: number, height: number, opts: { leftValue?: number; rightValue?: number; paperCol?: number } = {}): SpotLabelData {
  const n = width * height
  const labels = new Int32Array(n)
  const values = new Uint8ClampedArray(n)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const right = x >= width / 2
      labels[i] = opts.paperCol !== undefined && x === opts.paperCol ? -1 : right ? 1 : 0
      values[i] = right ? (opts.rightValue ?? 20) : (opts.leftValue ?? 200)
    }
  }
  return {
    width, height, labels, values,
    labColorIds: ['a', 'b'], labColorL: [80, 20],
    backgroundChannels: new Map(),
  }
}

/** Fraction of column x owned by `label`. */
const coverage = (ld: SpotLabelData, x: number, label: number) => {
  let c = 0
  for (let y = 0; y < ld.height; y++) if (ld.labels[y * ld.width + x] === label) c++
  return c / ld.height
}

describe('applyEdgeDither', () => {
  const W = 80, H = 200, band = 10

  it('ramps coverage across the band and leaves the interior alone', () => {
    const out = applyEdgeDither(split(W, H), { bandPx: band, grainPx: 1 })
    // Far from the boundary: untouched.
    expect(coverage(out, 5, 0)).toBe(1)
    expect(coverage(out, W - 5, 1)).toBe(1)
    // Next to the boundary: roughly half and half on both sides.
    expect(coverage(out, W / 2 - 1, 0)).toBeGreaterThan(0.35)
    expect(coverage(out, W / 2 - 1, 0)).toBeLessThan(0.65)
    expect(coverage(out, W / 2, 1)).toBeGreaterThan(0.35)
    expect(coverage(out, W / 2, 1)).toBeLessThan(0.65)
    // Partway in: mostly the column's own ink.
    const mid = coverage(out, W / 2 - 1 - band / 2, 0)
    expect(mid).toBeGreaterThan(0.65)
    expect(mid).toBeLessThan(0.95)
    expect(out.presmoothed).toBe(true)
  })

  it('carries the neighbouring ink\'s tone with a switched pixel', () => {
    const out = applyEdgeDither(split(W, H, { leftValue: 200, rightValue: 20 }), { bandPx: band, grainPx: 1 })
    for (let i = 0; i < out.labels.length; i++) {
      expect(out.values[i]).toBe(out.labels[i] === 1 ? 20 : 200)
    }
  })

  it('never dithers into paper', () => {
    const src = split(W, H, { paperCol: W / 2 - 3 })
    const out = applyEdgeDither(src, { bandPx: band, grainPx: 1 })
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x
        expect(out.labels[i] < 0).toBe(src.labels[i] < 0)
      }
    }
  })

  it('switches whole grain cells together away from the boundary contour', () => {
    const out = applyEdgeDither(split(W, H), { bandPx: 40, grainPx: 4 })
    // Pixels in the same 4×4 cell on the same side share a threshold; with a
    // wide band the probability barely changes across a cell, so most cells
    // are uniform.
    let uniform = 0, total = 0
    for (let cy = 0; cy < H / 4; cy++) for (let cx = 0; cx < W / 8; cx++) {
      const first = out.labels[cy * 4 * W + cx * 4]
      let same = true
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
        if (out.labels[(cy * 4 + y) * W + cx * 4 + x] !== first) same = false
      }
      total++
      if (same) uniform++
    }
    expect(uniform / total).toBeGreaterThan(0.8)
  })

  it('one-way: only the lighter ink scatters, into the darker side', () => {
    // Label 0 (left) is lighter (L 80) than label 1 (right, L 20).
    const out = applyEdgeDither(split(W, H), { bandPx: band, grainPx: 1, lighterOnly: true })
    // The light side keeps every pixel.
    for (let x = 0; x < W / 2; x++) expect(coverage(out, x, 0)).toBe(1)
    // The dark side takes light specks near the boundary, none deep inside.
    expect(coverage(out, W / 2, 0)).toBeGreaterThan(0.35)
    expect(coverage(out, W - 5, 0)).toBe(0)
  })

  it('leaves hand-edited pixels as they are', () => {
    const src = split(W, H)
    src.painted = new Uint32Array(W * H).fill(1)
    const out = applyEdgeDither(src, { bandPx: band, grainPx: 1 })
    expect(Array.from(out.labels)).toEqual(Array.from(src.labels))
  })
})

describe('ditherParamsFor / maybeDitherEdges', () => {
  const on = { ...DEFAULT_SPOT_SETTINGS, ditherEdges: true, ditherWidthInches: 0.1, ditherGrainInches: 0.01 }

  it('is off unless enabled, and off under mosaic', () => {
    expect(ditherParamsFor(DEFAULT_SPOT_SETTINGS, 1000, 10)).toBeNull()
    expect(ditherParamsFor({ ...on, mosaic: true }, 1000, 10)).toBeNull()
  })

  it('converts inches to label-field pixels from width', () => {
    expect(ditherParamsFor(on, 1000, 10)).toEqual({ bandPx: 10, grainPx: 1, lighterOnly: false })
    expect(ditherParamsFor(on, 3000, 10)).toEqual({ bandPx: 30, grainPx: 3, lighterOnly: false })
    // Grain clamps to one pixel at low resolution.
    expect(ditherParamsFor(on, 200, 10)!.grainPx).toBe(1)
  })

  it('maps Light into dark to a one-way scatter', () => {
    expect(ditherParamsFor({ ...on, ditherDirection: 'lightIntoDark' }, 1000, 10)!.lighterOnly).toBe(true)
  })

  it('returns the input unchanged when off', () => {
    const ld = split(20, 20)
    expect(maybeDitherEdges(ld, DEFAULT_SPOT_SETTINGS, 1)).toBe(ld)
  })
})

describe('stampScatter / scatterOverlay', () => {
  const plate = (inks: number[]) => {
    const img = { width: inks.length, height: 1, data: new Uint8ClampedArray(inks.length * 4) } as ImageData
    inks.forEach((ink, i) => { img.data.fill(ink ? 0 : 255, i * 4, i * 4 + 3); img.data[i * 4 + 3] = 255 })
    return img
  }
  const inkOf = (img: ImageData) => Array.from({ length: img.width }, (_, i) => (img.data[i * 4] < 128 ? 1 : 0))

  it('stamps only where the dithered plate differs from the undithered one', () => {
    const base = plate([1, 1, 0, 0])
    const dithered = plate([1, 0, 1, 0])
    // A vector fill that slightly disagrees with base at pixel 3 (anti-aliasing):
    // untouched, since base and dither agree there.
    const target = plate([1, 1, 0, 1])
    stampScatter(target, base, dithered)
    expect(inkOf(target)).toEqual([1, 0, 1, 1])
  })

})

describe('preview scatter overlay', () => {
  ;(globalThis as Record<string, unknown>).ImageData ??= class {
    data: Uint8ClampedArray
    constructor(public width: number, public height: number) { this.data = new Uint8ClampedArray(width * height * 4) }
  }
  // Three inks: 0 light, 1 mid, 2 dark. Pixel 0: 2 → 0, pixel 1: unchanged.
  const ld = (labels: number[]): SpotLabelData => ({
    width: labels.length, height: 1, labels: Int32Array.from(labels), values: new Uint8ClampedArray(labels.length),
    labColorIds: ['a', 'b', 'c'], labColorL: [90, 50, 10], backgroundChannels: new Map(),
  })
  const all = new Set(['a', 'b', 'c'])
  const px = (img: ImageData | undefined, i: number) => (img ? [img.data[i * 4], img.data[i * 4 + 3]] : undefined)

  it('knockout: adds the new owner, removes the old', () => {
    const o = plateScatterOverlays(ld([2, 1]), ld([0, 1]), all, { mode: 'knockout', manualOrder: false, reach: false })
    expect(px(o.get('a'), 0)).toEqual([0, 255])
    expect(px(o.get('c'), 0)).toEqual([255, 255])
    expect(o.has('b')).toBe(false)
    expect(px(o.get('a'), 1)).toEqual([0, 0])
  })

  it('build-up: removes the darker plates, the lighter ones already print there', () => {
    const o = plateScatterOverlays(ld([2, 1]), ld([0, 1]), all, { mode: 'buildup', manualOrder: false, reach: false })
    expect(o.has('a')).toBe(false)
    expect(px(o.get('b'), 0)).toEqual([255, 255])
    expect(px(o.get('c'), 0)).toEqual([255, 255])
  })

  it('only builds overlays for the requested plates', () => {
    const o = plateScatterOverlays(ld([2]), ld([0]), new Set(['a']), { mode: 'knockout', manualOrder: false, reach: false })
    expect([...o.keys()]).toEqual(['a'])
  })

  it('upscales until a grain is a few pixels, within a pixel budget', () => {
    const spot = { ...DEFAULT_SPOT_SETTINGS, ditherGrainInches: 0.008 }
    // 1000 px over 10" = 100 ppi → grain 0.8 px → ×4 for ≥ 3 px.
    expect(previewScatterScale(spot, 1000, 500, 10)).toBe(4)
    expect(previewScatterScale(spot, 1000, 800, 10)).toBe(3)   // budget: √(8M / 0.8M) → 3
    // Already coarse enough.
    expect(previewScatterScale(spot, 6000, 4000, 10)).toBe(1)
    // Big image: capped by the budget.
    expect(previewScatterScale(spot, 2000, 2000, 40)).toBe(1)
  })

  it('upscales labels nearest-neighbour', () => {
    const up = upscaleLabels({ ...ld([0, 2]), width: 2 }, 2)
    expect(up.width).toBe(4)
    expect(Array.from(up.labels)).toEqual([0, 0, 2, 2, 0, 0, 2, 2])
  })
})
