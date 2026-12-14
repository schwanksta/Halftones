import { useEffect, useRef, useCallback, useMemo, useState } from 'react'
import {
  HalftoneSettings, CMYKSettings, SourceImage,
  ImageTransformSettings, OutputSettings, SpotSettings,
  MaskSettings, MaskImage, resolveMargins,
} from '../types'
import { renderHalftone } from '../engine/halftone'
import { renderStipple } from '../engine/stipple'
import { renderFlat, computeSpotLabels, buildSpotChannels, buildUnderbaseChannel, boostSaturation, resolveMergeTarget, buildOwnershipMask } from '../engine/spot-separation'
import type { SpotLabelData } from '../engine/spot-separation'
import { computeEdgeMask, computeAlphaBoundaryMask, applyEdgeMaskToCanvas } from '../engine/edge'
import { buildKeyPlateCanvas } from '../engine/key-plate'
import { EditMasks, EditMaskKeys, applyLabelEdits, activeEditMasks, KEY_EDIT_ID, keyEraseKnockoutCanvas } from '../engine/layer-edits'
import { traceBinaryMask, polygonsToPath2D } from '../engine/vectorize'
import { maybeApplyMosaic } from '../engine/mosaic'
import { blendInk, inkOpacity } from '../engine/ink-blend'
import { maybeDitherEdges, previewScatterOverlays, ditherPreviewBase } from '../engine/edge-dither'
import { separateChannels, compositeChannels } from '../engine/cmyk'
import { applyTransforms } from '../engine/transform'
import { dilateMask } from '../engine/dilate'
import { buildMaskOverlay, buildMaskStroke, extractOverlayRegion } from '../engine/mask'
import type { ChannelView } from '../types'
import type { Viewport } from './useCanvasTransform'

const STIPPLE_MAX_PX = 1200

interface PreviewOptions {
  source: SourceImage | null
  transformSettings: ImageTransformSettings
  halftoneSettings: HalftoneSettings
  cmykSettings: CMYKSettings
  spotSettings: SpotSettings
  channelView: ChannelView
  outputSettings: OutputSettings
  viewport: Viewport
  mask: MaskImage | null
  maskSettings?: MaskSettings
  /** Layer edit mode — per-color paint/erase masks applied to the label field before separation. */
  editMasks?: EditMasks
  /** Per-color transformKeyOf() stamps — a color's edits are skipped if its stamp no longer matches. */
  editMasksKeys?: EditMaskKeys
  /** When set, the render isolates this color's plate (black-on-white) and hides everything else. */
  editingColorId?: string | null
  /** Bumped on every paint stroke to force memo/effect re-evaluation (masks are mutated in place). */
  editsVersion?: number
}

function invertImageData(img: ImageData) {
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2]
  }
}

const GUTTER_COLOR = '#8a8a8a'

/**
 * Convert a black-on-white rendered channel into a colored RGBA layer.
 * 0 (ink) → fully opaque spot color.  255 (paper) → transparent.
 */
function colorizeSpot(rendered: ImageData, hex: string): ImageData {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  const { data, width, height } = rendered
  const out = new Uint8ClampedArray(data.length)
  for (let i = 0; i < width * height; i++) {
    const v = data[i * 4]
    out[i * 4]     = r
    out[i * 4 + 1] = g
    out[i * 4 + 2] = b
    out[i * 4 + 3] = 255 - v   // 0=ink→255 alpha, 255=paper→0 alpha
  }
  return new ImageData(out, width, height)
}

function extractRegionFromCanvas(
  srcCanvas: HTMLCanvasElement,
  srcX: number, srcY: number, srcW: number, srcH: number,
  targetW: number, targetH: number,
  bgColor = '#ffffff',
): ImageData {
  const dst = document.createElement('canvas')
  dst.width = targetW; dst.height = targetH
  const dstCtx = dst.getContext('2d')!

  dstCtx.fillStyle = bgColor
  dstCtx.fillRect(0, 0, targetW, targetH)

  const clampedSrcX  = Math.max(0, srcX)
  const clampedSrcY  = Math.max(0, srcY)
  const clampedSrcX2 = Math.min(srcCanvas.width,  srcX + srcW)
  const clampedSrcY2 = Math.min(srcCanvas.height, srcY + srcH)
  if (clampedSrcX2 <= clampedSrcX || clampedSrcY2 <= clampedSrcY) {
    return dstCtx.getImageData(0, 0, targetW, targetH)
  }

  const scaleX = targetW / srcW, scaleY = targetH / srcH
  dstCtx.drawImage(
    srcCanvas,
    clampedSrcX, clampedSrcY, clampedSrcX2 - clampedSrcX, clampedSrcY2 - clampedSrcY,
    (clampedSrcX - srcX) * scaleX, (clampedSrcY - srcY) * scaleY,
    (clampedSrcX2 - clampedSrcX) * scaleX, (clampedSrcY2 - clampedSrcY) * scaleY,
  )
  return dstCtx.getImageData(0, 0, targetW, targetH)
}

