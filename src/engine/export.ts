import { HalftoneSettings, CMYKSettings, OutputSettings, ImageTransformSettings, SpotSettings, SpotColor, MaskSettings, MaskImage, resolveMargins } from '../types'
import { computeAlphaBoundaryMask, applyEdgeMaskToCanvas } from './edge'
import { renderHalftone } from './halftone'
import { cmykPlate, plateAngle, separateChannels } from './cmyk'
import { computeSpotLabels, buildSpotChannels, buildUnderbaseChannel, renderFlat, boostSaturation, resolveMergeTarget, resolveMergeChains, buildOwnershipMask } from './spot-separation'
import { setPngDpi } from './png-metadata'
import { applyTransforms } from './transform'
import { dilateMask } from './dilate'
import { buildMaskOverlay, buildMaskStroke, applyCutOverlayToCanvas } from './mask'
import { platform } from '../platform'
import { precomputeGrayscale, sampleGray } from './sampling'
import { applyDotSettings } from './dot-settings'
import { ELLIPSE_RATIO, euclideanPolygon, shapeSize } from './dot-shape'
import { buildKeyPlateCanvas, buildExportEdgeMask } from './key-plate'
import { traceBinaryMask, polygonsToPath2D } from './vectorize'
import { EditMasks, EditMaskKeys, applyLabelEdits, activeEditMasks, scaleEditMasks, keyEraseKnockoutCanvas } from './layer-edits'
import { maybeApplyMosaic } from './mosaic'
import { maybeDitherEdges, stampScatter } from './edge-dither'
import { blendInk, inkOpacity, flattenOver } from './ink-blend'
import type { SpotLabelData } from './spot-separation'

/** Whether a color's flat plate should be vectorized: per-color override wins
 *  over the global toggle. */
function smoothFor(color: SpotColor, spotSettings: SpotSettings): boolean {
  // Mosaic tiles are already axis-aligned, so tracing would only round them.
  // (Dithered edges trace the undithered plate — see fillFlatVector's `base`.)
  if (spotSettings.mosaic) return false
  return color.smooth ?? spotSettings.smoothFlat ?? false
}

/**
 * Fill a flat plate by vectorizing its mask into smooth polygons instead of
 * rendering the raw per-pixel staircase. `mask` and the target ctx are at the
 * same (output) resolution, so polygons map 1:1. Black-on-white, even-odd fill.
 * No built-in trap — adjacent-plate seam closure (if wanted) is the user's trap.
 */
function fillFlatVector(
  ctx: CanvasRenderingContext2D, w: number, h: number,
  mask: ImageData, threshold: number, strength: number,
  /** Dithered edges: the same plate built without the dither. The outline is
   *  traced from it and the dither grains (where `mask` differs) stamped on. */
  base?: ImageData | null,
): void {
  const path = polygonsToPath2D(traceBinaryMask(base ?? mask, { threshold, strength }))
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = '#000000'
  ctx.fill(path, 'evenodd')
  if (base) {
    const img = ctx.getImageData(0, 0, w, h)
    stampScatter(img, base, mask, threshold)
    ctx.putImageData(img, 0, 0)
  }
}

/**
 * Plates built from the partition before dithering, for colors that vectorize
 * (their outline is traced from these). Null when dither is off or no flat
 * plate vectorizes, so the extra channel build only happens when needed.
 */
function unditheredChannels(
  beforeDither: SpotLabelData, dithered: SpotLabelData, spotSettings: SpotSettings,
  build: (ld: SpotLabelData) => Map<string, ImageData>,
): Map<string, ImageData> | null {
  if (beforeDither === dithered) return null
  const any = spotSettings.colors.some((c) => c.enabled && c.renderMode === 'flat' && smoothFor(c, spotSettings))
  return any ? build(beforeDither) : null
}

/** Effective trap (px at export DPI) for a color — per-color override wins. */
function trapFor(color: SpotColor, spotSettings: SpotSettings): number {
  return color.trap ?? spotSettings.trap ?? 0
}

/**
 * Background-plate bleed in target pixels: bleedPct% of the LARGEST side
 * margin (100% reaches the trim edge on the widest-margin side; on tighter
 * sides the symmetric bleed simply runs past the trim, which is fine). 0 for
 * non-background colors or no bleed.
 */
function bleedPxFor(color: SpotColor, outputSettings: OutputSettings, pxPerInch: number): number {
  if (color.type !== 'background' || !(color.bleedPct ?? 0)) return 0
  const m = resolveMargins(outputSettings)
  const maxMarginIn = Math.max(m.top, m.right, m.bottom, m.left)
  return Math.round((color.bleedPct! / 100) * maxMarginIn * pxPerInch)
}

interface ExportOptions {
  source: ImageData
  transformSettings: ImageTransformSettings
  halftoneSettings: HalftoneSettings
  cmykSettings: CMYKSettings
  spotSettings: SpotSettings
  outputSettings: OutputSettings
  projectName: string
  /** Optional global layer mask. When enabled, cut areas become paper (white) on all plates. */
  mask?: MaskImage | null
  maskSettings?: MaskSettings
  /** Layer edit masks (layer edit mode). Applied to the label partition so
   *  exported plates match the preview. */
  editMasks?: EditMasks
  /** Per-color transformKeyOf() stamps — a color's edits are skipped when its
   *  stamp no longer matches the current transform (they'd be misaligned). */
  editMasksKeys?: EditMaskKeys
}

/** Convert a project name to a safe filename stem. */
function toStem(projectName: string, suffix: string): string {
  const slug = (projectName || 'untitled')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'untitled'
  return `${slug}-${suffix}`
}

/** Suffix for export filenames — reflects the color mode rather than the
 *  pattern when that's more meaningful (spot, cmyk). */
function exportSuffix(halftoneSettings: HalftoneSettings): string {
  if (halftoneSettings.colorMode === 'spot') return 'spot'
  if (halftoneSettings.colorMode === 'cmyk') return 'cmyk'
  return halftoneSettings.pattern
}

/** Spelled-out layer numbers for PDF plate labels (1-based). Falls back to
 *  the numeral past the table. */
const NUMBER_WORDS = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen', 'Twenty',
]
function layerWord(n: number): string {
  return NUMBER_WORDS[n] ?? String(n)
}

function scaleImageData(source: ImageData, targetWidth: number, targetHeight: number): ImageData {
  const srcCanvas = document.createElement('canvas')
  srcCanvas.width = source.width
  srcCanvas.height = source.height
  const srcCtx = srcCanvas.getContext('2d')!
  srcCtx.putImageData(source, 0, 0)

  const dstCanvas = document.createElement('canvas')
  dstCanvas.width = targetWidth
  dstCanvas.height = targetHeight
  const dstCtx = dstCanvas.getContext('2d')!
  dstCtx.drawImage(srcCanvas, 0, 0, targetWidth, targetHeight)

  return dstCtx.getImageData(0, 0, targetWidth, targetHeight)
}

/** Strip preview-only color overrides so exports are always black-on-white. */
function bwSettings(s: HalftoneSettings): HalftoneSettings {
  return { ...s, fgColor: '#000000', bgColor: '#ffffff' }
}

/**
 * Colorize a black-on-white halftone channel for multiply-blend compositing.
 * 0 (full ink) → process ink color   255 (no ink) → white
 */
function colorizeForMultiply(imgData: ImageData, hex: string): ImageData {
  const inkR = parseInt(hex.slice(1, 3), 16)
  const inkG = parseInt(hex.slice(3, 5), 16)
  const inkB = parseInt(hex.slice(5, 7), 16)
  const { data, width, height } = imgData
  const out = new Uint8ClampedArray(data.length)
  for (let i = 0; i < width * height; i++) {
    const coverage = (255 - data[i * 4]) / 255   // 0=no ink, 1=full ink
    out[i * 4]     = Math.round(255 + (inkR - 255) * coverage)
    out[i * 4 + 1] = Math.round(255 + (inkG - 255) * coverage)
    out[i * 4 + 2] = Math.round(255 + (inkB - 255) * coverage)
    out[i * 4 + 3] = 255
  }
  return new ImageData(out, width, height)
}

/**
 * Colorize a black-on-white channel for source-over compositing (spot colors).
 * 0 (full ink) → spot color at full opacity   255 (no ink) → transparent
 */
function colorizeForOverlay(imgData: ImageData, hex: string): ImageData {
  const inkR = parseInt(hex.slice(1, 3), 16)
  const inkG = parseInt(hex.slice(3, 5), 16)
  const inkB = parseInt(hex.slice(5, 7), 16)
  const { data, width, height } = imgData
  const out = new Uint8ClampedArray(data.length)
  for (let i = 0; i < width * height; i++) {
    out[i * 4]     = inkR
    out[i * 4 + 1] = inkG
    out[i * 4 + 2] = inkB
    out[i * 4 + 3] = 255 - data[i * 4]   // 0=ink→opaque, 255=paper→transparent
  }
  return new ImageData(out, width, height)
}

// ─── Spot channel rendering ───────────────────────────────────────────────────

/**
 * Render each enabled spot color to a black-on-white canvas at full export resolution.
 * Flat channels use renderFlat (no halftoning); halftone channels use renderHalftone.
 * Returns a map of color id → { canvas, label }.
 */
