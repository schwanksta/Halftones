/**
 * Dithered edges — softens the boundary between two neighbouring inks by
 * scattering their ownership across a band, FM/stochastic-style, instead of
 * a hard line. Inside the band each pixel goes to its own ink or to the
 * nearest neighbouring ink with a probability that ramps linearly from
 * 100% own ink at the band's inner edge to 50/50 at the boundary, so the
 * two inks interleave and blend optically. Misregistration then shifts a
 * scatter of dots rather than opening a continuous paper gap.
 *
 * Only ink↔ink boundaries are dithered: edges against paper (unowned) stay
 * crisp, so the outline of the art and cutout edges are unchanged.
 *
 * Runs on SpotLabelData after layer edits and mosaic (it is skipped under
 * mosaic) and before buildSpotChannels. Despeckle is applied here first,
 * since running it afterwards would erase the scatter; the result is marked
 * `presmoothed` so downstream consumers don't smooth it again.
 *
 * Band and grain sizes are in inches and the grain grid is anchored at the
 * image origin, so preview (source resolution) and export (output
 * resolution) dither the same way. Each grain cell takes its threshold from
 * the blue-noise tile (see blue-noise.ts), so the scatter is true FM: evenly
 * spread, no clumps. A grain finer than one pixel of the
 * label field (low-res preview) is clamped to one pixel.
 */
import { SpotSettings, SeparationMode } from '../types'
import { smoothLabelField, plateRanks, type SpotLabelData } from './spot-separation'
import { blueNoiseAt } from './blue-noise'

export interface DitherParams {
  /** Half-width of the dithered band on each side of a boundary, in label-field pixels. */
  bandPx: number
  /** Size of one dither grain (square cell sharing a threshold), in label-field pixels. */
  grainPx: number
  /**
   * One-way scatter: only a lighter ink (higher L*) scatters into a darker
   * neighbour; the darker ink never crosses into the lighter one. Light spills
   * outward as sparkle while the dark side keeps its edge — a shimmer rather
   * than a two-way blend.
   */
  lighterOnly?: boolean
}

export const DEFAULT_DITHER_WIDTH_INCHES = 0.05
export const DITHER_WIDTH_MIN_INCHES = 0.01
export const DITHER_WIDTH_MAX_INCHES = 0.25
export const DEFAULT_DITHER_GRAIN_INCHES = 0.008
export const DITHER_GRAIN_MIN_INCHES = 0.003
export const DITHER_GRAIN_MAX_INCHES = 0.03

/**
 * Dither parameters for a label field `width` pixels wide printed
 * `widthInches` wide, or null when dithering is off (or mosaic is on, which
 * already defines its own hard tile edges). Scale comes from width alone, as
 * for mosaic, because the color proof's height follows the image aspect.
 */
export function ditherParamsFor(spot: SpotSettings, width: number, widthInches: number): DitherParams | null {
  if (!spot.ditherEdges || spot.mosaic) return null
  const ppi = width / Math.max(0.01, widthInches)
  const bandPx = (spot.ditherWidthInches ?? DEFAULT_DITHER_WIDTH_INCHES) * ppi
  if (bandPx < 1) return null
  const grainPx = Math.max(1, (spot.ditherGrainInches ?? DEFAULT_DITHER_GRAIN_INCHES) * ppi)
  return { bandPx, grainPx, lighterOnly: spot.ditherDirection === 'lightIntoDark' }
}

const SQRT2 = Math.SQRT2