export function useHalftonePreview(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  options: PreviewOptions
) {
  const {
    source, transformSettings, halftoneSettings,
    cmykSettings, spotSettings, channelView, outputSettings, viewport,
    mask, maskSettings,
    editMasks, editMasksKeys, editingColorId, editsVersion,
  } = options
  const rafRef = useRef(0)

  const transformed = useMemo(() => {
    if (!source) return null
    return applyTransforms(source.imageData, transformSettings)
  }, [source, transformSettings])

  const transformedCanvas = useMemo(() => {
    if (!transformed) return null
    const c = document.createElement('canvas')
    c.width = transformed.width; c.height = transformed.height
    c.getContext('2d')!.putImageData(transformed, 0, 0)
    return c
  }, [transformed])

  // ── Stipple ────────────────────────────────────────────────────────────────

  const stippleCanvas = useMemo(() => {
    if (!transformed || !transformedCanvas || halftoneSettings.pattern !== 'stipple') return null
    const maxDim = Math.max(transformed.width, transformed.height)
    const scale  = Math.min(1, STIPPLE_MAX_PX / maxDim)
    const sw = Math.max(1, Math.round(transformed.width  * scale))
    const sh = Math.max(1, Math.round(transformed.height * scale))

    const srcCanvas = document.createElement('canvas')
    srcCanvas.width = sw; srcCanvas.height = sh
    srcCanvas.getContext('2d')!.drawImage(transformedCanvas, 0, 0, sw, sh)
    const scaledSource = srcCanvas.getContext('2d')!.getImageData(0, 0, sw, sh)
    const cellSize = (sw / outputSettings.widthInches) / halftoneSettings.lpi

    const rawFg = halftoneSettings.fgColor || '#000000'
    const rawBg = halftoneSettings.bgColor || '#ffffff'
    const fg = halftoneSettings.invert ? rawBg : rawFg
    const bg = halftoneSettings.invert ? rawFg : rawBg

    const c = document.createElement('canvas')
    c.width = sw; c.height = sh
    renderStipple(c.getContext('2d')!, scaledSource, cellSize, halftoneSettings, fg, bg)
    return c
  }, [transformed, transformedCanvas, halftoneSettings, outputSettings])

  // ── Spot separation ────────────────────────────────────────────────────────
  //
  // PERF: separateSpotChannels is O(pixels × numColors) and must NOT re-run
  // when only rendering properties change (threshold, angle, lpi, hex, etc.).
  // We derive a stable string key from just the parts that affect separation:
  // color IDs and LAB values.  Rendering properties are excluded from this key.

  const spotSeparationKey = useMemo(
    // Background colors use alpha separation — their LAB is irrelevant, so we
    // use ':bg' to avoid spurious re-separations when only the display hex changes.
    // Paper-white settings affect which pixels are labelled, so they're in the key.
    () => spotSettings.colors.map(c =>
      c.type === 'background' ? `${c.id}:bg` : `${c.id}:${c.lab.join(',')}`
    ).join('|') + `|paper:${spotSettings.paperWhite ?? false}:${spotSettings.paperWhiteThreshold ?? 92}`,
    [spotSettings.colors, spotSettings.paperWhite, spotSettings.paperWhiteThreshold],
  )

  // Expensive LAB classification — gated only by color IDs + LAB values.
  const spotLabels = useMemo(() => {
    if (!transformed || halftoneSettings.colorMode !== 'spot' || !spotSettings.colors.length) {
      return null
    }
    // Classify ALL colors (including disabled) so each pixel is claimed by its
    // true nearest color.  Disabled colors are simply not rendered later.
    return computeSpotLabels(transformed, spotSettings.colors,
      spotSettings.paperWhite ? { enabled: true, threshold: spotSettings.paperWhiteThreshold ?? 92 } : undefined)
    // spotSeparationKey intentionally stands in for spotSettings.colors —
    // only LAB values + IDs + paper settings gate re-classification.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transformed, halftoneSettings.colorMode, spotSeparationKey])

  // Layer edit mode: apply painted ownership overrides on top of the classified
  // partition. Cheap (a copy + linear scan per edited color), so it re-runs on
  // every stroke without touching the expensive LAB classification above.
  // Edits are stored in transformed-image space — if the crop/rotation changed
  // since they were painted they'd land in the wrong place, so they're skipped
  // (not cleared) until the geometry matches again.
  const editedLabels = useMemo(() => {
    if (!spotLabels) return null
    if (!editMasks || editMasks.size === 0) return spotLabels
    const live = activeEditMasks(editMasks, editMasksKeys ?? {}, transformSettings)
    if (live.size === 0) return spotLabels
    return applyLabelEdits(spotLabels, live, spotSettings.colors, {
      mode: spotSettings.separationMode, manualOrder: spotSettings.manualOrder,
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spotLabels, editMasks, editMasksKeys, editsVersion, transformSettings, spotSettings.colors,
      spotSettings.separationMode, spotSettings.manualOrder])

  // Mosaic: quantize the (edited) partition to a tile grid. Downstream of
  // edits so painted ownership snaps to tiles; upstream of every consumer
  // (channels, underbase, key knockouts) so they all see the same tiles.
  // Dithered edges (off under mosaic) scatter ink↔ink boundaries at the same
  // stage, applying Despeckle first so it can't erase the scatter.
  const tiledPartition = useMemo(() => {
    if (!editedLabels || !transformed) return editedLabels
    return maybeApplyMosaic(editedLabels, spotSettings, outputSettings.widthInches)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editedLabels, transformed, spotSettings.mosaic, spotSettings.mosaicTileInches, spotSettings.mosaicGroutPct,
      outputSettings.widthInches])
  const partition = useMemo(() => {
    if (!tiledPartition) return tiledPartition
    return maybeDitherEdges(tiledPartition, spotSettings, outputSettings.widthInches)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tiledPartition, spotSettings.mosaic, spotSettings.ditherEdges, spotSettings.ditherWidthInches,
      spotSettings.ditherGrainInches, spotSettings.ditherDirection, spotSettings.ditherDensity, spotSettings.ditherRound, spotSettings.smoothing, outputSettings.widthInches])

  // Build per-color channels from the partition, applying joint smoothing.
  // Cheap relative to classification, so retuning smoothing doesn't re-run LAB.
  // Signature of only the render-mode field (mirrors spotSeparationKey above) —
  // spotSettings.colors is deliberately excluded from the memo deps for perf
  // (see spotSeparationKey comment), so renderMode toggles need their own key.
  const spotRenderModeSig = spotSettings.colors.map(c => `${c.id}:${c.renderMode}`).join('|')

  const buildChannelsFor = (ld: SpotLabelData) => {
    const reachPx = (spotSettings.buildupReachInches ?? 0) > 0 && transformed
      ? Math.max(1, Math.round(spotSettings.buildupReachInches! * (transformed.width / Math.max(0.01, outputSettings.widthInches))))
      : 0
    const halftoneIds = new Set(
      spotSettings.colors.filter(c => c.renderMode === 'halftone' && c.type !== 'background').map(c => c.id),
    )
    return buildSpotChannels(ld, (spotSettings.smoothing ?? 0) / 100, spotSettings.separationMode ?? 'knockout', reachPx, halftoneIds, spotSettings.manualOrder ?? false)
  }

  const spotChannels = useMemo(() => {
    if (!partition) return null
    return buildChannelsFor(partition)
    // spotRenderModeSig stands in for spotSettings.colors' renderMode field —
    // full spotSettings.colors is not a dep (see spotSeparationKey comment).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partition, spotSettings.smoothing, spotSettings.separationMode, spotSettings.buildupReachInches,
      transformed, outputSettings.widthInches, spotRenderModeSig, spotSettings.manualOrder])

  // Dithered edges + flat plates: the same channels built from the partition
  // BEFORE dithering. Flat plates render from these (vector outlines are
  // traced from them), and the render loop re-dithers the visible region at
  // screen resolution and draws the grains on top (previewScatterOverlays) —
  // at source resolution a print-sized grain is often under one pixel.
  const anyFlat = spotSettings.colors.some((c) => c.enabled && c.renderMode === 'flat')
  const baseSpotChannels = useMemo(() => {
    if (!tiledPartition || !partition || tiledPartition === partition || !anyFlat) return null
    return buildChannelsFor(tiledPartition)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tiledPartition, partition, anyFlat, spotSettings.smoothing, spotSettings.separationMode,
      spotSettings.buildupReachInches, transformed, outputSettings.widthInches, spotRenderModeSig, spotSettings.manualOrder])

  // The undithered partition (despeckled) that the render loop re-dithers.
  const ditherBase = useMemo(() => {
    if (!baseSpotChannels || !tiledPartition) return null
    return ditherPreviewBase(tiledPartition, spotSettings)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseSpotChannels, tiledPartition, spotSettings.smoothing])

  const baseSpotChannelCanvases = useMemo(() => {
    if (!baseSpotChannels) return null
    const result = new Map<string, HTMLCanvasElement>()
    for (const [id, data] of baseSpotChannels) {
      const c = document.createElement('canvas')
      c.width = data.width; c.height = data.height
      c.getContext('2d')!.putImageData(data, 0, 0)
      result.set(id, c)
    }
    return result
  }, [baseSpotChannels])

  // Last frame's screen-resolution dither overlays, reused while nothing that
  // feeds them has changed (re-render for an unrelated reason, e.g. a color hex).
  const scatterCacheRef = useRef<{ key: string; base: unknown; canvases: Map<string, HTMLCanvasElement> } | null>(null)

  // Underbase plate (source resolution) — union of inked area, choked. Extracted
  // per frame and composited under the colors.
  const underbaseCanvas = useMemo(() => {
    if (!partition || !transformed || !spotSettings.underbase?.enabled) return null
    const pxPerInch = transformed.width / Math.max(0.01, outputSettings.widthInches)
    const chokePx = Math.round((spotSettings.underbase.chokeInches ?? 0) * pxPerInch)
    const data = buildUnderbaseChannel(partition, chokePx)
    const c = document.createElement('canvas')
    c.width = data.width; c.height = data.height
    c.getContext('2d')!.putImageData(data, 0, 0)
    return c
  }, [partition, transformed, spotSettings.underbase?.enabled, spotSettings.underbase?.chokeInches, outputSettings.widthInches])

  // ── Key-plate knockout masks ───────────────────────────────────────────────
  //
  // Per-color toggles let specific colors opt out of the key plate's dots
  // and/or edge stroke over the region they own. Built at source resolution
  // (mirrors underbaseCanvas), extracted to the viewport per frame.

  const keyDotsKnockoutCanvas = useMemo(() => {
    if (halftoneSettings.colorMode !== 'spot' || !spotSettings.key?.enabled || !partition || !transformed) return null
    const excluded = spotSettings.colors.filter(c => c.enabled && c.keyDots === false)
    const ids = excluded.map(c => c.id)
    const smoothing = (spotSettings.smoothing ?? 0) / 100
    const maxTrap = excluded.reduce((m, c) => Math.max(m, c.trap ?? spotSettings.trap ?? 0), 0)
    // Pad (in output px) covers the AA rim + vectorize deviation (~3px) plus trap;
    // converted to source-resolution px since partition is at source resolution.
    const padOut = excluded.length ? 3 + maxTrap : 0
    const scale = (transformed.width / outputSettings.widthInches) / outputSettings.dpi
    const padSrc = padOut > 0 ? Math.max(1, Math.round(padOut * scale)) : 0
    const mask = buildOwnershipMask(partition, ids, { smoothing, padPx: padSrc })
    if (!mask) return null
    const c = document.createElement('canvas')
    c.width = mask.width; c.height = mask.height
    c.getContext('2d')!.putImageData(mask, 0, 0)
    return c
  }, [partition, transformed, spotSettings.colors, spotSettings.key, spotSettings.smoothing, spotSettings.trap,
      halftoneSettings.colorMode, outputSettings.widthInches, outputSettings.dpi])

  const keyStrokeKnockoutCanvas = useMemo(() => {
    if (halftoneSettings.colorMode !== 'spot' || !spotSettings.key?.enabled || !partition || !transformed) return null
    const excluded = spotSettings.colors.filter(c => c.enabled && c.keyStroke === false)
    const ids = excluded.map(c => c.id)
    const smoothing = (spotSettings.smoothing ?? 0) / 100
    const maxTrap = excluded.reduce((m, c) => Math.max(m, c.trap ?? spotSettings.trap ?? 0), 0)
    // Pad (in output px) covers the AA rim + vectorize deviation (~3px) plus trap,
    // plus the dilated stroke width; converted to source-resolution px.
    const padOut = excluded.length ? 3 + maxTrap + (spotSettings.key?.strokeWidth ?? 2) + 1 : 0
    const scale = (transformed.width / outputSettings.widthInches) / outputSettings.dpi
    const padSrc = padOut > 0 ? Math.max(1, Math.round(padOut * scale)) : 0
    const mask = buildOwnershipMask(partition, ids, { smoothing, padPx: padSrc })
    if (!mask) return null
    const c = document.createElement('canvas')
    c.width = mask.width; c.height = mask.height
    c.getContext('2d')!.putImageData(mask, 0, 0)
    return c
  }, [partition, transformed, spotSettings.colors, spotSettings.key, spotSettings.smoothing, spotSettings.trap,
      halftoneSettings.colorMode, outputSettings.widthInches, outputSettings.dpi])

  // Key plate erase brush: the key has no ownership, so the label-edit model
  // above doesn't apply to it — instead its edit mask (stored under the
  // reserved KEY_EDIT_ID key in the same EditMasks map) is converted to a
  // black-on-white knockout and applied LAST inside buildKeyPlateCanvas
  // (after dots/stroke/outline), wiping everything uniformly. Same staleness
  // gate as editedLabels: skip (not clear) when the crop/rotation changed
  // since the mask was painted.
  const keyEraseCanvas = useMemo(() => {
    if (halftoneSettings.colorMode !== 'spot' || !spotSettings.key?.enabled) return null
    if (!editMasks || editMasks.size === 0) return null
    return keyEraseKnockoutCanvas(activeEditMasks(editMasks, editMasksKeys ?? {}, transformSettings))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [halftoneSettings.colorMode, spotSettings.key, editMasks, editsVersion, editMasksKeys, transformSettings])

  // ── Spot channel canvases ──────────────────────────────────────────────────
  //
  // Convert per-color ImageData separations into HTMLCanvasElements so the
  // render loop can call extractRegionFromCanvas on them.  Rendering (halftone
  // or flat) happens inside the hot render loop at viewport DPI, which makes
  // dots correctly rescale with zoom instead of being drawImage-scaled from a
  // fixed source-resolution pre-render.

  const spotChannelCanvases = useMemo(() => {
    if (!spotChannels) return null
    const result = new Map<string, HTMLCanvasElement>()
    for (const [id, data] of spotChannels) {
      const c = document.createElement('canvas')
      c.width = data.width; c.height = data.height
      c.getContext('2d')!.putImageData(data, 0, 0)
      result.set(id, c)
    }
    return result
  }, [spotChannels])

  // ── Flat-plate vector paths ────────────────────────────────────────────────
  //
  // When "smooth flat edges" is on, each flat color's source-resolution mask is
  // traced into smooth polygons ONCE here (memoized at the same cadence as the
  // separation), then filled per frame under the viewport transform — so the
  // expensive trace never runs in the hot render loop.  Paths are in
  // transformed-source pixel coords.
  // Signature of only the per-color fields the trace actually depends on.
  // Deliberately excludes hex/name/angle/lpi/trap so changing a color's display
  // ink — which fires rapidly while dragging the picker — does NOT re-trace
  // every flat plate (marching squares + Douglas-Peucker is expensive).
  const flatVectorSig = spotSettings.colors
    .map((c) => `${c.id}:${c.enabled ? 1 : 0}:${c.renderMode}:${c.threshold}:${c.smooth ?? ''}`)
    .join('|')

  const flatVectorPaths = useMemo(() => {
    if (halftoneSettings.colorMode !== 'spot' || !spotChannels) return null
    const strength = spotSettings.smoothFlatStrength ?? 50
    const map = new Map<string, Path2D>()
    for (const color of spotSettings.colors) {
      if (!color.enabled) continue
      if (color.renderMode !== 'flat') continue
      // per-color smooth override; undefined follows the global toggle.
      // Mosaic tiles are already axis-aligned, so tracing would only round them.
      // Dithered edges trace the undithered plate; the grains go on separately.
      if (spotSettings.mosaic || !(color.smooth ?? spotSettings.smoothFlat ?? false)) continue
      const channel = baseSpotChannels?.get(color.id) ?? spotChannels.get(color.id)
      if (!channel) continue
      const polys = traceBinaryMask(channel, { threshold: color.threshold ?? 0.5, strength })
      map.set(color.id, polygonsToPath2D(polys))
    }
    return map.size ? map : null
  // spotSettings.colors is read inside but intentionally NOT a dep — flatVectorSig
  // captures the trace-relevant subset so display-only changes don't re-trace.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [halftoneSettings.colorMode, spotSettings.smoothFlat, spotSettings.smoothFlatStrength, spotSettings.mosaic,
      spotSettings.ditherEdges, spotSettings.separationMode, flatVectorSig, spotChannels, baseSpotChannels])


  // ── Alpha boundary outline canvas ─────────────────────────────────────────
  //
  // Computed at full source resolution (so alpha channel is intact), then
  // extracted to viewport coordinates at render time — same pattern as
  // spotChannelCanvases.  Memoized so the dilation only re-runs when the
  // source image or outline settings change, not on every frame.

  const alphaOutlineCanvas = useMemo(() => {
    if (!transformed || halftoneSettings.colorMode !== 'spot') return null
    if (!spotSettings.key?.outlineEnabled) return null
    // Use outlineWidth directly as source-image pixels — no output-settings
    // conversion needed, and crucially no dependency on widthInches (which can
    // briefly be 0 while the user is typing, causing Infinity dilation).
    const outlineWidthSourcePx = spotSettings.key.outlineWidth ?? 3
    const alphaMask = computeAlphaBoundaryMask(transformed, outlineWidthSourcePx)
    const c = document.createElement('canvas')
    c.width = transformed.width; c.height = transformed.height
    c.getContext('2d')!.putImageData(alphaMask, 0, 0)
    return c
  }, [transformed, halftoneSettings.colorMode, spotSettings.key])

  // ── Key edge-stroke canvas ─────────────────────────────────────────────────
  //
  // Sobel edges are detected at SOURCE resolution (memoized), then extracted to
  // the viewport here and scaled to output res on export.  Detecting at a fixed
  // resolution keeps the edge set stable across zoom and makes preview match
  // export — running Sobel at the viewport/output resolution changed which edges
  // passed the (magnitude-normalized) threshold.
  const keyEdgeCanvas = useMemo(() => {
    if (!transformed || halftoneSettings.colorMode !== 'spot') return null
    if (!spotSettings.key?.enabled || !spotSettings.key.strokeEnabled) return null
    const edge = computeEdgeMask(transformed, spotSettings.key.strokeThreshold ?? 0.3)
    const c = document.createElement('canvas')
    c.width = transformed.width; c.height = transformed.height
    c.getContext('2d')!.putImageData(edge, 0, 0)
    return c
  }, [transformed, halftoneSettings.colorMode, spotSettings.key])

  // ── Mask overlay canvas ────────────────────────────────────────────────────
  //
  // Built asynchronously at source resolution (same dimensions as transformed),
  // then a viewport region is extracted per frame in the render callback.
  // The overlay has opaque-white in cut areas and transparent in keep areas.
  // Drawn with drawImage over each rendered plate to white out cut regions.

  const [maskOverlayCanvas, setMaskOverlayCanvas] = useState<HTMLCanvasElement | null>(null)
  const [maskStrokeCanvas, setMaskStrokeCanvas] = useState<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const enabled = maskSettings?.enabled && !!mask
    if (!enabled || !transformed) {
      setMaskOverlayCanvas(null)
      return
    }
    let cancelled = false
    buildMaskOverlay(mask!, maskSettings!, transformed.width, transformed.height)
      .then((overlay) => { if (!cancelled) setMaskOverlayCanvas(overlay) })
      .catch((err) => { console.error('Mask overlay build failed:', err); if (!cancelled) setMaskOverlayCanvas(null) })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mask, maskSettings?.enabled, maskSettings?.invert, maskSettings?.source, transformed])

  useEffect(() => {
    const enabled = maskSettings?.enabled && maskSettings?.strokeEnabled && !!mask
    if (!enabled || !transformed) {
      setMaskStrokeCanvas(null)
      return
    }
    let cancelled = false
    const pxPerInch = transformed.width / Math.max(0.01, outputSettings.widthInches)
    const strokePx = (maskSettings!.strokeWidthInches ?? 0) * pxPerInch
    buildMaskStroke(mask!, maskSettings!, transformed.width, transformed.height, strokePx)
      .then((s) => { if (!cancelled) setMaskStrokeCanvas(s ? s.colored : null) })
      .catch((err) => { console.error('Mask stroke build failed:', err); if (!cancelled) setMaskStrokeCanvas(null) })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mask, maskSettings?.enabled, maskSettings?.strokeEnabled, maskSettings?.invert, maskSettings?.source,
      maskSettings?.strokeWidthInches, maskSettings?.strokeColor, outputSettings.widthInches, transformed])

  // ── Render ─────────────────────────────────────────────────────────────────

  const render = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !transformed || !transformedCanvas) {
      if (canvas) canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height)
      return
    }

    const canvasW = canvas.width
    const canvasH = canvas.height
    if (canvasW === 0 || canvasH === 0) return

    const srcX = viewport.panX
    const srcY = viewport.panY
    const srcW = canvasW / viewport.zoom
    const srcH = canvasH / viewport.zoom

    const sourcePixelsPerInch = transformed.width / outputSettings.widthInches
    const renderDpi = viewport.zoom * sourcePixelsPerInch

    // Per-side margins (source px) for the piece clip rect, and the largest
    // margin (inches) used as the reference for background bleed (% of margin).
    const margins = resolveMargins(outputSettings)
    const maxMarginIn = Math.max(margins.top, margins.right, margins.bottom, margins.left)

    const rawFg = halftoneSettings.fgColor || '#000000'
    const rawBg = halftoneSettings.bgColor || '#ffffff'
    const bgColor = halftoneSettings.invert ? rawFg : rawBg

    const radialCenter = {
      x: (transformed.width  * (halftoneSettings.radialOriginX ?? 0.5) - srcX) * viewport.zoom,
      y: (transformed.height * (halftoneSettings.radialOriginY ?? 0.5) - srcY) * viewport.zoom,
    }

    const regionData = extractRegionFromCanvas(
      transformedCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, bgColor,
    )

    const ctx = canvas.getContext('2d')!
    const offscreen = document.createElement('canvas')
    offscreen.width = canvasW; offscreen.height = canvasH
    const offCtx = offscreen.getContext('2d')!

    // Build the key plate's black-on-white content (dots + edge stroke +
    // outline + erase brush) for the current viewport frame. Shared by the
    // normal spot-mode render (composited as its own layer or merged into a
    // color) and the layer-edit isolation view (KEY_EDIT_ID renders this
    // alone) — extracted here so both branches acquire the exact same masks
    // instead of duplicating the per-frame cropping logic.
    const buildKeyCanvasForFrame = (): HTMLCanvasElement | null => {
      if (!spotSettings.key?.enabled) return null
      const key = spotSettings.key
      const keyRegion = extractRegionFromCanvas(
        transformedCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff',
      )

      // Edge stroke: edges are detected at source res (keyEdgeCanvas, memoized)
      // and cropped to the viewport here, so the edge set is stable across zoom
      // and matches export.
      let edgeMask: ImageData | null = null
      if (key.strokeEnabled && keyEdgeCanvas) {
        const edgeRegion = extractRegionFromCanvas(
          keyEdgeCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff',
        )
        // strokeWidth is in output-DPI pixels; scale to viewport pixels, min 1
        const outStrokePx = key.strokeWidth ?? 2
        const previewStrokePx = outStrokePx > 0
          ? Math.max(1, Math.round(outStrokePx * renderDpi / outputSettings.dpi))
          : 0
        if (previewStrokePx > 1) {
          const edgeTmp = document.createElement('canvas')
          edgeTmp.width = canvasW; edgeTmp.height = canvasH
          edgeTmp.getContext('2d')!.putImageData(edgeRegion, 0, 0)
          const dilated = dilateMask(edgeTmp, previewStrokePx)
          edgeMask = dilated.getContext('2d')!.getImageData(0, 0, canvasW, canvasH)
        } else {
          edgeMask = edgeRegion
        }
      }

      // Alpha boundary outline: computed at source resolution (memoized),
      // cropped to the viewport here.
      let outlineMask: ImageData | null = null
      if (key.outlineEnabled && alphaOutlineCanvas) {
        outlineMask = extractRegionFromCanvas(
          alphaOutlineCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff',
        )
      }

      // Per-color key knockouts: source-resolution masks (memoized) cropped
      // to the same viewport region as keyRegion above.
      const dotsKnockout = keyDotsKnockoutCanvas
        ? extractRegionFromCanvas(keyDotsKnockoutCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff')
        : null
      const strokeKnockout = keyStrokeKnockoutCanvas
        ? extractRegionFromCanvas(keyStrokeKnockoutCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff')
        : null
      // Key plate erase brush: applied LAST inside buildKeyPlateCanvas so it
      // wipes dots/stroke/outline uniformly.
      const eraseMask = keyEraseCanvas
        ? extractRegionFromCanvas(keyEraseCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff')
        : null

      return buildKeyPlateCanvas({
        width: canvasW,
        height: canvasH,
        dotsSource: keyRegion,
        key,
        baseSettings: halftoneSettings,
        renderDpi,
        outputDpi: outputSettings.dpi,
        radialCenter,
        edgeMask,
        outlineMask,
        dotsKnockout,
        strokeKnockout,
        eraseMask,
      })
    }

    if (halftoneSettings.colorMode === 'cmyk') {
      const channels = separateChannels(regionData)
      const channelKeys = ['c', 'm', 'y', 'k'] as const
      const rendered: Record<string, ImageData> = {}

      for (const ch of channelKeys) {
        if (!cmykSettings[ch].enabled) continue
        const chCanvas = document.createElement('canvas')
        chCanvas.width = canvasW; chCanvas.height = canvasH
        const chCtx = chCanvas.getContext('2d')!
        renderHalftone(chCtx, {
          source: channels[ch],
          settings: { ...halftoneSettings, angle: cmykSettings[ch].angle, lpi: cmykSettings[ch].lpi },
          renderDpi, radialCenter, outputDpi: outputSettings.dpi,
        })
        rendered[ch] = chCtx.getImageData(0, 0, canvasW, canvasH)
      }

      if (channelView === 'composite') {
        const composite = compositeChannels(rendered, canvasW, canvasH, cmykSettings)
        if (halftoneSettings.invert) invertImageData(composite)
        offCtx.putImageData(composite, 0, 0)
      } else {
        const chData = rendered[channelView as string]
        if (chData) offCtx.putImageData(chData, 0, 0)
      }

    } else if (halftoneSettings.colorMode === 'spot' && editingColorId) {
      // Layer edit mode: isolate the edited plate — render it alone,
      // black-on-white, matching how it normally renders so what's painted is
      // what exports. Substrate, underbase, other colors, and the key plate
      // are all hidden while editing so paint/erase feedback is unambiguous.
      offCtx.fillStyle = '#ffffff'
      offCtx.fillRect(0, 0, canvasW, canvasH)
      if (editingColorId === KEY_EDIT_ID) {
        // The key plate has no ownership — isolate it by building it exactly
        // as the main spot branch does (same dots/stroke/outline/knockouts/
        // erase inputs) via the shared closure above.
        const keyCanvas = buildKeyCanvasForFrame()
        if (keyCanvas) offCtx.drawImage(keyCanvas, 0, 0)
      } else {
        const buildup = spotSettings.separationMode === 'buildup'
        const chCanvas = spotChannelCanvases?.get(editingColorId)
        if (chCanvas) {
          const color = spotSettings.colors.find(c => c.id === editingColorId)
          const region = extractRegionFromCanvas(chCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff')
          const bw = document.createElement('canvas')
          bw.width = canvasW; bw.height = canvasH
          const bwCtx = bw.getContext('2d')!
          if (color && color.renderMode !== 'flat' && !buildup) {
            renderHalftone(bwCtx, {
              source: region,
              settings: { ...halftoneSettings, angle: color.angle, lpi: color.lpi, fgColor: '#000000', bgColor: '#ffffff' },
              renderDpi, radialCenter, outputDpi: outputSettings.dpi,
            })
          } else {
            renderFlat(bwCtx, region, color?.threshold ?? 0.5)
          }
          offCtx.drawImage(bw, 0, 0)
        }
      }

    } else if (halftoneSettings.colorMode === 'spot') {
      // Spot mode: fill substrate, render color channels, then key plate.
      const buildup = spotSettings.separationMode === 'buildup'
      offCtx.fillStyle = spotSettings.substrate || bgColor
      offCtx.fillRect(0, 0, canvasW, canvasH)

      // Underbase (bottom layer): union of inked area, choked, in its ink colour.
      if (underbaseCanvas) {
        const ubRegion = extractRegionFromCanvas(underbaseCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH, '#ffffff')
        const ubColored = colorizeSpot(ubRegion, spotSettings.underbase?.color || '#c0c0c0')
        const ubc = document.createElement('canvas')
        ubc.width = canvasW; ubc.height = canvasH
        ubc.getContext('2d')!.putImageData(ubColored, 0, 0)
        offCtx.drawImage(ubc, 0, 0)
      }

      // Key plate content (dots + edge stroke + outline + erase brush),
      // rendered black-on-white via the shared per-frame closure above. Built
      // before the color loop so it can optionally be merged directly into
      // the darkest color's plate instead of overprinted as its own layer.
      const keyBwCanvas = buildKeyCanvasForFrame()

      // When merging, the key's ink is folded directly into the darkest enabled
      // color's plate (same screen, that color's hue) instead of overprinted as
      // its own layer. Falls back to a standalone key layer if no spot color exists.
      const keyMergeTarget = spotSettings.key?.enabled
        ? resolveMergeTarget(spotSettings.colors, spotSettings.key)
        : null

      // Spot color channels — only when separation is available.
      if (spotSettings.colors.length > 0 && spotChannelCanvases) {
        const globalTrap = spotSettings.trap ?? 0
        // Build-up overprints, so paint light→dark (darkest opaque ink on top).
        const orderedColors = buildup && !(spotSettings.manualOrder ?? false)
          ? [...spotSettings.colors].sort((a, b) => b.lab[0] - a.lab[0])
          : spotSettings.colors

        // Dithered edges on flat plates: grains for the visible region at
        // screen resolution, drawn over each plate rendered undithered.
        let scatter: Map<string, HTMLCanvasElement> | null = null
        if (ditherBase) {
          const plateIds = new Set(spotSettings.colors
            .filter((c) => c.enabled && c.renderMode === 'flat').map((c) => c.id))
          // Everything previewScatterOverlays reads besides ditherBase.
          const key = [srcX, srcY, viewport.zoom, canvasW, canvasH, outputSettings.widthInches, [...plateIds].join(','),
            spotSettings.ditherEdges, spotSettings.ditherWidthInches, spotSettings.ditherGrainInches,
            spotSettings.ditherDirection, spotSettings.ditherDensity, spotSettings.ditherRound,
            spotSettings.separationMode, spotSettings.manualOrder, spotSettings.buildupReachInches].join('|')
          const cached = scatterCacheRef.current
          if (cached && cached.key === key && cached.base === ditherBase) {
            scatter = cached.canvases
          } else {
            const overlays = previewScatterOverlays(ditherBase, spotSettings, outputSettings.widthInches,
              { srcX, srcY, srcW, srcH, outW: canvasW, outH: canvasH }, plateIds)
            scatter = new Map()
            for (const [id, img] of overlays ?? []) {
              const c = document.createElement('canvas')
              c.width = img.width; c.height = img.height
              c.getContext('2d')!.putImageData(img, 0, 0)
              scatter.set(id, c)
            }
            scatterCacheRef.current = { key, base: ditherBase, canvases: scatter }
          }
        }

        for (const color of orderedColors) {
          if (!color.enabled) continue
          // Flat plates under dither render from the undithered channel; the
          // grains are drawn on afterwards from `scatter`.
          const ditheredFlat = scatter !== null && color.renderMode === 'flat'
          const chCanvas = (ditheredFlat ? baseSpotChannelCanvases?.get(color.id) : undefined)
            ?? spotChannelCanvases.get(color.id)
          if (!chCanvas) continue

          // Bleed: for background-type colors, expand the channel canvas outward
          // by bleedSourcePx on each side (filled with black = full ink) before
          // extracting the viewport region.  This way flat fill and halftone dots
          // naturally extend into the bleed area — no seam, and halftone patterns
          // continue through the bleed just like the rest of the background.
          const bleedSourcePx = color.type === 'background' && (color.bleedPct ?? 0) > 0
            ? Math.round((color.bleedPct! / 100) * maxMarginIn * sourcePixelsPerInch)
            : 0

          let effectiveChCanvas = chCanvas
          let chSrcX = srcX, chSrcY = srcY
          if (bleedSourcePx > 0) {
            const expW = chCanvas.width  + 2 * bleedSourcePx
            const expH = chCanvas.height + 2 * bleedSourcePx
            const expCanvas = document.createElement('canvas')
            expCanvas.width = expW; expCanvas.height = expH
            const expCtx = expCanvas.getContext('2d')!
            expCtx.fillStyle = '#000000'             // bleed border = full ink
            expCtx.fillRect(0, 0, expW, expH)
            expCtx.drawImage(chCanvas, bleedSourcePx, bleedSourcePx)
            effectiveChCanvas = expCanvas
            // Shift extraction coords: source (x,y) is now at expanded (x+bleedSourcePx, y+bleedSourcePx)
            chSrcX = srcX + bleedSourcePx
            chSrcY = srcY + bleedSourcePx
          }

          // Extract the viewport region. Always use white as bgColor — the
          // expanded canvas already has the black bleed border built in, so
          // anything beyond that (further into the margin) should be no-ink.
          const chRegionData = extractRegionFromCanvas(
            effectiveChCanvas, chSrcX, chSrcY, srcW, srcH, canvasW, canvasH, '#ffffff',
          )

          // Render black-on-white at viewport DPI
          const bwCanvas = document.createElement('canvas')
          bwCanvas.width = canvasW; bwCanvas.height = canvasH
          const bwCtx = bwCanvas.getContext('2d')!
          const isFlat = color.renderMode === 'flat'
          const vec = flatVectorPaths?.get(color.id)
          if (isFlat && vec && bleedSourcePx === 0) {
            // Fill pre-traced smooth polygons (source coords) under the viewport
            // transform. Bleed plates fall back to raster fill below.
            bwCtx.fillStyle = '#ffffff'; bwCtx.fillRect(0, 0, canvasW, canvasH)
            bwCtx.save()
            bwCtx.setTransform(viewport.zoom, 0, 0, viewport.zoom, -srcX * viewport.zoom, -srcY * viewport.zoom)
            bwCtx.fillStyle = '#000000'
            bwCtx.fill(vec, 'evenodd')
            bwCtx.restore()
          } else if (isFlat) {
            renderFlat(bwCtx, chRegionData, color.threshold)
          } else {
            renderHalftone(bwCtx, {
              source: chRegionData,
              settings: { ...halftoneSettings, angle: color.angle, lpi: color.lpi, fgColor: '#000000', bgColor: '#ffffff' },
              renderDpi,
              radialCenter,
              outputDpi: outputSettings.dpi,
            })
          }

          // Dithered edges: hard-edged grains (screen resolution) over the plate.
          const grains = ditheredFlat ? scatter!.get(color.id) : undefined
          if (grains) bwCtx.drawImage(grains, 0, 0)

          // Merge the key plate's ink into this color's plate (one screen) when
          // The key's merge target resolves to this color — trapped/colorized together below.
          if (keyMergeTarget && color.id === keyMergeTarget.id && keyBwCanvas) {
            const keyImgData = keyBwCanvas.getContext('2d')!.getImageData(0, 0, canvasW, canvasH)
            applyEdgeMaskToCanvas(bwCanvas, keyImgData)
          }

          // Trap: dilate the BW mask so this layer's ink spreads outward and
          // bleeds under adjacent layers, hiding seams between halftone/flat.
          // Per-color override (including 0) wins over the global value.
          const effTrap = color.trap ?? globalTrap
          // The trap value is in output-DPI pixels for physical WYSIWYG; scale
          // down to viewport pixels for preview.  Enforce a 1-px minimum when
          // trap > 0 so the effect is always visible at any zoom level.
          const previewTrap = effTrap > 0
            ? Math.max(1, Math.round(effTrap * renderDpi / outputSettings.dpi))
            : 0
          const maskCanvas = previewTrap > 0 ? dilateMask(bwCanvas, previewTrap) : bwCanvas

          // Colorize and composite (ink → spot color opaque, paper → transparent)
          const displayHex = boostSaturation(color.hex, spotSettings.vibrancy ?? 0)
          const maskData = maskCanvas.getContext('2d')!.getImageData(0, 0, canvasW, canvasH)
          const opacity = inkOpacity(color)
          if (opacity < 1) {
            // Part-transparent ink: blend against what's printed so far.
            const below = offCtx.getImageData(0, 0, canvasW, canvasH)
            blendInk(below, maskData, displayHex, opacity)
            offCtx.putImageData(below, 0, 0)
            continue
          }
          const colored = colorizeSpot(maskData, displayHex)
          const colorCanvas = document.createElement('canvas')
          colorCanvas.width = canvasW; colorCanvas.height = canvasH
          colorCanvas.getContext('2d')!.putImageData(colored, 0, 0)
          offCtx.drawImage(colorCanvas, 0, 0)
        }
      }

      // Key plate overlay: only drawn as its own layer when NOT merged into a
      // color plate (merge is off, or there's no enabled spot color to merge into).
      if (keyBwCanvas && !keyMergeTarget) {
        const keyImgData = keyBwCanvas.getContext('2d')!.getImageData(0, 0, canvasW, canvasH)
        const keyColored = colorizeSpot(keyImgData, spotSettings.key!.color)
        const keyOverlay = document.createElement('canvas')
        keyOverlay.width = canvasW; keyOverlay.height = canvasH
        keyOverlay.getContext('2d')!.putImageData(keyColored, 0, 0)
        offCtx.drawImage(keyOverlay, 0, 0)
      }

    } else {
      renderHalftone(offCtx, {
        source: regionData,
        settings: halftoneSettings,
        renderDpi, radialCenter, outputDpi: outputSettings.dpi,
      })
    }

    // ── Apply global layer mask ────────────────────────────────────────────
    // The mask overlay is built at source resolution (same as transformed).
    // Here we extract the viewport region — matching the srcX/srcY/srcW/srcH
    // region used for all other per-frame channel extractions — and draw it
    // over the offscreen canvas.  Cut areas (opaque white in the overlay)
    // overwrite whatever ink was there with paper color.  Keep areas are
    // transparent, leaving the rendered content untouched.
    if (maskOverlayCanvas) {
      const overlayRegion = extractOverlayRegion(
        maskOverlayCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH,
      )
      offCtx.drawImage(overlayRegion, 0, 0)
    }
    // Boundary stroke (keyline) drawn on top of the masked content.
    if (maskStrokeCanvas) {
      const strokeRegion = extractOverlayRegion(
        maskStrokeCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH,
      )
      offCtx.drawImage(strokeRegion, 0, 0)
    }

    // ── Composite onto main canvas ─────────────────────────────────────────
    ctx.fillStyle = GUTTER_COLOR
    ctx.fillRect(0, 0, canvasW, canvasH)

    const pieceLeft   = (-srcX - margins.left   * sourcePixelsPerInch) * viewport.zoom
    const pieceTop    = (-srcY - margins.top    * sourcePixelsPerInch) * viewport.zoom
    const pieceRight  = (transformed.width  - srcX + margins.right  * sourcePixelsPerInch) * viewport.zoom
    const pieceBottom = (transformed.height - srcY + margins.bottom * sourcePixelsPerInch) * viewport.zoom

    ctx.save()
    ctx.beginPath()
    ctx.rect(pieceLeft, pieceTop, pieceRight - pieceLeft, pieceBottom - pieceTop)
    ctx.clip()

    if (halftoneSettings.pattern === 'stipple' && stippleCanvas && halftoneSettings.colorMode !== 'spot') {
      const dx = -srcX * viewport.zoom
      const dy = -srcY * viewport.zoom
      const dw =  transformed.width  * viewport.zoom
      const dh =  transformed.height * viewport.zoom
      ctx.drawImage(stippleCanvas, dx, dy, dw, dh)
      // Apply mask overlay on top of the stipple render
      if (maskOverlayCanvas) {
        const overlayRegion = extractOverlayRegion(
          maskOverlayCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH,
        )
        ctx.drawImage(overlayRegion, 0, 0)
      }
      if (maskStrokeCanvas) {
        const strokeRegion = extractOverlayRegion(
          maskStrokeCanvas, srcX, srcY, srcW, srcH, canvasW, canvasH,
        )
        ctx.drawImage(strokeRegion, 0, 0)
      }
    } else {
      ctx.drawImage(offscreen, 0, 0)
    }

    ctx.restore()
  // editMasks/editMasksKeys/editsVersion aren't read here, but edit canvases are mutated
  // in place, so they're kept as explicit redraw triggers.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canvasRef, transformed, transformedCanvas, stippleCanvas,
    spotSettings.colors, spotSettings.vibrancy, spotSettings.trap, spotSettings.key,
    spotSettings.separationMode, spotSettings.substrate, spotSettings.underbase, spotSettings.manualOrder,
    spotChannelCanvases, baseSpotChannelCanvases, ditherBase, flatVectorPaths, alphaOutlineCanvas, keyEdgeCanvas, underbaseCanvas,
    keyDotsKnockoutCanvas, keyStrokeKnockoutCanvas, keyEraseCanvas,
    maskOverlayCanvas, maskStrokeCanvas,
    editingColorId, editMasks, editMasksKeys, editsVersion,
    halftoneSettings, cmykSettings, channelView, outputSettings, viewport,
  ])

  useEffect(() => {
    cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(render)
    return () => cancelAnimationFrame(rafRef.current)
  }, [render])
}