async function renderSpotChannelCanvases(
  options: ExportOptions
): Promise<Map<string, { canvas: HTMLCanvasElement; label: string; bleedPx?: number }>> {
  const { source, transformSettings, halftoneSettings: rawSettings, spotSettings, outputSettings } = options
  const halftoneSettings = bwSettings(rawSettings)
  const targetWidth  = Math.round(outputSettings.widthInches  * outputSettings.dpi)
  const targetHeight = Math.round(outputSettings.heightInches * outputSettings.dpi)

  const transformed = applyTransforms(source, transformSettings)
  const scaled      = scaleImageData(transformed, targetWidth, targetHeight)

  // Separate ALL colors so disabled ones claim their own pixels — preventing
  // redistribution to enabled neighbors.  Only enabled colors get rendered/exported.
  const labelData = computeSpotLabels(scaled, spotSettings.colors,
      spotSettings.paperWhite ? { enabled: true, threshold: spotSettings.paperWhiteThreshold ?? 92 } : undefined)

  // Layer edit mode: apply painted ownership overrides on top of the classified
  // partition, mirroring useHalftonePreview.ts's editedLabels memo exactly —
  // same gating (skip when the masks' geometry no longer matches the current
  // transform) — so exported plates match the preview. Masks are painted at
  // transformed-source dims; the label field here is at OUTPUT resolution, so
  // scale them first (nearest-neighbour) or applyLabelEdits would silently
  // drop them on a dimension mismatch.
  const liveEditMasks = options.editMasks
    ? activeEditMasks(options.editMasks, options.editMasksKeys ?? {}, transformSettings) : null
  const scaledEditMasks = liveEditMasks && liveEditMasks.size > 0
    ? scaleEditMasks(liveEditMasks, targetWidth, targetHeight) : null
  const beforeDither = maybeApplyMosaic(scaledEditMasks
    ? applyLabelEdits(labelData, scaledEditMasks, spotSettings.colors, {
        mode: spotSettings.separationMode, manualOrder: spotSettings.manualOrder,
      })
    : labelData, spotSettings, outputSettings.widthInches)
  const edited = maybeDitherEdges(beforeDither, spotSettings, outputSettings.widthInches)

  const reachPx = (spotSettings.buildupReachInches ?? 0) > 0
    ? Math.max(1, Math.round(spotSettings.buildupReachInches! * outputSettings.dpi))
    : 0
  const halftoneIds = new Set(
    spotSettings.colors.filter(c => c.renderMode === 'halftone' && c.type !== 'background').map(c => c.id),
  )
  const buildChannels = (ld: SpotLabelData) =>
    buildSpotChannels(ld, (spotSettings.smoothing ?? 0) / 100, spotSettings.separationMode ?? 'knockout', reachPx, halftoneIds, spotSettings.manualOrder ?? false)
  const channels = buildChannels(edited)
  const baseChannels = unditheredChannels(beforeDither, edited, spotSettings, buildChannels)
  const enabledColors = spotSettings.colors.filter((c) => c.enabled)

  const radialCenter = {
    x: scaled.width  * (halftoneSettings.radialOriginX ?? 0.5),
    y: scaled.height * (halftoneSettings.radialOriginY ?? 0.5),
  }

  // Build the mask overlay once at target resolution — applied to every plate.
  // The overlay covers the image rect only (no bleed extension); bleed areas
  // are outside the mask region and are left as-is (full ink for background plates).
  const ms = options.maskSettings ?? { enabled: false, invert: false, source: 'auto' as const }
  const maskOverlay = await buildMaskOverlay(options.mask ?? null, ms, targetWidth, targetHeight)

  const result = new Map<string, { canvas: HTMLCanvasElement; label: string; bleedPx?: number }>()

  // Underbase plate (printed first): union of all inked area, choked inward.
  if (spotSettings.underbase?.enabled) {
    const chokePx = Math.round((spotSettings.underbase.chokeInches ?? 0) * outputSettings.dpi)
    const ubCanvas = document.createElement('canvas')
    ubCanvas.width = targetWidth; ubCanvas.height = targetHeight
    ubCanvas.getContext('2d')!.putImageData(buildUnderbaseChannel(edited, chokePx), 0, 0)
    if (maskOverlay) applyCutOverlayToCanvas(ubCanvas, maskOverlay)
    result.set('__underbase__', { canvas: ubCanvas, label: 'Underbase' })
  }

  // Key plate content (dots + edge stroke + outline), rendered black-on-white.
  // Built before the per-color loop so it can be merged directly into the
  // darkest color's plate instead of exported as its own layer.
  let keyCanvas: HTMLCanvasElement | null = null
  if (spotSettings.key?.enabled) {
    const key = spotSettings.key
    const edgeMask = key.strokeEnabled
      ? buildExportEdgeMask(transformed, targetWidth, targetHeight, key.strokeThreshold ?? 0.3, key.strokeWidth ?? 2)
      : null
    const outlineMask = key.outlineEnabled
      ? computeAlphaBoundaryMask(scaled, key.outlineWidth ?? 3)
      : null
    const smoothing = (spotSettings.smoothing ?? 0) / 100
    const dotsExcluded = spotSettings.colors.filter(c => c.enabled && c.keyDots === false)
    const strokeExcluded = spotSettings.colors.filter(c => c.enabled && c.keyStroke === false)
    const maxTrap = (cs: SpotColor[]) => cs.reduce((m, c) => Math.max(m, trapFor(c, spotSettings)), 0)
    // Pad covers AA rim + vectorize deviation (~3px) plus the excluded colors' trap;
    // the stroke knockout additionally covers the dilated stroke width.
    const dotsPad = dotsExcluded.length ? 3 + maxTrap(dotsExcluded) : 0
    const strokePad = strokeExcluded.length ? 3 + maxTrap(strokeExcluded) + (spotSettings.key?.strokeWidth ?? 2) + 1 : 0
    const dotsKo = buildOwnershipMask(edited, dotsExcluded.map(c => c.id), { smoothing, padPx: dotsPad })
    const strokeKo = buildOwnershipMask(edited, strokeExcluded.map(c => c.id), { smoothing, padPx: strokePad })
    // Key plate erase brush: reserved KEY_EDIT_ID entry in the same edit-masks
    // map, converted to a black-on-white knockout and applied last inside
    // buildKeyPlateCanvas (after dots/stroke/outline) so one brush wipes all
    // of them uniformly. Uses the same scaled/gated masks as the label edits above.
    const keyEraseKo = scaledEditMasks ? keyEraseKnockoutCanvas(scaledEditMasks) : null
    const eraseMask = keyEraseKo
      ? keyEraseKo.getContext('2d')!.getImageData(0, 0, targetWidth, targetHeight)
      : null
    keyCanvas = buildKeyPlateCanvas({
      width: targetWidth,
      height: targetHeight,
      dotsSource: scaled,
      key,
      baseSettings: halftoneSettings,
      renderDpi: outputSettings.dpi,
      isExport: true,
      radialCenter,
      edgeMask,
      outlineMask,
      dotsKnockout: dotsKo,
      strokeKnockout: strokeKo,
      eraseMask,
    })
  }

  // When merging, fold the key plate's ink directly into the darkest enabled
  // color's plate (one screen, that color's ink) instead of exporting it as a
  // separate overprinted layer. Falls back to a standalone key plate if there's
  // no enabled spot color to merge into.
  const keyMergeTarget = spotSettings.key?.enabled
    ? resolveMergeTarget(spotSettings.colors, spotSettings.key)
    : null

  for (const color of enabledColors) {
    const channelData = channels.get(color.id)
    if (!channelData) continue

    // Bleed: expand the channel source data BEFORE rendering so the halftone
    // (or flat fill) naturally extends into the bleed area.  Same approach as
    // the preview — avoids the solid-black border that a post-render expansion
    // would produce for halftone backgrounds.
    const bleedPx = bleedPxFor(color, outputSettings, outputSettings.dpi)

    let effectiveChannelData = channelData
    let renderW = targetWidth
    let renderH = targetHeight
    if (bleedPx > 0) {
      const expW = targetWidth  + 2 * bleedPx
      const expH = targetHeight + 2 * bleedPx
      // Build expanded channel: border = 0 (full ink), image = original channel
      const expandSrc = document.createElement('canvas')
      expandSrc.width = targetWidth; expandSrc.height = targetHeight
      expandSrc.getContext('2d')!.putImageData(channelData, 0, 0)
      const expandDst = document.createElement('canvas')
      expandDst.width = expW; expandDst.height = expH
      const expandCtx = expandDst.getContext('2d')!
      expandCtx.fillStyle = '#000000'
      expandCtx.fillRect(0, 0, expW, expH)
      expandCtx.drawImage(expandSrc, bleedPx, bleedPx)
      effectiveChannelData = expandCtx.getImageData(0, 0, expW, expH)
      renderW = expW; renderH = expH
    }

    const canvas = document.createElement('canvas')
    canvas.width  = renderW
    canvas.height = renderH
    const ctx = canvas.getContext('2d')!

    const isFlat = color.renderMode === 'flat'
    if (isFlat && smoothFor(color, spotSettings) && bleedPx === 0) {
      // Vectorize the flat mask for smooth (non-staircased) edges. Bleed plates
      // fall back to raster fill (their edge runs off into the trimmed margin).
      fillFlatVector(ctx, renderW, renderH, channelData, color.threshold, spotSettings.smoothFlatStrength ?? 50,
        baseChannels?.get(color.id))
    } else if (isFlat) {
      renderFlat(ctx, effectiveChannelData, color.threshold)
    } else {
      renderHalftone(ctx, {
        source: effectiveChannelData,
        settings: { ...halftoneSettings, angle: color.angle, lpi: color.lpi },
        renderDpi: outputSettings.dpi,
        radialCenter,
        isExport: true,
      })
    }

    // Merge the key plate's ink into this color's plate (one screen) when
    // The key's merge target resolves to this color — masked/trapped together below.
    if (keyMergeTarget && color.id === keyMergeTarget.id && keyCanvas) {
      applyEdgeMaskToCanvas(canvas, keyCanvas.getContext('2d')!.getImageData(0, 0, targetWidth, targetHeight))
    }

    // Apply mask overlay to the image-rect portion of the plate.
    // Bleed extends OUTSIDE the mask region — leave those pixels as-is
    // (they're in the margin and won't appear in the final trimmed piece).
    if (maskOverlay) {
      ctx.drawImage(maskOverlay, bleedPx, bleedPx)
    }

    // Trap: dilate the plate so this layer's ink spreads outward, overlapping
    // neighbouring colors on press and hiding visible paper seams.
    const trap = trapFor(color, spotSettings)
    const finalCanvas = trap > 0 ? dilateMask(canvas, trap) : canvas

    result.set(color.id, { canvas: finalCanvas, label: color.name, bleedPx: bleedPx || undefined })
  }

  // Key plate: exported as its own layer only when NOT merged into a color
  // plate above (merge is off, or there's no enabled spot color to merge into).
  if (keyCanvas && !keyMergeTarget) {
    if (maskOverlay) applyCutOverlayToCanvas(keyCanvas, maskOverlay)
    result.set('__key__', { canvas: keyCanvas, label: 'Key' })
  }

  // Merge plates whose merge target resolves to another plate (one screen per
  // group). resolveMergeChains follows chains (A→B while B→C lands A on C
  // too — this runs AFTER the key was composited into its target above, so a
  // key targeting B while B merges into C lands correctly on C with no extra
  // handling needed) and omits any colors caught in a cycle. Union is a
  // multiply/darken composite (black ink wins); the combined plate inherits
  // the largest bleed so a bleed background survives the merge.
  const mergeChains = resolveMergeChains(spotSettings.colors)
  const mergeGroups = new Map<string, string[]>()   // destId -> [sourceIds]
  for (const [sourceId, destId] of mergeChains) {
    if (!mergeGroups.has(destId)) mergeGroups.set(destId, [])
    mergeGroups.get(destId)!.push(sourceId)
  }
  for (const [destId, sourceIds] of mergeGroups) {
    const targetEntry = result.get(destId)
    if (!targetEntry) continue
    const mergers: { canvas: HTMLCanvasElement; bleedPx: number }[] = []
    for (const sourceId of sourceIds) {
      const e = result.get(sourceId)
      if (!e) continue
      mergers.push({ canvas: e.canvas, bleedPx: e.bleedPx ?? 0 })
      result.delete(sourceId)
    }
    if (!mergers.length) continue
    const targetBleed = targetEntry.bleedPx ?? 0
    const Bc = Math.max(targetBleed, ...mergers.map((m) => m.bleedPx))
    let combined = targetEntry.canvas
    if (Bc !== targetBleed) {
      const cc = document.createElement('canvas')
      cc.width = targetWidth + 2 * Bc
      cc.height = targetHeight + 2 * Bc
      const cx = cc.getContext('2d')!
      cx.fillStyle = '#ffffff'
      cx.fillRect(0, 0, cc.width, cc.height)
      cx.drawImage(targetEntry.canvas, Bc - targetBleed, Bc - targetBleed)
      combined = cc
    }
    const ccx = combined.getContext('2d')!
    ccx.globalCompositeOperation = 'multiply'
    for (const m of mergers) ccx.drawImage(m.canvas, Bc - m.bleedPx, Bc - m.bleedPx)
    ccx.globalCompositeOperation = 'source-over'
    result.set(destId, { canvas: combined, label: targetEntry.label, bleedPx: Bc || undefined })
  }

  // Mask boundary stroke: its own dedicated keyline plate (black on white).
  const stroke = await buildMaskStroke(
    options.mask ?? null, ms, targetWidth, targetHeight,
    Math.round((ms.strokeWidthInches ?? 0) * outputSettings.dpi),
  )
  if (stroke) result.set('__maskstroke__', { canvas: stroke.plate, label: 'Mask Stroke' })

  return result
}

