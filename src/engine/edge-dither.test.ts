import { describe, expect, it } from 'vitest'
import { applyEdgeDither, ditherParamsFor, grainThreshold, maybeDitherEdges } from './edge-dither'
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

describe('grainThreshold', () => {
  it('stays in [0, 1) and averages about 0.5', () => {
    let sum = 0
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const t = grainThreshold(x, y)
      expect(t).toBeGreaterThanOrEqual(0)
      expect(t).toBeLessThan(1)
      sum += t
    }
    expect(sum / 4096).toBeCloseTo(0.5, 1)
  })
})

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
    expect(ditherParamsFor(on, 1000, 10)).toEqual({ bandPx: 10, grainPx: 1 })
    expect(ditherParamsFor(on, 3000, 10)).toEqual({ bandPx: 30, grainPx: 3 })
    // Grain clamps to one pixel at low resolution.
    expect(ditherParamsFor(on, 200, 10)!.grainPx).toBe(1)
  })

  it('returns the input unchanged when off', () => {
    const ld = split(20, 20)
    expect(maybeDitherEdges(ld, DEFAULT_SPOT_SETTINGS, 1)).toBe(ld)
  })
})