/** Dither the ink↔ink boundaries of the partition. Returns a new SpotLabelData marked `presmoothed`. */
export function applyEdgeDither(ld: SpotLabelData, params: DitherParams, smoothing = 0): SpotLabelData {
  const { width: w, height: h, values, painted, erased, labColorL } = ld
  const n = w * h
  const labels = ld.tiled || ld.presmoothed
    ? ld.labels
    : smoothLabelField(ld.labels, w, h, ld.labColorIds.length, smoothing)

  // Distance (chamfer, 1/√2 weights) from each owned pixel to the nearest
  // pixel of a *different* ink, measured inside its own region, plus which
  // ink that is and its tone. Seeds are pixels with a 4-neighbour of another ink
  // (one-way: of a lighter ink only, so the distance is to the nearest lighter ink).
  const lighterOnly = params.lighterOnly ?? false
  const differs = (a: number, b: number) =>
    b >= 0 && b !== a && (!lighterOnly || (labColorL[b] ?? 0) > (labColorL[a] ?? 0))
  const dist = new Float32Array(n).fill(Infinity)
  const other = new Int32Array(n).fill(-1)
  const otherVal = new Uint8ClampedArray(n)

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const a = labels[i]
      if (a < 0) continue
      let j = -1
      if (x > 0 && differs(a, labels[i - 1])) j = i - 1
      else if (x < w - 1 && differs(a, labels[i + 1])) j = i + 1
      else if (y > 0 && differs(a, labels[i - w])) j = i - w
      else if (y < h - 1 && differs(a, labels[i + w])) j = i + w
      if (j >= 0) { dist[i] = 0.5; other[i] = labels[j]; otherVal[i] = values[j] }
    }
  }

  const relax = (i: number, j: number, wt: number) => {
    if (labels[j] !== labels[i] || other[j] < 0) return
    const d = dist[j] + wt
    if (d < dist[i]) { dist[i] = d; other[i] = other[j]; otherVal[i] = otherVal[j] }
  }
  // Forward pass: neighbours above and to the left.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      if (labels[i] < 0) continue
      if (x > 0) relax(i, i - 1, 1)
      if (y > 0) {
        relax(i, i - w, 1)
        if (x > 0) relax(i, i - w - 1, SQRT2)
        if (x < w - 1) relax(i, i - w + 1, SQRT2)
      }
    }
  }
  // Backward pass: neighbours below and to the right.
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x
      if (labels[i] < 0) continue
      if (x < w - 1) relax(i, i + 1, 1)
      if (y < h - 1) {
        relax(i, i + w, 1)
        if (x < w - 1) relax(i, i + w + 1, SQRT2)
        if (x > 0) relax(i, i + w - 1, SQRT2)
      }
    }
  }

  const outLabels = new Int32Array(labels)
  const outValues = new Uint8ClampedArray(values)
  const { bandPx, grainPx } = params
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / grainPx)
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const d = dist[i]
      if (d >= bandPx || other[i] < 0) continue
      // Hand-painted / erased pixels keep exactly what the user set.
      if ((painted && painted[i] !== 0) || (erased && erased[i] !== 0)) continue
      // Chance of switching to the neighbouring ink: ~50% at the boundary,
      // falling to 0 at the band's inner edge.
      const p = 0.5 * (1 - d / bandPx)
      if (p > blueNoiseAt(Math.floor(x / grainPx), cy)) {
        outLabels[i] = other[i]
        outValues[i] = otherVal[i]
      }
    }
  }

  return { ...ld, labels: outLabels, values: outValues, presmoothed: true }
}

/** applyEdgeDither when the settings enable it, else the input unchanged. */
export function maybeDitherEdges(ld: SpotLabelData, spot: SpotSettings, widthInches: number): SpotLabelData {
  const params = ditherParamsFor(spot, ld.width, widthInches)
  return params ? applyEdgeDither(ld, params, (spot.smoothing ?? 0) / 100) : ld
}

/**
 * Dithered edges on top of vectorized flat plates. The vector outline is traced
 * from the plate built WITHOUT the dither (`base`), so its edge stays smooth;
 * the dither is then stamped on as raster grains: every pixel where the
 * dithered plate (`dithered`) disagrees with the base is set to the dithered
 * value (black = ink, white = paper). Tracing the dithered plate directly
 * would trace each grain (and the tracer's downsampling drops small ones).
 *
 * `target`, `base` and `dithered` are black-on-white plates of the same size;
 * a pixel is ink when its red value is below `threshold`·255.
 */
export function stampScatter(target: ImageData, base: ImageData, dithered: ImageData, threshold = 0.5): void {
  const t = threshold * 255
  const out = target.data, b = base.data, d = dithered.data
  for (let p = 0; p < out.length; p += 4) {
    const ink = d[p] < t
    if ((b[p] < t) === ink) continue
    const v = ink ? 0 : 255
    out[p] = v; out[p + 1] = v; out[p + 2] = v; out[p + 3] = 255
  }
}

// ─── Preview: supersampled scatter overlay ────────────────────────────────────
//
// The preview's label field is at source resolution, where a print-sized grain
// is often about one pixel: the scatter is too fine and sparse to see. For
// vectorized flat plates the preview instead dithers an upscaled copy of the
// partition and draws the differences as an overlay over the vector fill.
// The grain grid is anchored in inches, so the pattern tracks the export's.

/** Cap on the upscaled field, in pixels (the dither holds a few arrays of this size). */
const PREVIEW_SCATTER_MAX_PX = 8_000_000
/** Upscale until one grain is at least this many pixels. */
const PREVIEW_MIN_GRAIN_PX = 3

/** Integer upscale factor for the preview scatter (1 = source resolution is fine). */
export function previewScatterScale(spot: SpotSettings, width: number, height: number, widthInches: number): number {
  const ppi = width / Math.max(0.01, widthInches)
  const grainPx = (spot.ditherGrainInches ?? DEFAULT_DITHER_GRAIN_INCHES) * ppi
  const want = Math.ceil(PREVIEW_MIN_GRAIN_PX / Math.max(1e-6, grainPx))
  const cap = Math.floor(Math.sqrt(PREVIEW_SCATTER_MAX_PX / Math.max(1, width * height)))
  return Math.max(1, Math.min(want, cap))
}