// ─── CMYK channel rendering ───────────────────────────────────────────────────

async function renderChannelCanvases(options: ExportOptions): Promise<Map<string, HTMLCanvasElement>> {
  const { source, transformSettings, halftoneSettings: rawSettings, cmykSettings, outputSettings } = options
  const halftoneSettings = bwSettings(rawSettings)
  const targetWidth  = Math.round(outputSettings.widthInches  * outputSettings.dpi)
  const targetHeight = Math.round(outputSettings.heightInches * outputSettings.dpi)
  const transformed = applyTransforms(source, transformSettings)
  const scaled      = scaleImageData(transformed, targetWidth, targetHeight)
  const channels    = separateChannels(scaled)
  const result      = new Map<string, HTMLCanvasElement>()

  const radialCenter = {
    x: scaled.width  * (halftoneSettings.radialOriginX ?? 0.5),
    y: scaled.height * (halftoneSettings.radialOriginY ?? 0.5),
  }

  // Build mask overlay once for the target size, shared across all channels.
  const ms = options.maskSettings ?? { enabled: false, invert: false, source: 'auto' as const }
  const maskOverlay = await buildMaskOverlay(options.mask ?? null, ms, targetWidth, targetHeight)

  for (const ch of ['c', 'm', 'y', 'k'] as const) {
    if (!cmykSettings[ch].enabled) continue
    const canvas = document.createElement('canvas')
    canvas.width  = targetWidth
    canvas.height = targetHeight
    const ctx = canvas.getContext('2d')!

    renderHalftone(ctx, {
      source: channels[ch],
      ...cmykPlate(halftoneSettings, cmykSettings, ch),
      renderDpi: outputSettings.dpi,
      radialCenter,
      isExport: true,
    })

    if (maskOverlay) applyCutOverlayToCanvas(canvas, maskOverlay)

    result.set(ch, canvas)
  }

  return result
}

// ─── Composite (single-image) render ─────────────────────────────────────────

async function renderFullRes(options: ExportOptions): Promise<HTMLCanvasElement> {
  const { source, transformSettings, halftoneSettings: rawSettings, cmykSettings, outputSettings } = options
  const halftoneSettings = bwSettings(rawSettings)
  const targetWidth  = Math.round(outputSettings.widthInches  * outputSettings.dpi)
  const targetHeight = Math.round(outputSettings.heightInches * outputSettings.dpi)

  const transformed = applyTransforms(source, transformSettings)
  const scaled      = scaleImageData(transformed, targetWidth, targetHeight)

  const canvas = document.createElement('canvas')
  canvas.width  = targetWidth
  canvas.height = targetHeight
  const ctx = canvas.getContext('2d')!

  const radialCenter = {
    x: scaled.width  * (halftoneSettings.radialOriginX ?? 0.5),
    y: scaled.height * (halftoneSettings.radialOriginY ?? 0.5),
  }

  if (halftoneSettings.colorMode === 'cmyk') {
    const channels = separateChannels(scaled)
    const keys = ['c', 'm', 'y', 'k'] as const

    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, targetWidth, targetHeight)

    for (const ch of keys) {
      if (!cmykSettings[ch].enabled) continue
      const offCanvas = document.createElement('canvas')
      offCanvas.width  = targetWidth
      offCanvas.height = targetHeight
      const offCtx = offCanvas.getContext('2d')!

      renderHalftone(offCtx, {
        source: channels[ch],
        ...cmykPlate(halftoneSettings, cmykSettings, ch),
        renderDpi: outputSettings.dpi,
        radialCenter,
        isExport: true,
      })

      ctx.globalCompositeOperation = 'multiply'
      ctx.drawImage(offCanvas, 0, 0)
    }
    ctx.globalCompositeOperation = 'source-over'
  } else {
    renderHalftone(ctx, {
      source: scaled,
      settings: halftoneSettings,
      renderDpi: outputSettings.dpi,
      radialCenter,
      isExport: true,
    })
  }

  // Apply global mask overlay — converts cut pixels to white (no ink) on the
  // composite output.  Applied last so it overrides all CMYK/grayscale layers.
  const ms = options.maskSettings ?? { enabled: false, invert: false, source: 'auto' as const }
  const maskOverlay = await buildMaskOverlay(options.mask ?? null, ms, targetWidth, targetHeight)
  if (maskOverlay) applyCutOverlayToCanvas(canvas, maskOverlay)

  // Boundary stroke composited on top (keyline) for the single-image export.
  const stroke = await buildMaskStroke(
    options.mask ?? null, ms, targetWidth, targetHeight,
    Math.round((ms.strokeWidthInches ?? 0) * outputSettings.dpi),
  )
  if (stroke) ctx.drawImage(stroke.colored, 0, 0)

  return canvas
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Renders a colour-accurate proof of exactly what will be printed into a canvas:
 * the halftone (or flat) render composited in ink colours, surrounded by a white margin.
 * Grayscale uses the fg/bg colour pickers; CMYK uses process colours (C/M/Y/K
 * multiply-blended on white); spot uses each colour's hex composited source-over
 * on a white background.
 *
 * Returns the proof canvas. Extracted so thumbnail generation can call it at low DPI.
 */
