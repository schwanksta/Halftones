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
 * spread, no clumps. A grain is switched as a whole, judged at its centre, so
 * none print as slivers. A grain finer than one pixel of the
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
  /**
   * Position of this field's (0,0) pixel in the grain grid's coordinates, in
   * this field's pixels (default 0). The grid is anchored at the image origin;
   * a field cut from part of the image (the preview's visible region) passes
   * its offset so grains don't move as the view pans.
   */
  originX?: number
  originY?: number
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
  const gx0 = params.originX ?? 0, gy0 = params.originY ?? 0
  const peak = 0.5 * (params.density ?? 1)
  const round = (params.round ?? false) && grainPx >= ROUND_MIN_GRAIN_PX
  const r2 = (grainPx * ROUND_RADIUS) ** 2
  const reach = round ? 1 : 0
  // A grain at the band's inner edge may be centred inside the band while some
  // of its pixels lie just past it, so look one grain further.
  const maxDist = bandPx + grainPx + 1
  // Chance of switching to the neighbouring ink: `peak` (50% × density) at the
  // boundary, falling to 0 at the band's inner edge.
  const ramp = (d: number) => (d < bandPx ? peak * (1 - d / bandPx) : 0)

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      if (dist[i] >= maxDist || other[i] < 0) continue
      // Hand-painted / erased pixels keep exactly what the user set.
      if ((painted && painted[i] !== 0) || (erased && erased[i] !== 0)) continue
      const a = labels[i]
      const cx = Math.floor((x + gx0) / grainPx), cy = Math.floor((y + gy0) / grainPx)
      // The grain cells covering this pixel: its own, or for round grains any
      // of the 3×3 whose disc reaches it (a disc is a little wider than its cell).
      cells: for (let gy = cy - reach; gy <= cy + reach; gy++) {
        const my = (gy + 0.5) * grainPx - gy0
        const oy = my - (y + 0.5)
        for (let gx = cx - reach; gx <= cx + reach; gx++) {
          const mx = (gx + 0.5) * grainPx - gx0
          const ox = mx - (x + 0.5)
          if (round && ox * ox + oy * oy > r2) continue
          // Decide the whole grain from its centre, so it prints complete
          // instead of being cut to a sliver where the ramp crosses its
          // threshold partway through.
          const c = Math.min(h - 1, Math.max(0, Math.floor(my))) * w + Math.min(w - 1, Math.max(0, Math.floor(mx)))
          let from = i, p: number
          if (labels[c] === a) {
            if (other[c] < 0) continue
            from = c
            p = ramp(dist[c])
          } else if (labels[c] === other[i]) p = peak   // centred across the boundary
          else p = ramp(dist[i])                        // centred on a third ink or paper
          // Two-way: the two sides of a boundary read the threshold from
          // opposite ends, so a grain straddling it goes to one ink. With the
          // same end, both halves would fire together and swap inks.
          const t = blueNoiseAt(gx, gy)
          if (p > (!lighterOnly && a > other[from] ? 1 - t : t)) {
            outLabels[i] = other[from]
            outValues[i] = otherVal[from]
            break cells
          }
        }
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

// ─── Preview: dither the visible region at screen resolution ─────────────────
//
// The preview's label field is at source resolution, where a print-sized
// grain is often under one pixel: Grain and Round grains would have nothing to
// act on. For flat plates the preview instead renders each plate from the
// UNdithered partition, then re-dithers just the visible region at screen
// resolution and draws the per-plate differences over it.

/** A source-pixel rectangle drawn into an outW×outH canvas (zoom = outW / srcW). */
export interface PreviewRegion {
  srcX: number
  srcY: number
  srcW: number
  srcH: number
  outW: number
  outH: number
}

/**
 * Overlays for `plateIds`, outW×outH, for the visible `region`: opaque black
 * where the dither adds ink to a plate, opaque white where it removes it,
 * transparent elsewhere. Plates with no change are omitted. Null when
 * dithering is off. `base` is the despeckled, undithered partition at source
 * resolution (see ditherPreviewBase).
 */
export function previewScatterOverlays(
  base: SpotLabelData, spot: SpotSettings, widthInches: number,
  region: PreviewRegion, plateIds: ReadonlySet<string>,
): Map<string, ImageData> | null {
  if (plateIds.size === 0) return null
  const srcPpi = base.width / Math.max(0.01, widthInches)
  const srcParams = ditherParamsFor(spot, base.width, widthInches)
  if (!srcParams) return null
  const zoom = region.outW / region.srcW
  const bandPx = srcParams.bandPx * zoom
  const grainPx = Math.max(1, (spot.ditherGrainInches ?? DEFAULT_DITHER_GRAIN_INCHES) * srcPpi * zoom)
  if (bandPx < 1) return null

  // Pad by the band (+ a grain) so distances near the viewport edge see
  // boundaries just outside it.
  const pad = Math.ceil(bandPx + grainPx) + 1
  const W = region.outW + 2 * pad, H = region.outH + 2 * pad
  const n = W * H
  const labels = new Int32Array(n)
  const values = new Uint8ClampedArray(n)
  const painted = base.painted ? new Uint32Array(n) : undefined
  const erased = base.erased ? new Uint32Array(n) : undefined
  // Nearest-neighbour sample of the source field; outside the image = unowned.
  const colSrc = new Int32Array(W)
  for (let X = 0; X < W; X++) {
    colSrc[X] = Math.floor(region.srcX + (X - pad + 0.5) / zoom)
  }
  for (let Y = 0; Y < H; Y++) {
    const sy = Math.floor(region.srcY + (Y - pad + 0.5) / zoom)
    const rowOk = sy >= 0 && sy < base.height
    for (let X = 0; X < W; X++) {
      const o = Y * W + X
      const sx = colSrc[X]
      if (!rowOk || sx < 0 || sx >= base.width) { labels[o] = -1; continue }
      const i = sy * base.width + sx
      labels[o] = base.labels[i]
      values[o] = base.values[i]
      if (painted) painted[o] = base.painted![i]
      if (erased) erased[o] = base.erased![i]
    }
  }
  const field: SpotLabelData = { ...base, width: W, height: H, labels, values, painted, erased, presmoothed: true }
  const dithered = applyEdgeDither(field, {
    ...srcParams, bandPx, grainPx,
    originX: region.srcX * zoom - pad, originY: region.srcY * zoom - pad,
  })
  const full = plateScatterOverlays(field, dithered, plateIds, {
    mode: spot.separationMode ?? 'knockout',
    manualOrder: spot.manualOrder ?? false,
    reach: (spot.buildupReachInches ?? 0) > 0,
  })
  const out = new Map<string, ImageData>()
  for (const [id, img] of full) {
    const crop = new ImageData(region.outW, region.outH)
    for (let y = 0; y < region.outH; y++) {
      const from = ((y + pad) * W + pad) * 4
      crop.data.set(img.data.subarray(from, from + region.outW * 4), y * region.outW * 4)
    }
    out.set(id, crop)
  }
  return out
}

/**
 * The partition the preview re-dithers: undithered, with Despeckle already
 * applied at source resolution (as the dither itself does), marked so it
 * isn't smoothed again.
 */
export function ditherPreviewBase(beforeDither: SpotLabelData, spot: SpotSettings): SpotLabelData {
  if (beforeDither.tiled || beforeDither.presmoothed) return beforeDither
  return {
    ...beforeDither, presmoothed: true,
    labels: smoothLabelField(beforeDither.labels, beforeDither.width, beforeDither.height,
      beforeDither.labColorIds.length, (spot.smoothing ?? 0) / 100),
  }
}

/**
 * Per-plate differences between an undithered partition and its dithered
 * version (same size): opaque black where a plate gains ink, opaque white
 * where it loses it, transparent elsewhere. Plates with no change are omitted.
 *
 * Plate membership follows buildSpotChannels: knockout inks the owner only;
 * build-up inks every plate printed at or before the owner. With a limited
 * build-up reach, plates lighter than the new owner are left as they were
 * (whether they reach there depends on distance, which this doesn't know);
 * painting white where a plate was already paper is harmless.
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
      if (before === after) continue
      const img = out[k] ?? (out[k] = new ImageData(w, h))
      const p = i * 4, v = after ? 0 : 255
      img.data[p] = v; img.data[p + 1] = v; img.data[p + 2] = v; img.data[p + 3] = 255
    }
  }
  const map = new Map<string, ImageData>()
  for (const k of plates) if (out[k]) map.set(labColorIds[k], out[k]!)
  return map
}
