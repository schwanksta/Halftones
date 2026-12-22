import { describe, expect, it } from 'vitest'
import { applyEdgeDither, ditherParamsFor, maybeDitherEdges, stampScatter, plateScatterOverlays, previewScatterOverlays } from './edge-dither'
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

  it('density scales how many grains switch', () => {
    const src = split(W, H)
    const full = applyEdgeDither(src, { bandPx: band, grainPx: 1 })
    const sparse = applyEdgeDither(src, { bandPx: band, grainPx: 1, density: 0.2 })
    const switched = (ld: SpotLabelData) => coverage(ld, W / 2, 0) + coverage(ld, W / 2 - 1, 1)
    expect(switched(sparse)).toBeGreaterThan(0)
    expect(switched(sparse)).toBeLessThan(switched(full) * 0.35)
    // Same thresholds, lower bar: every sparse switch is also a full switch.
    for (let i = 0; i < src.labels.length; i++) {
      if (sparse.labels[i] !== src.labels[i]) expect(full.labels[i]).toBe(sparse.labels[i])
    }
  })

  it('round grains: isolated grains are discs of about the cell\'s area', () => {
    const g = 12
    const out = applyEdgeDither(split(240, 240), { bandPx: 60, grainPx: g, density: 0.15, round: true, lighterOnly: true })
    // Collect switched pixels (label 0 inside the right half) by grain cell.
    const cells = new Map<string, { n: number; corner: boolean }>()
    for (let y = 0; y < 240; y++) for (let x = 120 + g; x < 240; x++) {
      if (out.labels[y * 240 + x] !== 0) continue
      const key = `${Math.floor(x / g)},${Math.floor(y / g)}`
      const c = cells.get(key) ?? { n: 0, corner: false }
      c.n++
      const lx = x % g, ly = y % g
      if ((lx === 0 || lx === g - 1) && (ly === 0 || ly === g - 1)) c.corner = true
      cells.set(key, c)
    }
    const full = [...cells.values()].filter((c) => c.n > g * g * 0.6)
    expect(full.length).toBeGreaterThan(0)
    // A disc never covers its cell's corners; a square grain would.
    for (const c of full) expect(c.corner).toBe(false)
  })

  it('two-way: a grain straddling the boundary never swaps its halves', () => {
    // Boundary at x = 42; 5 px cells, so cell 40–44 straddles it. If both sides
    // fired on the same threshold, its left half would take the right ink and
    // its right half the left ink, tracing a ragged line along the boundary.
    const w = 84, h = 400, g = 5
    const out = applyEdgeDither(split(w, h), { bandPx: 20, grainPx: g })
    let leftOnly = 0, rightOnly = 0
    for (let cy = 0; cy < h / g; cy++) {
      const y = cy * g + 2
      const l = out.labels[y * w + 41], r = out.labels[y * w + 42]
      expect(l === 1 && r === 0).toBe(false)
      if (l === 0 && r === 0) leftOnly++
      if (l === 1 && r === 1) rightOnly++
    }
    // The straddling grains go wholly to one ink or the other, about evenly.
    expect(leftOnly + rightOnly).toBeGreaterThan((h / g) * 0.8)
    expect(leftOnly).toBeGreaterThan((h / g) * 0.3)
    expect(rightOnly).toBeGreaterThan((h / g) * 0.3)
  })

  it.each([true, false])('grains print whole, never as slivers (round: %s)', (round) => {
    const S = 240, g = 8
    const out = applyEdgeDither(split(S, S), { bandPx: 60, grainPx: g, density: 0.5, round, lighterOnly: true })
    // Flood-fill the light grains on the dark side, clear of the boundary and field edges.
    const seen = new Uint8Array(S * S)
    let grains = 0
    for (let i = 0; i < S * S; i++) {
      if (seen[i] || out.labels[i] !== 0 || i % S < S / 2) continue
      const stack = [i]
      seen[i] = 1
      let area = 0, touches = false
      while (stack.length) {
        const j = stack.pop()!, x = j % S, y = (j - x) / S
        area++
        if (x === S / 2 || x === S - 1 || y === 0 || y === S - 1) touches = true
        for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
          if (nx < S / 2 || nx >= S || ny < 0 || ny >= S) continue
          const k = ny * S + nx
          if (!seen[k] && out.labels[k] === 0) { seen[k] = 1; stack.push(k) }
        }
      }
      if (touches) continue
      grains++
      expect(area).toBeGreaterThan(g * g * 0.75)
    }
    expect(grains).toBeGreaterThan(10)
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
    expect(ditherParamsFor(on, 1000, 10)).toEqual({ bandPx: 10, grainPx: 1, lighterOnly: false, density: 1, round: false })
    expect(ditherParamsFor(on, 3000, 10)).toEqual({ bandPx: 30, grainPx: 3, lighterOnly: false, density: 1, round: false })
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

describe('preview scatter overlays', () => {
  ;(globalThis as Record<string, unknown>).ImageData ??= class {
    data: Uint8ClampedArray
    constructor(public width: number, public height: number) { this.data = new Uint8ClampedArray(width * height * 4) }
  }
  // Three inks: 0 light, 1 mid, 2 dark.
  const row = (labels: number[]): SpotLabelData => ({
    width: labels.length, height: 1, labels: Int32Array.from(labels), values: new Uint8ClampedArray(labels.length),
    labColorIds: ['a', 'b', 'c'], labColorL: [90, 50, 10], backgroundChannels: new Map(),
  })
  const all = new Set(['a', 'b', 'c'])
  const px = (img: ImageData | undefined, i: number) => (img ? [img.data[i * 4], img.data[i * 4 + 3]] : undefined)

  it('knockout: adds the new owner, removes the old', () => {
    const o = plateScatterOverlays(row([2, 1]), row([0, 1]), all, { mode: 'knockout', manualOrder: false, reach: false })
    expect(px(o.get('a'), 0)).toEqual([0, 255])
    expect(px(o.get('c'), 0)).toEqual([255, 255])
    expect(o.has('b')).toBe(false)
    expect(px(o.get('a'), 1)).toEqual([0, 0])
  })

  it('build-up: removes the darker plates; lighter ones already print there', () => {
    const o = plateScatterOverlays(row([2, 1]), row([0, 1]), all, { mode: 'buildup', manualOrder: false, reach: false })
    expect(o.has('a')).toBe(false)
    expect(px(o.get('b'), 0)).toEqual([255, 255])
    expect(px(o.get('c'), 0)).toEqual([255, 255])
  })

  // 100 px over 1" = 100 ppi: a 0.02" grain is 2 source px; at zoom 4 it is 8 screen px.
  const spot = { ...DEFAULT_SPOT_SETTINGS, ditherEdges: true, ditherWidthInches: 0.1, ditherGrainInches: 0.02,
    ditherDirection: 'lightIntoDark' as const, ditherDensity: 0.5 }
  const base = split(100, 100)

  it('renders at screen resolution, with grains that scale with zoom', () => {
    const o = previewScatterOverlays(base, spot, 1, { srcX: 30, srcY: 30, srcW: 40, srcH: 40, outW: 160, outH: 160 }, new Set(['a']))!
    const img = o.get('a')!
    expect(img.width).toBe(160)
    // Grains only on the dark (right) side of the boundary at source x=50 → screen x=80.
    let left = 0, right = 0
    for (let y = 0; y < 160; y++) for (let x = 0; x < 160; x++) {
      if (img.data[(y * 160 + x) * 4 + 3] === 0) continue
      if (x < 80) left++; else right++
    }
    expect(left).toBe(0)
    expect(right).toBeGreaterThan(0)
  })

  it('keeps grains in place as the view pans', () => {
    const r = (srcX: number) => previewScatterOverlays(base, spot, 1,
      { srcX, srcY: 30, srcW: 40, srcH: 40, outW: 160, outH: 160 }, new Set(['a']))!.get('a')!
    const a = r(30), b = r(35)   // pan 5 source px = 20 screen px
    for (let y = 0; y < 160; y++) for (let x = 20; x < 160; x++) {
      expect(a.data[(y * 160 + x) * 4 + 3]).toBe(b.data[(y * 160 + x - 20) * 4 + 3])
    }
  })
})