export async function renderProofCanvas(options: ExportOptions): Promise<HTMLCanvasElement> {
  const { source, transformSettings, halftoneSettings, cmykSettings, spotSettings, outputSettings } = options
  const { widthInches, dpi } = outputSettings
  const m = resolveMargins(outputSettings)
  const mL = Math.round(m.left * dpi)
  const mR = Math.round(m.right * dpi)
  const mT = Math.round(m.top * dpi)
  const mB = Math.round(m.bottom * dpi)

  const targetW  = Math.round(widthInches  * dpi)

  const transformed = applyTransforms(source, transformSettings)

  // Derive targetH from the transformed image's actual aspect ratio so the
  // proof is never distorted (crop/rotation can change the aspect ratio without
  // the output settings being updated to match).
  const targetH = Math.round(targetW * transformed.height / transformed.width)

  const scaled = scaleImageData(transformed, targetW, targetH)

  const radialCenter = {
    x: scaled.width  * (halftoneSettings.radialOriginX ?? 0.5),
    y: scaled.height * (halftoneSettings.radialOriginY ?? 0.5),
  }

  // ── Render the halftone/flat image in colour ─────────────────────────────
  const imgCanvas = document.createElement('canvas')
  imgCanvas.width  = targetW
  imgCanvas.height = targetH
  const imgCtx = imgCanvas.getContext('2d')!

  // Create proof canvas up front so the spot branch can paint background-bleed
  // layers directly into the margin area (before imgCanvas is composited).
  const totalW = targetW + mL + mR
  const totalH = targetH + mT + mB
  const proofCanvas = document.createElement('canvas')
  proofCanvas.width  = totalW
  proofCanvas.height = totalH
  const proofCtx = proofCanvas.getContext('2d')!
  // Substrate (paper/garment) colour backs the proof so dark/colored stock previews honestly.
  proofCtx.fillStyle = spotSettings.substrate || '#ffffff'
  proofCtx.fillRect(0, 0, totalW, totalH)

  if (halftoneSettings.colorMode === 'cmyk') {
    // Process-colour multiply composite
    const CMYK_INK = { c: '#00ffff', m: '#ff00ff', y: '#ffff00', k: '#000000' }
    const channels = separateChannels(scaled)

    imgCtx.fillStyle = '#ffffff'
    imgCtx.fillRect(0, 0, targetW, targetH)

    for (const ch of ['c', 'm', 'y', 'k'] as const) {
      if (!cmykSettings[ch].enabled) continue
      const offCanvas = document.createElement('canvas')
      offCanvas.width  = targetW
      offCanvas.height = targetH
      const offCtx = offCanvas.getContext('2d')!

      renderHalftone(offCtx, {
        source: channels[ch],
        ...cmykPlate(bwSettings(halftoneSettings), cmykSettings, ch),
        renderDpi: dpi,
        radialCenter,
        outputDpi: dpi,
        isExport: true,
      })

      const colored = colorizeForMultiply(offCtx.getImageData(0, 0, targetW, targetH), CMYK_INK[ch])
      offCtx.putImageData(colored, 0, 0)
      imgCtx.globalCompositeOperation = 'multiply'
      imgCtx.drawImage(offCanvas, 0, 0)
    }
    imgCtx.globalCompositeOperation = 'source-over'

  } else if (halftoneSettings.colorMode === 'spot') {
    // Separate ALL colors so disabled ones retain their pixels (paper/white).
    const buildup = spotSettings.separationMode === 'buildup'
    const proofLabelData = computeSpotLabels(scaled, spotSettings.colors,
      spotSettings.paperWhite ? { enabled: true, threshold: spotSettings.paperWhiteThreshold ?? 92 } : undefined)

    // Layer edit mode: same gating/scaling as renderSpotChannelCanvases above —
    // mirrors useHalftonePreview.ts's editedLabels memo so the proof matches
    // the preview. Label field here is at proof resolution (targetW×targetH).
    const proofLiveEditMasks = options.editMasks
      ? activeEditMasks(options.editMasks, options.editMasksKeys ?? {}, transformSettings) : null
    const proofScaledEditMasks = proofLiveEditMasks && proofLiveEditMasks.size > 0
      ? scaleEditMasks(proofLiveEditMasks, targetW, targetH) : null
    const proofBeforeDither = maybeApplyMosaic(proofScaledEditMasks
      ? applyLabelEdits(proofLabelData, proofScaledEditMasks, spotSettings.colors, {
          mode: spotSettings.separationMode, manualOrder: spotSettings.manualOrder,
        })
      : proofLabelData, spotSettings, outputSettings.widthInches)
    const editedProofLabels = maybeDitherEdges(proofBeforeDither, spotSettings, outputSettings.widthInches)

    const proofReachPx = (spotSettings.buildupReachInches ?? 0) > 0
      ? Math.max(1, Math.round(spotSettings.buildupReachInches! * dpi))
      : 0
    const halftoneIds = new Set(
      spotSettings.colors.filter(c => c.renderMode === 'halftone' && c.type !== 'background').map(c => c.id),
    )
    const manualOrder = spotSettings.manualOrder ?? false
    const buildProofChannels = (ld: SpotLabelData) =>
      buildSpotChannels(ld, (spotSettings.smoothing ?? 0) / 100, spotSettings.separationMode ?? 'knockout', proofReachPx, halftoneIds, manualOrder)
    const channels = buildProofChannels(editedProofLabels)
    const proofBaseChannels = unditheredChannels(proofBeforeDither, editedProofLabels, spotSettings, buildProofChannels)
    // Build-up overprints, so paint light→dark (darkest opaque ink ends up on top).
    // Manual order: the array order IS the print order, so no re-sort.
    const enabledColors = spotSettings.colors.filter((c) => c.enabled)
      .sort((a, b) => (buildup && !manualOrder ? b.lab[0] - a.lab[0] : 0))

    // NOTE: imgCtx is intentionally left transparent (no substrate fill).
    // proofCanvas provides the substrate background; background-bleed layers
    // draw directly onto proofCanvas so their ink extends into the margin area.
    // Non-bleed layers draw onto imgCanvas which is then composited on top.

    // Underbase (bottom layer): union of inked area, choked, in its ink colour.
    if (spotSettings.underbase?.enabled) {
      const chokePx = Math.round((spotSettings.underbase.chokeInches ?? 0) * dpi)
      const ubColored = colorizeForOverlay(buildUnderbaseChannel(editedProofLabels, chokePx), spotSettings.underbase.color || '#c0c0c0')
      const ubCanvas = document.createElement('canvas')
      ubCanvas.width = targetW; ubCanvas.height = targetH
      ubCanvas.getContext('2d')!.putImageData(ubColored, 0, 0)
      imgCtx.drawImage(ubCanvas, 0, 0)
    }

    // Key plate content (dots + edge stroke + outline), rendered black-on-white.
    // Built before the per-color loop so it can be merged directly into the
    // darkest color's plate instead of overprinted as its own layer.
    let keyCanvas: HTMLCanvasElement | null = null
    if (spotSettings.key?.enabled) {
      const key = spotSettings.key
      const edgeMask = key.strokeEnabled
        ? buildExportEdgeMask(transformed, targetW, targetH, key.strokeThreshold ?? 0.3, key.strokeWidth ?? 2)
        : null
      const outlineMask = key.outlineEnabled
        ? computeAlphaBoundaryMask(scaled, key.outlineWidth ?? 3)
        : null
      const smoothing = (spotSettings.smoothing ?? 0) / 100
      const dotsExcluded = spotSettings.colors.filter(c => c.enabled && c.keyDots === false)
      const strokeExcluded = spotSettings.colors.filter(c => c.enabled && c.keyStroke === false)
      const maxTrap = (cs: SpotColor[]) => cs.reduce((m, c) => Math.max(m, trapFor(c, spotSettings)), 0)
      // Pad covers AA rim + vectorize deviation (~3px) plus the excluded colors' trap;
      // the stroke knockout additionally covers the dilated stroke width.
      const dotsPad = dotsExcluded.length ? 3 + maxTrap(dotsExcluded) : 0
      const strokePad = strokeExcluded.length ? 3 + maxTrap(strokeExcluded) + (spotSettings.key?.strokeWidth ?? 2) + 1 : 0
      const dotsKo = buildOwnershipMask(editedProofLabels, dotsExcluded.map(c => c.id), { smoothing, padPx: dotsPad })
      const strokeKo = buildOwnershipMask(editedProofLabels, strokeExcluded.map(c => c.id), { smoothing, padPx: strokePad })
      // Key plate erase brush — see renderSpotChannelCanvases for details.
      const keyEraseKo = proofScaledEditMasks ? keyEraseKnockoutCanvas(proofScaledEditMasks) : null
      const eraseMask = keyEraseKo
        ? keyEraseKo.getContext('2d')!.getImageData(0, 0, targetW, targetH)
        : null
      keyCanvas = buildKeyPlateCanvas({
        width: targetW,
        height: targetH,
        dotsSource: scaled,
        key,
        baseSettings: halftoneSettings,
        renderDpi: dpi,
        outputDpi: dpi,
        isExport: true,
        radialCenter,
        edgeMask,
        outlineMask,
        dotsKnockout: dotsKo,
        strokeKnockout: strokeKo,
        eraseMask,
      })
    }

    // When merging, fold the key plate's ink directly into the darkest enabled
    // color's plate (one screen, that color's hue) instead of compositing it as
    // a separate overprinted layer. Falls back to a standalone key layer if
    // there's no enabled spot color to merge into.
    const keyMergeTarget = spotSettings.key?.enabled
      ? resolveMergeTarget(spotSettings.colors, spotSettings.key)
      : null

    for (const color of enabledColors) {
      const channelData = channels.get(color.id)
      if (!channelData) continue

      // Bleed: expand the channel source data BEFORE rendering so the halftone
      // or flat fill naturally extends through the bleed area.
      const bleedPx = bleedPxFor(color, outputSettings, dpi)

      let effectiveChannelData = channelData
      let offW = targetW, offH = targetH
      if (bleedPx > 0) {
        const expW = targetW + 2 * bleedPx
        const expH = targetH + 2 * bleedPx
        const expandSrc = document.createElement('canvas')
        expandSrc.width = targetW; expandSrc.height = targetH
        expandSrc.getContext('2d')!.putImageData(channelData, 0, 0)
        const expandDst = document.createElement('canvas')
        expandDst.width = expW; expandDst.height = expH
        const expandCtx = expandDst.getContext('2d')!
        expandCtx.fillStyle = '#000000'
        expandCtx.fillRect(0, 0, expW, expH)
        expandCtx.drawImage(expandSrc, bleedPx, bleedPx)
        effectiveChannelData = expandCtx.getImageData(0, 0, expW, expH)
        offW = expW; offH = expH
      }

      const offCanvas = document.createElement('canvas')
      offCanvas.width  = offW
      offCanvas.height = offH
      const offCtx = offCanvas.getContext('2d')!

      const isFlat = color.renderMode === 'flat'
      if (isFlat && smoothFor(color, spotSettings) && bleedPx === 0) {
        fillFlatVector(offCtx, offW, offH, channelData, color.threshold, spotSettings.smoothFlatStrength ?? 50,
          proofBaseChannels?.get(color.id))
      } else if (isFlat) {
        renderFlat(offCtx, effectiveChannelData, color.threshold)
      } else {
        renderHalftone(offCtx, {
          source: effectiveChannelData,
          settings: { ...bwSettings(halftoneSettings), angle: color.angle, lpi: color.lpi },
          renderDpi: dpi,
          radialCenter,
          outputDpi: dpi,
          isExport: true,
        })
      }

      // Merge the key plate's ink into this color's plate (one screen) when
      // The key's merge target resolves to this color — trapped/colorized together below.
      if (keyMergeTarget && color.id === keyMergeTarget.id && keyCanvas) {
        applyEdgeMaskToCanvas(offCanvas, keyCanvas.getContext('2d')!.getImageData(0, 0, targetW, targetH))
      }

      // Trap: dilate the BW mask before colorize.
      const trap = trapFor(color, spotSettings)
      const maskCanvas = trap > 0 ? dilateMask(offCanvas, trap) : offCanvas
      const maskCtx = maskCanvas.getContext('2d')!
      const displayHex = boostSaturation(color.hex, spotSettings.vibrancy ?? 0)
      const maskData = maskCtx.getImageData(0, 0, maskCanvas.width, maskCanvas.height)
      const opacity = inkOpacity(color)
      if (opacity < 1) {
        // Part-transparent ink: blend against what's printed so far. Bleed
        // layers draw straight onto the (opaque, substrate-filled) proof
        // canvas; the rest onto imgCanvas, which is transparent where nothing
        // has printed yet, so flatten it over the proof canvas first.
        if (color.type === 'background' && bleedPx > 0) {
          const x = mL - bleedPx, y = mT - bleedPx
          const below = proofCtx.getImageData(x, y, maskData.width, maskData.height)
          blendInk(below, maskData, displayHex, opacity)
          proofCtx.putImageData(below, x, y)
        } else {
          const below = flattenOver(imgCtx.getImageData(0, 0, targetW, targetH),
            proofCtx.getImageData(mL, mT, targetW, targetH))
          blendInk(below.composite, maskData, displayHex, opacity)
          // Keep imgCanvas transparent where nothing has printed, so bleed
          // layers drawn later on the proof canvas still show there.
          imgCtx.putImageData(below.restore(), 0, 0)
        }
        continue
      }
      const colored = colorizeForOverlay(maskData, displayHex)
      const overlayCanvas = document.createElement('canvas')
      overlayCanvas.width = maskCanvas.width
      overlayCanvas.height = maskCanvas.height
      overlayCanvas.getContext('2d')!.putImageData(colored, 0, 0)

      if (color.type === 'background' && bleedPx > 0) {
        // Draw directly onto proofCanvas so bleed ink extends into the margin.
        // The expanded overlay is (targetW + 2*bleedPx) × (targetH + 2*bleedPx);
        // positioning at (mL - bleedPx, mT - bleedPx) lands the image-area
        // portion at (mL, mT) and lets the bleed surround it.
        proofCtx.globalCompositeOperation = 'source-over'
        proofCtx.drawImage(overlayCanvas, mL - bleedPx, mT - bleedPx)
      } else {
        imgCtx.globalCompositeOperation = 'source-over'
        imgCtx.drawImage(overlayCanvas, 0, 0)
      }
    }

    // Key plate: overprinted on top of all colors only when NOT merged into a
    // color plate above (merge is off, or there's no enabled spot color).
    if (keyCanvas && !keyMergeTarget) {
      const keyImgData = keyCanvas.getContext('2d')!.getImageData(0, 0, targetW, targetH)
      const keyColored = colorizeForOverlay(keyImgData, spotSettings.key!.color)
      const keyOverlay = document.createElement('canvas')
      keyOverlay.width = targetW; keyOverlay.height = targetH
      keyOverlay.getContext('2d')!.putImageData(keyColored, 0, 0)
      imgCtx.globalCompositeOperation = 'source-over'
      imgCtx.drawImage(keyOverlay, 0, 0)
    }

  } else {
    // Grayscale — render with the actual ink/paper colours from the UI
    renderHalftone(imgCtx, {
      source: scaled,
      settings: halftoneSettings,   // NOT stripped to b/w
      renderDpi: dpi,
      radialCenter,
      outputDpi: dpi,
      isExport: true,
    })
  }

  // ── Apply global layer mask ──────────────────────────────────────────────
  // The mask cuts through all rendered layers — applied to imgCanvas before
  // it is composited onto the proof.  Background-bleed layers on proofCanvas
  // are outside the image rect and are intentionally NOT masked (they sit in
  // the margin and bleed area, not the image area proper).
  const ms = options.maskSettings ?? { enabled: false, invert: false, source: 'auto' as const }
  const maskOverlay = await buildMaskOverlay(options.mask ?? null, ms, targetW, targetH)
  if (maskOverlay) applyCutOverlayToCanvas(imgCanvas, maskOverlay)

  // Boundary stroke (keyline) composited on top of the masked artwork.
  const stroke = await buildMaskStroke(
    options.mask ?? null, ms, targetW, targetH,
    Math.round((ms.strokeWidthInches ?? 0) * dpi),
  )
  if (stroke) imgCanvas.getContext('2d')!.drawImage(stroke.colored, 0, 0)

  // ── Wrap in margin ───────────────────────────────────────────────────────
  // proofCanvas was created above (before the mode branches) and already filled
  // white. Background-bleed spot layers were painted directly onto it; all other
  // layers are on imgCanvas and composited here.
  proofCtx.globalCompositeOperation = 'source-over'
  proofCtx.drawImage(imgCanvas, mL, mT)

  return proofCanvas
}

