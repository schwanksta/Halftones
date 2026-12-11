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
 * resolution) dither the same way. A grain finer than one pixel of the
 * label field (low-res preview) is clamped to one pixel.
 */
import { SpotSettings } from '../types'
import { smoothLabelField, type SpotLabelData } from './spot-separation'

export interface DitherParams {
  /** Half-width of the dithered band on each side of a boundary, in label-field pixels. */
  bandPx: number
  /** Size of one dither grain (square cell sharing a threshold), in label-field pixels. */
  grainPx: number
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
  return { bandPx, grainPx }
}

/**
 * Deterministic per-cell threshold in [0, 1): interleaved gradient noise.
 * Spatially well-spread (close to blue noise) so the scatter reads as FM
 * dither rather than clumps, and stable across renders.
 */
export function grainThreshold(cx: number, cy: number): number {
  const f = 0.06711056 * cx + 0.00583715 * cy
  const g = 52.9829189 * (f - Math.floor(f))
  return g - Math.floor(g)
}

const SQRT2 = Math.SQRT2

/** Dither the ink↔ink boundaries of the partition. Returns a new SpotLabelData marked `presmoothed`. */
export function applyEdgeDither(ld: SpotLabelData, params: DitherParams, smoothing = 0): SpotLabelData {
  const { width: w, height: h, values, painted, erased } = ld
  const n = w * h
  const labels = ld.tiled || ld.presmoothed
    ? ld.labels
    : smoothLabelField(ld.labels, w, h, ld.labColorIds.length, smoothing)

  // Distance (chamfer, 1/√2 weights) from each owned pixel to the nearest
  // pixel of a *different* ink, measured inside its own region, plus which
  // ink that is and its tone. Seeds are pixels with a 4-neighbour of another ink.
  const dist = new Float32Array(n).fill(Infinity)
  const other = new Int32Array(n).fill(-1)
  const otherVal = new Uint8ClampedArray(n)

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const a = labels[i]
      if (a < 0) continue
      let j = -1
      if (x > 0 && labels[i - 1] >= 0 && labels[i - 1] !== a) j = i - 1
      else if (x < w - 1 && labels[i + 1] >= 0 && labels[i + 1] !== a) j = i + 1
      else if (y > 0 && labels[i - w] >= 0 && labels[i - w] !== a) j = i - w
      else if (y < h - 1 && labels[i + w] >= 0 && labels[i + w] !== a) j = i + w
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
      if (p > grainThreshold(Math.floor(x / grainPx), cy)) {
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