/** Nearest-neighbour upscale of a label field by an integer factor. */
export function upscaleLabels(ld: SpotLabelData, k: number): SpotLabelData {
  if (k <= 1) return ld
  const { width: w, height: h } = ld
  const W = w * k, H = h * k
  const labels = new Int32Array(W * H)
  const values = new Uint8ClampedArray(W * H)
  const painted = ld.painted ? new Uint32Array(W * H) : undefined
  const erased = ld.erased ? new Uint32Array(W * H) : undefined
  for (let Y = 0; Y < H; Y++) {
    const row = Math.floor(Y / k) * w
    for (let X = 0; X < W; X++) {
      const i = row + Math.floor(X / k), o = Y * W + X
      labels[o] = ld.labels[i]
      values[o] = ld.values[i]
      if (painted) painted[o] = ld.painted![i]
      if (erased) erased[o] = ld.erased![i]
    }
  }
  return { ...ld, width: W, height: H, labels, values, painted, erased }
}

/**
 * Dither overlays for the given flat plates, from an undithered partition and
 * its dithered version (same size): opaque black where the dither adds ink to
 * a plate, opaque white where it removes it, transparent elsewhere. Plates
 * with no change are omitted.
 *
 * Plate membership follows buildSpotChannels: knockout inks the owner only;
 * build-up inks every plate printed at or before the owner. With a limited
 * build-up reach, plates lighter than the new owner are left as they were
 * (whether they reach there depends on distance, which the overlay doesn't
 * know); painting white where a plate already was paper is harmless.
 */
export function plateScatterOverlays(
  base: SpotLabelData, dithered: SpotLabelData, plateIds: ReadonlySet<string>,
  opts: { mode: SeparationMode; manualOrder: boolean; reach: boolean },
): Map<string, ImageData> {
  const { width: w, height: h, labColorIds } = base
  const nc = labColorIds.length
  const rank = opts.mode === 'buildup' && nc > 1 ? plateRanks(base.labColorL, opts.manualOrder) : null
  const plates = labColorIds.map((id, k) => (plateIds.has(id) ? k : -1)).filter((k) => k >= 0)
  const out: (ImageData | null)[] = new Array(nc).fill(null)
  const set = (k: number, i: number, ink: boolean) => {
    let img = out[k]
    if (!img) img = out[k] = new ImageData(w, h)
    const p = i * 4, v = ink ? 0 : 255
    img.data[p] = v; img.data[p + 1] = v; img.data[p + 2] = v; img.data[p + 3] = 255
  }
  const b = base.labels, d = dithered.labels
  for (let i = 0; i < b.length; i++) {
    const from = b[i], to = d[i]
    if (from === to || from < 0 || to < 0) continue
    for (const k of plates) {
      let before: boolean, after: boolean
      if (!rank) { before = k === from; after = k === to }
      else {
        before = rank[k] <= rank[from]
        after = k === to || (rank[k] <= rank[to] && (opts.reach ? before : true))
      }
      if (before !== after) set(k, i, after)
    }
  }
  const map = new Map<string, ImageData>()
  for (const k of plates) if (out[k]) map.set(labColorIds[k], out[k]!)
  return map
}

/**
 * Preview overlays for vectorized flat plates (see above), at `scale`× the
 * partition's resolution. `beforeDither` is the partition the preview dithers
 * (after edits and mosaic). Null when dithering is off.
 */
export function previewScatterOverlays(
  beforeDither: SpotLabelData, spot: SpotSettings, widthInches: number, plateIds: ReadonlySet<string>,
): { scale: number; overlays: Map<string, ImageData> } | null {
  if (plateIds.size === 0 || !ditherParamsFor(spot, beforeDither.width, widthInches)) return null
  const scale = previewScatterScale(spot, beforeDither.width, beforeDither.height, widthInches)
  // Despeckle at source resolution (as the dither and buildSpotChannels do),
  // then upscale; the upscaled copy is marked so it isn't smoothed again.
  const smoothed: SpotLabelData = beforeDither.tiled || beforeDither.presmoothed ? beforeDither : {
    ...beforeDither, presmoothed: true,
    labels: smoothLabelField(beforeDither.labels, beforeDither.width, beforeDither.height,
      beforeDither.labColorIds.length, (spot.smoothing ?? 0) / 100),
  }
  const up = upscaleLabels(smoothed, scale)
  const params = ditherParamsFor(spot, up.width, widthInches)
  if (!params) return null
  const dithered = applyEdgeDither(up, params)
  const overlays = plateScatterOverlays(up, dithered, plateIds, {
    mode: spot.separationMode ?? 'knockout',
    manualOrder: spot.manualOrder ?? false,
    reach: (spot.buildupReachInches ?? 0) > 0,
  })
  return { scale, overlays }
}