/**
 * Export a colour-accurate proof of exactly what will be printed:
 * the halftone (or flat) render composited in ink colours, surrounded
 * by a white margin. Grayscale uses the fg/bg colour pickers; CMYK uses
 * process colours (C/M/Y/K multiply-blended on white); spot uses each
 * colour's hex composited source-over on a white background.
 */
export async function exportColorProof(options: ExportOptions): Promise<void> {
  const { outputSettings, projectName } = options
  const proofCanvas = await renderProofCanvas(options)
  const blob = await new Promise<Blob>((resolve) => {
    proofCanvas.toBlob((b) => resolve(b!), 'image/png')
  })
  const withDpi = await setPngDpi(blob, outputSettings.dpi)
  await platform.exportWithDialog(withDpi, `${toStem(projectName, 'proof')}.png`, [{ name: 'PNG', extensions: ['png'] }])
}

/**
 * Small PNG of the processed print for the .halftones thumbnail / Finder icon.
 * Renders the color proof at a tiny DPI so the whole pipeline (spot merges,
 * bleed, key plate, vectorize) is reused at thumbnail scale. Never throws —
 * returns null on any failure so saving is never blocked.
 */
export async function generateThumbnail(options: ExportOptions, maxPx = 512): Promise<Uint8Array | null> {
  try {
    const m = resolveMargins(options.outputSettings)
    const showM = options.outputSettings.showMargin !== false
    const totalW = options.outputSettings.widthInches + (showM ? m.left + m.right : 0)
    const dpi = Math.max(8, Math.min(72, maxPx / Math.max(0.5, totalW)))
    const thumbOptions: ExportOptions = {
      ...options,
      outputSettings: { ...options.outputSettings, dpi: Math.round(dpi) },
    }
    const canvas = await renderProofCanvas(thumbOptions)
    // Clamp the longest edge to maxPx.
    const scale = Math.min(1, maxPx / Math.max(canvas.width, canvas.height))
    let out = canvas
    if (scale < 1) {
      out = document.createElement('canvas')
      out.width = Math.round(canvas.width * scale)
      out.height = Math.round(canvas.height * scale)
      out.getContext('2d')!.drawImage(canvas, 0, 0, out.width, out.height)
    }
    const blob = await new Promise<Blob | null>((r) => out.toBlob(r, 'image/png'))
    if (!blob) return null
    return new Uint8Array(await blob.arrayBuffer())
  } catch (e) {
    console.warn('[halftones] thumbnail render failed:', e)
    return null
  }
}

