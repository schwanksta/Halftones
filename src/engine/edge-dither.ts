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
import { SpotSettings } from '../types'
import { smoothLabelField, type SpotLabelData } from './spot-separation'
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
  /**
   * 0–1 scale on the switch probability (1 = the full ramp, 50% at the
   * boundary). Lower = fewer, more isolated grains: with a wider band, a
   * sparse scatter of glints instead of a dense fringe. The blue-noise
   * thresholds keep a sparse scatter evenly spaced.
   */
  density?: number
  /**
   * Round grains: each firing grain cell inks a disc of the cell's area
   * centred on the cell, instead of the square cell. Ignored below
   * ROUND_MIN_GRAIN_PX, where a disc can't be told from a square.
   */
  round?: boolean
}

/** Smallest grain (px) drawn as a disc; finer grains stay square. */
export const ROUND_MIN_GRAIN_PX = 3
/** Disc radius per grain px: πr² = grain², so coverage matches square grains. */
const ROUND_RADIUS = 1 / Math.sqrt(Math.PI)

export const DEFAULT_DITHER_WIDTH_INCHES = 0.05
export const DITHER_WIDTH_MIN_INCHES = 0.01
export const DITHER_WIDTH_MAX_INCHES = 0.25
export const DEFAULT_DITHER_GRAIN_INCHES = 0.008
export const DITHER_GRAIN_MIN_INCHES = 0.003
export const DITHER_GRAIN_MAX_INCHES = 0.03
export const DEFAULT_DITHER_DENSITY = 1
export const DITHER_DENSITY_MIN = 0.05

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
  const density = Math.min(1, Math.max(DITHER_DENSITY_MIN, spot.ditherDensity ?? DEFAULT_DITHER_DENSITY))
  return { bandPx, grainPx, lighterOnly: spot.ditherDirection === 'lightIntoDark', density, round: spot.ditherRound ?? false }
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
  const peak = 0.5 * (params.density ?? 1)
  const round = (params.round ?? false) && grainPx >= ROUND_MIN_GRAIN_PX
  const r2 = (grainPx * ROUND_RADIUS) ** 2
  // Round: the pixel switches if it lies in the disc of any neighbouring cell
  // that fires (the disc is a little wider than its cell, so check the 3×3).
  // Each cell keeps its own blue-noise threshold, as for square grains.
  const inFiringDisc = (x: number, y: number, p: number) => {
    const cx = Math.floor(x / grainPx), cy = Math.floor(y / grainPx)
    for (let dy = -1; dy <= 1; dy++) {
      const oy = (cy + dy + 0.5) * grainPx - (y + 0.5)
      for (let dx = -1; dx <= 1; dx++) {
        const ox = (cx + dx + 0.5) * grainPx - (x + 0.5)
        if (ox * ox + oy * oy <= r2 && p > blueNoiseAt(cx + dx, cy + dy)) return true
      }
    }
    return false
  }
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / grainPx)
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const d = dist[i]
      if (d >= bandPx || other[i] < 0) continue
      // Hand-painted / erased pixels keep exactly what the user set.
      if ((painted && painted[i] !== 0) || (erased && erased[i] !== 0)) continue
      // Chance of switching to the neighbouring ink: `peak` (50% × density)
      // at the boundary, falling to 0 at the band's inner edge.
      const p = peak * (1 - d / bandPx)
      if (round ? inFiringDisc(x, y, p) : p > blueNoiseAt(Math.floor(x / grainPx), cy)) {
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

/**
 * The same differences as an overlay (preview): opaque black where the dither
 * adds ink, opaque white where it removes ink, transparent elsewhere — drawn
 * over the vector fill. Null when the plates agree everywhere.
 */
export function scatterOverlay(base: ImageData, dithered: ImageData, threshold = 0.5): ImageData | null {
  const t = threshold * 255
  const b = base.data, d = dithered.data
  let out: ImageData | null = null
  for (let p = 0; p < d.length; p += 4) {
    const ink = d[p] < t
    if ((b[p] < t) === ink) continue
    if (!out) out = new ImageData(base.width, base.height)
    const v = ink ? 0 : 255
    out.data[p] = v; out.data[p + 1] = v; out.data[p + 2] = v; out.data[p + 3] = 255
  }
  return out
}