export async function exportPNG(options: ExportOptions): Promise<void> {
  const canvas = await renderFullRes(options)
  const stem = toStem(options.projectName, exportSuffix(options.halftoneSettings))

  // Lay out on the full print page (margin, crop marks, alignment marks) like
  // the channel/PDF exports — a grayscale halftone PNG *is* the plate you burn,
  // so it needs the same registration furniture. composeChannelPage honours the
  // margin/crop-mark toggles, so with both off this is still the bare image.
  // No plate label: a single-plate export has nothing to sort against.
  const page = composeChannelPage(canvas, 0, options.outputSettings, '', 0)

  const blob = await new Promise<Blob>((resolve) => {
    page.toBlob((b) => resolve(b!), 'image/png')
  })

  const withDpi = await setPngDpi(blob, options.outputSettings.dpi)
  await platform.exportWithDialog(withDpi, `${stem}.png`, [{ name: 'PNG', extensions: ['png'] }])
}

/**
 * Shift a left-aligned label's x so its horizontal span clears a centred
 * alignment-mark zone [centerX ± clearance]. Returns the original x when there
 * is no overlap; otherwise pushes the label fully to the nearer clear side.
 */
function clearCenterMark(x: number, textW: number, centerX: number, clearance: number): number {
  if (x + textW < centerX - clearance || x > centerX + clearance) return x
  return x + textW / 2 <= centerX
    ? centerX - clearance - textW
    : centerX + clearance
}

/**
 * Wrap a rendered channel image (black-on-white, at output resolution) into a
 * full print page: white margin on all sides plus the 0.5" crop-mark waste
 * strip, with crop marks, optional alignment marks, and a staggered plate
 * label — the raster equivalent of an exportPDF page.  Geometry mirrors
 * exportPDF exactly, scaled to pixels via dpi instead of points.
 */
function composeChannelPage(
  channelCanvas: HTMLCanvasElement,
  bleedPx: number,
  outputSettings: OutputSettings,
  label: string,
  labelXFrac: number,
): HTMLCanvasElement {
  const dpi = outputSettings.dpi
  const pxPerPt = dpi / 72
  const showCropMarks = outputSettings.cropMarks !== false
  const showMargin = outputSettings.showMargin !== false
  const showAlign = !!outputSettings.alignmentMarks

  const m = resolveMargins(outputSettings)
  const cropPx = showCropMarks ? Math.round(0.5 * dpi) : 0
  const mT = showMargin ? Math.round(m.top * dpi) : 0
  const mR = showMargin ? Math.round(m.right * dpi) : 0
  const mB = showMargin ? Math.round(m.bottom * dpi) : 0
  const mL = showMargin ? Math.round(m.left * dpi) : 0
  const imageW = Math.round(outputSettings.widthInches * dpi)
  const imageH = Math.round(outputSettings.heightInches * dpi)

  const pageW = imageW + mL + mR + 2 * cropPx
  const pageH = imageH + mT + mB + 2 * cropPx
  const offX = cropPx + mL
  const offY = cropPx + mT

  const page = document.createElement('canvas')
  page.width = pageW
  page.height = pageH
  const ctx = page.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, pageW, pageH)

  // Channel image. Bleed plates are larger than the image and shifted outward
  // so their ink runs into the margin on all sides — but clip to the trim area
  // (page minus the crop-mark waste strip) so a bleed never covers the crop
  // marks. Non-bleed plates sit inside the image rect, so this is a no-op.
  ctx.save()
  ctx.beginPath()
  ctx.rect(cropPx, cropPx, pageW - 2 * cropPx, pageH - 2 * cropPx)
  ctx.clip()
  ctx.drawImage(channelCanvas, offX - bleedPx, offY - bleedPx)
  ctx.restore()

  ctx.strokeStyle = '#000000'
  ctx.fillStyle = '#000000'
  // 1.5pt — thick enough to expose/develop reliably on screen emulsion and
  // hold ink through the mesh; thinner hairlines (e.g. 0.5pt) print fine on
  // paper proofs but burn inconsistently depending on mesh count/exposure.
  ctx.lineWidth = Math.max(1, 1.5 * pxPerPt)

  if (showCropMarks) {
    const pieceX0 = cropPx, pieceY0 = cropPx
    const pieceX1 = cropPx + mL + imageW + mR
    const pieceY1 = cropPx + mT + imageH + mB
    const gap = Math.max(3 * pxPerPt, cropPx * 0.12)
    const markLen = Math.min(cropPx - gap - 2 * pxPerPt, cropPx * 0.75)
    const corners: [number, number, number, number][] = [
      [pieceX0, pieceY0, -1, -1],
      [pieceX1, pieceY0, +1, -1],
      [pieceX0, pieceY1, -1, +1],
      [pieceX1, pieceY1, +1, +1],
    ]
    for (const [x, y, dx, dy] of corners) {
      ctx.beginPath(); ctx.moveTo(x + dx * gap, y); ctx.lineTo(x + dx * (gap + markLen), y); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(x, y + dy * gap); ctx.lineTo(x, y + dy * (gap + markLen)); ctx.stroke()
    }
  }

  if (showAlign && cropPx >= 6 * pxPerPt) {
    const half = cropPx / 2
    const radius = Math.min(8 * pxPerPt, cropPx * 0.36)
    const armLen = radius * 1.4
    const cx = offX + imageW / 2
    const cy = offY + imageH / 2
    const positions = [
      { x: cx, y: half },
      { x: cx, y: offY + imageH + mB + half },
      { x: half, y: cy },
      { x: offX + imageW + mR + half, y: cy },
    ]
    for (const { x, y } of positions) {
      ctx.beginPath(); ctx.arc(x, y, radius, 0, 2 * Math.PI); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(x - armLen, y); ctx.lineTo(x + armLen, y); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(x, y - armLen); ctx.lineTo(x, y + armLen); ctx.stroke()
    }
  }

  // Plate label, staggered across the width so stacked plates don't overlap.
  if (label) {
    const lx = offX + imageW * labelXFrac
    ctx.fillStyle = '#000000'
    ctx.textBaseline = 'middle'
    if (cropPx > 0) {
      // Fill ~55% of the waste strip's height and centre it vertically.
      const fontPx = Math.round(cropPx * 0.55)
      ctx.font = `${fontPx}px sans-serif`
      let tx = lx
      // Keep clear of the top-centre alignment mark (same waste strip).
      if (showAlign && cropPx >= 6 * pxPerPt) {
        const radius = Math.min(8 * pxPerPt, cropPx * 0.36)
        const armLen = radius * 1.4
        const w = ctx.measureText(label).width
        tx = clearCenterMark(lx, w, offX + imageW / 2, armLen + 4 * pxPerPt)
      }
      ctx.fillText(label, tx, cropPx / 2)
    } else {
      // No waste strip — small label centred in the top margin instead.
      const fontPx = Math.max(8, Math.round(8 * pxPerPt))
      ctx.font = `${fontPx}px sans-serif`
      ctx.fillText(label, lx, Math.max(fontPx, mT / 2))
    }
  }

  return page
}

export async function exportChannelPNGs(options: ExportOptions): Promise<void> {
  const stem = toStem(options.projectName, exportSuffix(options.halftoneSettings))
  const dpi = options.outputSettings.dpi
  const entries: { name: string; blob: Blob }[] = []

  const pushCanvas = async (canvas: HTMLCanvasElement, name: string) => {
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), 'image/png'))
    const withDpi = await setPngDpi(blob, dpi)
    entries.push({ name, blob: withDpi })
  }

  if (options.halftoneSettings.colorMode === 'spot') {
    const spotEntries = [...(await renderSpotChannelCanvases(options)).entries()]
    const layerCount = spotEntries.length
    // Plate labels exist to sort a physical stack of films — pointless when
    // there's only one plate (the filename already identifies it).
    const single = layerCount === 1
    let colorN = 0
    for (let i = 0; i < spotEntries.length; i++) {
      const [id, { canvas, bleedPx }] = spotEntries[i]
      // Special plates keep their own labels; color plates get layer numbers
      // (one/two/three…) counted independently so underbase/key/stroke don't shift them.
      let label: string, slug: string
      if (id === '__underbase__')      { label = 'Underbase';   slug = 'underbase' }
      else if (id === '__key__')       { label = 'Key';         slug = 'key' }
      else if (id === '__maskstroke__'){ label = 'Mask Stroke'; slug = 'mask-stroke' }
      else { colorN++; label = layerWord(colorN); slug = label.toLowerCase() }
      const page = composeChannelPage(canvas, bleedPx ?? 0, options.outputSettings, single ? '' : label, i / layerCount)
      await pushCanvas(page, `${stem}-${slug}.png`)
    }
  } else {
    const channelCanvases = [...(await renderChannelCanvases(options)).entries()]
    const channelNames: Record<string, string> = { c: 'cyan', m: 'magenta', y: 'yellow', k: 'black' }
    const channelLabels: Record<string, string> = { c: 'Cyan', m: 'Magenta', y: 'Yellow', k: 'Black' }
    const single = channelCanvases.length === 1
    for (let i = 0; i < channelCanvases.length; i++) {
      const [ch, canvas] = channelCanvases[i]
      const page = composeChannelPage(canvas, 0, options.outputSettings, single ? '' : channelLabels[ch], i / channelCanvases.length)
      await pushCanvas(page, `${stem}-${channelNames[ch]}.png`)
    }
  }

  await platform.exportChannelsWithDialog(entries, stem)
}

// ─── Vector PDF rendering ─────────────────────────────────────────────────────

/**
 * Patterns that can be rendered as PDF vector paths.
 * Others fall back to the raster (PNG-embed) path.
 */
const VECTOR_PATTERNS = new Set(['dot', 'hex', 'ellipse', 'diamond', 'line', 'euclidean', 'radial-lines'])

type JsPDF = InstanceType<typeof import('jspdf').jsPDF>

/** Fill a closed polygon given as offsets (points) from (x, y). */
function fillPolygon(pdf: JsPDF, x: number, y: number, pts: [number, number][]) {
  const steps = pts.slice(1).map(([px, py], i) => [px - pts[i][0], py - pts[i][1]])
  pdf.lines(steps, x + pts[0][0], y + pts[0][1], [1, 1], 'F', true)
}

/**
 * Render a grayscale halftone layer directly as vector PDF paths.
 * Uses the same grid iteration as the canvas renderer; emits jsPDF
 * draw calls instead of Path2D.  Only called for VECTOR_PATTERNS.
 */
function renderVectorLayer(
  source: ImageData,
  pdf: JsPDF,
  halftoneSettings: HalftoneSettings,
  outputSettings: OutputSettings,
  imgOffX: number,
  imgOffY: number,
  imageWPts: number,
  imageHPts: number,
) {
  const { lpi, angle, pattern } = halftoneSettings
  const { width, height } = source

  // Cell size in source-image pixels (not output pixels)
  const sourcePixelsPerInch = width / outputSettings.widthInches
  const cellSizePx = sourcePixelsPerInch / lpi
  if (cellSizePx < 0.5) return  // too fine to be useful

  // Scale from source pixels → PDF points
  const pxToPtX = imageWPts / width
  const pxToPtY = imageHPts / height

  const gray = precomputeGrayscale(source)
  const angleRad = (angle * Math.PI) / 180
  const cos = Math.cos(angleRad)
  const sin = Math.sin(angleRad)

  const isHex = pattern === 'hex'
  const rowSpacing = isHex ? cellSizePx * (Math.sqrt(3) / 2) : cellSizePx
  const diagonal   = Math.sqrt(width * width + height * height)
  const gridCols   = Math.ceil(diagonal / cellSizePx) + 2
  const gridRows   = Math.ceil(diagonal / rowSpacing) + 2
  const offsetX    = width  / 2
  const offsetY    = height / 2

  pdf.setFillColor(0, 0, 0)
  pdf.setDrawColor(0, 0, 0)

  for (let row = -gridRows; row <= gridRows; row++) {
    for (let col = -gridCols; col <= gridCols; col++) {
      const hexOffset = isHex && row % 2 !== 0 ? cellSizePx / 2 : 0
      const gx = col * cellSizePx + hexOffset
      const gy = row * rowSpacing
      const ix = gx * cos - gy * sin + offsetX
      const iy = gx * sin + gy * cos + offsetY

      if (ix < -cellSizePx || ix > width  + cellSizePx) continue
      if (iy < -cellSizePx || iy > height + cellSizePx) continue

      const brightness  = sampleGray(gray, width, height, ix, iy, cellSizePx)
      const rawDarkness = 1 - brightness
      const darkness    = applyDotSettings(rawDarkness, halftoneSettings)
      if (darkness === null || darkness < 0.01) continue

      const pdfX = imgOffX + ix * pxToPtX
      const pdfY = imgOffY + iy * pxToPtY

      // Offsets from the cell center, in cells along the grid axes → PDF points.
      const at = (u: number, v: number): [number, number] => [
        (u * cos - v * sin) * cellSizePx * pxToPtX,
        (u * sin + v * cos) * cellSizePx * pxToPtY,
      ]

      if (pattern === 'dot' || pattern === 'hex') {
        const rPt = cellSizePx * shapeSize(pattern, darkness) * pxToPtX
        if (rPt < 0.05) continue
        pdf.circle(pdfX, pdfY, rPt, 'F')

      } else if (pattern === 'euclidean') {
        const poly = euclideanPolygon(darkness)
        const pts: [number, number][] = []
        for (let i = 0; i < poly.length; i += 2) pts.push(at(poly[i], poly[i + 1]))
        fillPolygon(pdf, pdfX, pdfY, pts)

      } else if (pattern === 'ellipse') {
        const rx = shapeSize('ellipse', darkness)
        if (rx * cellSizePx * pxToPtX < 0.05) continue
        const ry = rx * ELLIPSE_RATIO
        const pts: [number, number][] = []
        for (let i = 0; i < 32; i++) {
          const a = (i / 32) * 2 * Math.PI
          pts.push(at(rx * Math.cos(a), ry * Math.sin(a)))
        }
        fillPolygon(pdf, pdfX, pdfY, pts)

      } else if (pattern === 'diamond') {
        const h = shapeSize('diamond', darkness)
        if (h * cellSizePx * pxToPtX < 0.05) continue
        fillPolygon(pdf, pdfX, pdfY, [at(h, 0), at(0, h), at(-h, 0), at(0, -h)])

      } else if (pattern === 'line') {
        const thickness = cellSizePx * shapeSize('line', darkness)
        if (thickness < 0.1) continue
        // ±0.75 cell like drawLine(): neighbouring segments overlap into a line.
        const [lx, ly] = at(0.75, 0)
        pdf.setLineWidth(thickness * pxToPtX)
        pdf.line(pdfX - lx, pdfY - ly, pdfX + lx, pdfY + ly)
      }
    }
  }

  if (pattern === 'radial-lines') {
    // Radial arc segments — each arc drawn as a cubic bezier approximation.
    // Uses the same geometry as renderRadialLines() in patterns.ts.
    const cx = width  * (halftoneSettings.radialOriginX ?? 0.5)
    const cy = height * (halftoneSettings.radialOriginY ?? 0.5)
    const cxPdf = imgOffX + cx * pxToPtX
    const cyPdf = imgOffY + cy * pxToPtY

    const maxRadius = Math.max(
      Math.sqrt(cx * cx + cy * cy),
      Math.sqrt((width - cx) ** 2 + cy * cy),
      Math.sqrt(cx * cx + (height - cy) ** 2),
      Math.sqrt((width - cx) ** 2 + (height - cy) ** 2),
    ) + cellSizePx

    pdf.setDrawColor(0, 0, 0)
    pdf.setLineCap('round')

    for (let ring = 1; ring * cellSizePx <= maxRadius; ring++) {
      const radius = ring * cellSizePx
      const circumference = 2 * Math.PI * radius
      const numSegments = Math.max(6, Math.round(circumference / cellSizePx))
      const angleStep = (2 * Math.PI) / numSegments
      // Bezier control point coefficient for this arc span
      const k = (4 / 3) * Math.tan(angleStep / 4)

      // Ellipse radii in PDF points (handles non-square px→pt scaling)
      const rPtX = radius * pxToPtX
      const rPtY = radius * pxToPtY

      for (let seg = 0; seg < numSegments; seg++) {
        const α = seg * angleStep
        const β = α + angleStep
        const midAngle = α + angleStep / 2

        // Sample brightness at arc midpoint
        const px = cx + radius * Math.cos(midAngle)
        const py = cy + radius * Math.sin(midAngle)
        if (px < -cellSizePx || px > width + cellSizePx) continue
        if (py < -cellSizePx || py > height + cellSizePx) continue

        const brightness  = sampleGray(gray, width, height, px, py, cellSizePx)
        const rawDarkness = 1 - brightness
        const darkness    = applyDotSettings(rawDarkness, halftoneSettings)
        if (darkness === null || darkness < 0.01) continue

        const strokeWidthPt = cellSizePx * darkness * pxToPtX
        if (strokeWidthPt < 0.05) continue

        // Bezier control points for an elliptical arc α→β
        // P0/P3 are arc endpoints; P1/P2 are control points using
        // the tangent vectors scaled by k.
        const p0x = cxPdf + rPtX * Math.cos(α)
        const p0y = cyPdf + rPtY * Math.sin(α)
        const p3x = cxPdf + rPtX * Math.cos(β)
        const p3y = cyPdf + rPtY * Math.sin(β)
        const p1x = p0x - k * rPtX * Math.sin(α)
        const p1y = p0y + k * rPtY * Math.cos(α)
        const p2x = p3x + k * rPtX * Math.sin(β)
        const p2y = p3y - k * rPtY * Math.cos(β)

        pdf.setLineWidth(strokeWidthPt)
        pdf.moveTo(p0x, p0y)
        pdf.curveTo(p1x, p1y, p2x, p2y, p3x, p3y)
        pdf.stroke()
      }
    }

    // Restore default line cap for any subsequent drawing
    pdf.setLineCap('butt')
  }
}

export async function exportPDF(options: ExportOptions): Promise<void> {
  const { default: jsPDF } = await import('jspdf')
  const { halftoneSettings, cmykSettings, outputSettings } = options
  const { widthInches, heightInches } = outputSettings

  const m = resolveMargins(outputSettings)
  const showCropMarks    = outputSettings.cropMarks !== false
  const showMargin       = outputSettings.showMargin !== false
  const showAlignMarks   = !!outputSettings.alignmentMarks
  const cropMarkPts = showCropMarks ? 0.5 * 72 : 0
  const mTpt = showMargin ? m.top * 72 : 0
  const mRpt = showMargin ? m.right * 72 : 0
  const mBpt = showMargin ? m.bottom * 72 : 0
  const mLpt = showMargin ? m.left * 72 : 0
  const imageWPts   = widthInches  * 72
  const imageHPts   = heightInches * 72

  const pageW = imageWPts + mLpt + mRpt + 2 * cropMarkPts
  const pageH = imageHPts + mTpt + mBpt + 2 * cropMarkPts

  const imgOffX = mLpt + cropMarkPts
  const imgOffY = mTpt + cropMarkPts

  const pieceX0 = cropMarkPts
  const pieceY0 = cropMarkPts
  const pieceX1 = cropMarkPts + mLpt + imageWPts + mRpt
  const pieceY1 = cropMarkPts + mTpt + imageHPts + mBpt

  const pdf = new jsPDF({
    // From the page, not the image: jsPDF swaps the page's sides when they
    // disagree, which unequal margins can cause.
    orientation: pageW > pageH ? 'landscape' : 'portrait',
    unit: 'pt',
    format: [pageW, pageH],
  })

  if (halftoneSettings.colorMode === 'spot') {
    const spotCanvases = await renderSpotChannelCanvases(options)
    const spotEntries = [...spotCanvases.entries()]
    // Stagger each plate's label across the image width so that when the
    // printed plates are physically stacked for registration, the labels sit
    // side-by-side rather than overlapping into an unreadable blob.
    const layerCount = spotEntries.length
    const labelStep = imageWPts / Math.max(1, layerCount)
    let first = true
    let colorN = 0

    for (let layerIdx = 0; layerIdx < spotEntries.length; layerIdx++) {
      const [id, { canvas, bleedPx }] = spotEntries[layerIdx]
      if (!first) pdf.addPage([pageW, pageH])
      first = false

      const imgData = canvas.toDataURL('image/png')
      // Background bleed: plate is larger than the image; offset placement so
      // bleed ink extends into the margin area on all sides.
      const bleedPts = bleedPx ? (bleedPx / outputSettings.dpi * 72) : 0
      const drawPlate = () => pdf.addImage(imgData, 'PNG',
        imgOffX - bleedPts, imgOffY - bleedPts,
        imageWPts + 2 * bleedPts, imageHPts + 2 * bleedPts)
      if (bleedPts > 0 && cropMarkPts > 0) {
        // Clip the bleed to the trim area so it fills each margin to the trim
        // line but never covers the crop marks.
        const p = pdf
        p.saveGraphicsState()
        p.rect(cropMarkPts, cropMarkPts, pageW - 2 * cropMarkPts, pageH - 2 * cropMarkPts, null)
        p.clip(); p.discardPath()
        drawPlate()
        p.restoreGraphicsState()
      } else {
        drawPlate()
      }

      pdf.setTextColor(0)
      // Special plates keep their own labels; color plates get layer numbers
      // counted independently so underbase/key/stroke don't shift them.
      // A lone plate gets no label — there's nothing to sort it against.
      const plateLabel = spotEntries.length === 1 ? ''
        : id === '__underbase__' ? 'Underbase'
        : id === '__key__' ? 'Key'
        : id === '__maskstroke__' ? 'Mask Stroke'
        : layerWord(++colorN)
      const labelX = imgOffX + labelStep * layerIdx
      if (plateLabel && cropMarkPts > 0) {
        // Fill ~55% of the crop-mark waste strip and centre it vertically.
        pdf.setFontSize(Math.round(cropMarkPts * 0.55))
        let tx = labelX
        // Keep clear of the top-centre alignment mark (same waste strip).
        if (showAlignMarks && cropMarkPts >= 6) {
          const radius = Math.min(8, cropMarkPts * 0.36)
          const armLen = radius * 1.4
          const w = pdf.getTextWidth(plateLabel)
          tx = clearCenterMark(labelX, w, imgOffX + imageWPts / 2, armLen + 4)
        }
        pdf.text(plateLabel, tx, cropMarkPts / 2, { baseline: 'middle' })
      } else if (plateLabel) {
        pdf.setFontSize(8)
        pdf.text(plateLabel, labelX, Math.max(8, mTpt / 2), { baseline: 'middle' })
      }
      if (showCropMarks) drawCropMarks(pdf, pieceX0, pieceY0, pieceX1, pieceY1, cropMarkPts)
      if (showAlignMarks) drawAlignmentMarks(pdf, imgOffX, imgOffY, imageWPts, imageHPts, { top: mTpt, right: mRpt, bottom: mBpt, left: mLpt }, cropMarkPts)
    }
  } else if (halftoneSettings.colorMode === 'cmyk') {
    const channelCanvases = await renderChannelCanvases(options)
    const channelNames: Record<string, string> = { c: 'Cyan', m: 'Magenta', y: 'Yellow', k: 'Black' }
    let first = true

    for (const [ch, canvas] of channelCanvases) {
      if (!first) pdf.addPage([pageW, pageH])
      first = false

      const imgData = canvas.toDataURL('image/png')
      pdf.addImage(imgData, 'PNG', imgOffX, imgOffY, imageWPts, imageHPts)

      pdf.setFontSize(8)
      pdf.setTextColor(0)
      const chSettings = cmykSettings[ch as keyof typeof cmykSettings]
      pdf.text(
        `${channelNames[ch]} — ${Math.round(plateAngle(halftoneSettings.pattern, chSettings.angle))}° @ ${chSettings.lpi} LPI`,
        imgOffX,
        pieceY0 - 6,
      )

      if (showCropMarks) drawCropMarks(pdf, pieceX0, pieceY0, pieceX1, pieceY1, cropMarkPts)
      if (showAlignMarks) drawAlignmentMarks(pdf, imgOffX, imgOffY, imageWPts, imageHPts, { top: mTpt, right: mRpt, bottom: mBpt, left: mLpt }, cropMarkPts)
    }
  } else {
    // Use vector paths only when no mask is active — the mask overlay is a
    // raster operation and cannot be applied to PDF vector primitives.
    const hasMask = !!(options.maskSettings?.enabled && options.mask)
    const useVector = !hasMask
      && outputSettings.vectorPDF !== false
      && VECTOR_PATTERNS.has(halftoneSettings.pattern)

    if (useVector) {
      const targetWidth  = Math.round(widthInches  * outputSettings.dpi)
      const targetHeight = Math.round(heightInches * outputSettings.dpi)
      const transformed  = applyTransforms(options.source, options.transformSettings)
      const scaled       = scaleImageData(transformed, targetWidth, targetHeight)

      // White background for the image area
      pdf.setFillColor(255, 255, 255)
      pdf.rect(imgOffX, imgOffY, imageWPts, imageHPts, 'F')

      renderVectorLayer(scaled, pdf, bwSettings(halftoneSettings), outputSettings, imgOffX, imgOffY, imageWPts, imageHPts)
    } else {
      const canvas = await renderFullRes(options)
      const imgData = canvas.toDataURL('image/png')
      pdf.addImage(imgData, 'PNG', imgOffX, imgOffY, imageWPts, imageHPts)
    }
    if (showCropMarks) drawCropMarks(pdf, pieceX0, pieceY0, pieceX1, pieceY1, cropMarkPts)
  }

  const stem = toStem(options.projectName, exportSuffix(options.halftoneSettings))
  const filename = `${stem}.pdf`
  const pdfBlob = pdf.output('blob')
  await platform.exportWithDialog(pdfBlob, filename, [{ name: 'PDF', extensions: ['pdf'] }])
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Draw screenprint registration marks (circle + crosshair) at the midpoint
 * of each side of the image, centred in the available border space.
 * Used on every plate so layers can be aligned on press.
 */
function drawAlignmentMarks(
  pdf: InstanceType<typeof import('jspdf').jsPDF>,
  imgOffX: number,
  imgOffY: number,
  imageWPts: number,
  imageHPts: number,
  marginPts: { top: number; right: number; bottom: number; left: number },
  cropMarkPts: number,
) {
  // Marks live in the crop-mark waste strip (outside the cut line) so they
  // are removed when the piece is trimmed — never inside the margin.
  if (cropMarkPts < 6) return  // no waste strip to place marks in

  // Centre of each waste strip, at the midpoint of the image edge. The waste
  // strip sits beyond each side's margin, so the bottom/right positions use
  // that side's margin.
  const half = cropMarkPts / 2
  const radius = Math.min(8, cropMarkPts * 0.36)
  const armLen = radius * 1.4

  const cx = imgOffX + imageWPts / 2
  const cy = imgOffY + imageHPts / 2

  const positions = [
    { x: cx,                                              y: half },                                              // top
    { x: cx,                                              y: imgOffY + imageHPts + marginPts.bottom + half },     // bottom
    { x: half,                                            y: cy },                                                // left
    { x: imgOffX + imageWPts + marginPts.right + half,    y: cy },                                                // right
  ]

  pdf.setDrawColor(0, 0, 0)
  // 1.5pt — see composeChannelPage for why (burns reliably on screen emulsion).
  pdf.setLineWidth(1.5)

  for (const { x, y } of positions) {
    pdf.circle(x, y, radius, 'S')
    pdf.line(x - armLen, y, x + armLen, y)
    pdf.line(x, y - armLen, x, y + armLen)
  }
}

function drawCropMarks(
  pdf: InstanceType<typeof import('jspdf').jsPDF>,
  pieceX0: number,
  pieceY0: number,
  pieceX1: number,
  pieceY1: number,
  wasteSize: number,
) {
  pdf.setDrawColor(0)
  // 1.5pt — see composeChannelPage for why (burns reliably on screen emulsion).
  pdf.setLineWidth(1.5)

  const gap     = Math.max(3, wasteSize * 0.12)
  const markLen = Math.min(wasteSize - gap - 2, wasteSize * 0.75)

  const corners: [number, number, number, number][] = [
    [pieceX0, pieceY0, -1, -1],
    [pieceX1, pieceY0, +1, -1],
    [pieceX0, pieceY1, -1, +1],
    [pieceX1, pieceY1, +1, +1],
  ]

  for (const [x, y, dx, dy] of corners) {
    pdf.line(x + dx * gap, y, x + dx * (gap + markLen), y)
    pdf.line(x, y + dy * gap, x, y + dy * (gap + markLen))
  }
}

