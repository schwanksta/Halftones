import { useRef, useState, useCallback, useEffect, useMemo } from 'react'
import {
  HalftoneSettings, CMYKSettings, SourceImage,
  ChannelView, ImageTransformSettings, OutputSettings, SpotSettings,
  MaskSettings, MaskImage,
} from '../types'
import { useHalftonePreview } from '../hooks/useHalftonePreview'
import { useCanvasTransform } from '../hooks/useCanvasTransform'
import { CropOverlay } from './CropOverlay'
import { rgbToLab } from '../engine/spot-separation'
import { KEY_EDIT_ID, type EditMasks, type EditMaskKeys } from '../engine/layer-edits'
import { CanvasViewBar } from './CanvasViewBar'
import { CanvasEditBar } from './CanvasEditBar'

interface Props {
  source: SourceImage | null
  transformSettings: ImageTransformSettings
  halftoneSettings: HalftoneSettings
  cmykSettings: CMYKSettings
  spotSettings: SpotSettings
  channelView: ChannelView
  outputSettings: OutputSettings
  onImageLoad: (image: SourceImage) => void
  onTransformChange: (settings: ImageTransformSettings) => void
  /** When true, clicks on the canvas sample the source image color as a seed. */
  seedPickingActive?: boolean
  /** Called with the LAB value of the sampled pixel when a seed click is detected. */
  onSeedPick?: (lab: [number, number, number]) => void
  /** Source image data for seed color sampling (pre-halftone, post-transform). */
  transformedImageData?: ImageData | null
  mask?: MaskImage | null
  maskSettings?: MaskSettings
  /** Layer edit mode: the spot color currently being painted, or null/undefined when off. */
  editingColorId?: string | null
  /** Brush diameter in source-space pixels. */
  editBrushPx?: number
  /** Paint (false) or erase (true) — which the brush applies on this stroke. */
  editErase?: boolean
  /** Called once, on pointer-up, with the full stroke's source-space points. */
  onPaintStroke?: (pts: { x: number; y: number }[], brushPx: number, erase: boolean) => void
  editMasks?: EditMasks
  editMasksKeys?: EditMaskKeys
  editsVersion?: number
  /** True when layer edits exist but were painted at a different crop/rotation. */
  editsStale?: boolean
  // ── Canvas view bar (view-only settings) and edit bar ──
  onHalftoneChange: (settings: HalftoneSettings) => void
  onSpotChange: (settings: SpotSettings) => void
  onChannelViewChange: (view: ChannelView) => void
  onBrushPxChange: (px: number) => void
  onEraseChange: (erase: boolean) => void
  /** Leave layer edit mode. */
  onExitEdit: () => void
}

export function PreviewCanvas({
  source, transformSettings, halftoneSettings,
  cmykSettings, spotSettings, channelView, outputSettings,
  onImageLoad, onTransformChange,
  seedPickingActive, onSeedPick, transformedImageData,
  mask, maskSettings,
  editingColorId, editBrushPx, editErase, onPaintStroke,
  editMasks, editMasksKeys, editsVersion, editsStale,
  onHalftoneChange, onSpotChange, onChannelViewChange,
  onBrushPxChange, onEraseChange, onExitEdit,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [dragOver, setDragOver] = useState(false)

  // Track mouse-down position — set up after viewport is available (see below).
  const seedMouseDown = useRef<{ x: number; y: number } | null>(null)

  // Editable zoom state
  const [zoomEditing, setZoomEditing] = useState(false)
  const [zoomDraft, setZoomDraft] = useState('')
  const zoomInputRef = useRef<HTMLInputElement>(null)

  // The preview draws the transformed (cropped / rotated) image, so fit and
  // output-scale zoom must measure that — not the raw source, which is larger
  // whenever there's a crop and would leave the image small and off-center.
  const viewportW = transformedImageData?.width ?? source?.width ?? 0
  const viewportH = transformedImageData?.height ?? source?.height ?? 0

  const isEditing = !!editingColorId

  // Brush ring cursor: container-relative position of the pointer while
  // editing, so the ring can show the exact area the next stroke will cover.
  const [brushCursor, setBrushCursor] = useState<{ x: number; y: number } | null>(null)

  const handleBrushCursorMove = useCallback((e: React.MouseEvent) => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return
    setBrushCursor({ x: e.clientX - rect.left, y: e.clientY - rect.top })
  }, [])

  const { viewport, fitToView, zoomTo } = useCanvasTransform(containerRef, viewportW, viewportH, isEditing)

  // ── Layer edit mode: paint/erase stroke tracking ──────────────────────────
  // Points are collected in source-space (same mapping the seed-picker uses).
  // Immediate feedback is drawn straight onto the visible canvas so painting
  // feels live without re-running the (expensive) separation on every move —
  // the real re-render arrives once onPaintStroke updates the edit mask and
  // flows back through props.
  const paintStrokeRef = useRef<{ x: number; y: number }[] | null>(null)
  const lastFeedbackRef = useRef<{ x: number; y: number } | null>(null)

  const toSourcePoint = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const canvasX = clientX - rect.left
    const canvasY = clientY - rect.top
    return {
      x: viewport.panX + canvasX / viewport.zoom,
      y: viewport.panY + canvasY / viewport.zoom,
      canvasX, canvasY,
    }
  }, [viewport])

  const drawFeedbackDot = useCallback((canvasX: number, canvasY: number) => {
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    const brushPx = editBrushPx ?? 24
    const r = (brushPx * viewport.zoom) / 2
    ctx.fillStyle = editErase ? '#ffffff' : '#000000'
    ctx.beginPath()
    ctx.arc(canvasX, canvasY, Math.max(0.5, r), 0, Math.PI * 2)
    ctx.fill()
  }, [editBrushPx, editErase, viewport.zoom])

  const drawFeedbackSegment = useCallback((x1: number, y1: number, x2: number, y2: number) => {
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    const brushPx = editBrushPx ?? 24
    ctx.strokeStyle = editErase ? '#ffffff' : '#000000'
    ctx.lineWidth = Math.max(1, brushPx * viewport.zoom)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
  }, [editBrushPx, editErase, viewport.zoom])

  const handlePaintMouseDown = useCallback((e: React.MouseEvent) => {
    if (!isEditing) return
    const p = toSourcePoint(e.clientX, e.clientY)
    if (!p) return
    e.preventDefault()
    paintStrokeRef.current = [{ x: p.x, y: p.y }]
    lastFeedbackRef.current = { x: p.canvasX, y: p.canvasY }
    drawFeedbackDot(p.canvasX, p.canvasY)
  }, [isEditing, toSourcePoint, drawFeedbackDot])

  // Window-level listeners so a stroke survives the pointer leaving the canvas.
  useEffect(() => {
    if (!isEditing) return
    const onMove = (e: MouseEvent) => {
      if (!paintStrokeRef.current) return
      const p = toSourcePoint(e.clientX, e.clientY)
      if (!p) return
      paintStrokeRef.current.push({ x: p.x, y: p.y })
      const last = lastFeedbackRef.current
      if (last) drawFeedbackSegment(last.x, last.y, p.canvasX, p.canvasY)
      lastFeedbackRef.current = { x: p.canvasX, y: p.canvasY }
    }
    const onUp = () => {
      const pts = paintStrokeRef.current
      paintStrokeRef.current = null
      lastFeedbackRef.current = null
      if (pts && pts.length > 0) {
        onPaintStroke?.(pts, editBrushPx ?? 24, editErase ?? false)
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [isEditing, toSourcePoint, drawFeedbackSegment, onPaintStroke, editBrushPx, editErase])

  const handleSeedMouseDown = useCallback((e: React.MouseEvent) => {
    if (isEditing || !seedPickingActive) return
    seedMouseDown.current = { x: e.clientX, y: e.clientY }
  }, [isEditing, seedPickingActive])

  const handleSeedMouseUp = useCallback((e: React.MouseEvent) => {
    if (isEditing || !seedPickingActive || !onSeedPick || !transformedImageData || !seedMouseDown.current) return
    const dx = e.clientX - seedMouseDown.current.x
    const dy = e.clientY - seedMouseDown.current.y
    seedMouseDown.current = null
    if (Math.sqrt(dx * dx + dy * dy) > 5) return  // drag, not click

    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const canvasX = e.clientX - rect.left
    const canvasY = e.clientY - rect.top
    const srcX = Math.round(viewport.panX + canvasX / viewport.zoom)
    const srcY = Math.round(viewport.panY + canvasY / viewport.zoom)
    if (srcX < 0 || srcY < 0 || srcX >= transformedImageData.width || srcY >= transformedImageData.height) return
    const idx = (srcY * transformedImageData.width + srcX) * 4
    onSeedPick(rgbToLab(
      transformedImageData.data[idx],
      transformedImageData.data[idx + 1],
      transformedImageData.data[idx + 2],
    ))
  }, [isEditing, seedPickingActive, onSeedPick, transformedImageData, viewport])

  // Compute post-transform image dimensions (fast arithmetic, no canvas ops).
  // Needed to position the crop overlay handles correctly.
  const transformedDims = useMemo(() => {
    if (!source) return { width: 0, height: 0 }
    let w = source.width
    let h = source.height
    if (transformSettings.rotation !== 0) {
      const rad = Math.abs(transformSettings.rotation) * Math.PI / 180
      const cos = Math.abs(Math.cos(rad))
      const sin = Math.abs(Math.sin(rad))
      w = Math.round(source.width * cos + source.height * sin)
      h = Math.round(source.width * sin + source.height * cos)
    }
    const { cropLeft, cropRight, cropTop, cropBottom } = transformSettings
    const x0 = Math.round(cropLeft * w)
    const y0 = Math.round(cropTop * h)
    const x1 = w - Math.round(cropRight * w)
    const y1 = h - Math.round(cropBottom * h)
    return { width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) }
  }, [source, transformSettings])

  // The zoom level at which renderDpi === outputDpi (accurate 1:1 output preview)
  const outputScaleZoom = viewportW > 0
    ? outputSettings.dpi * outputSettings.widthInches / viewportW
    : 1

  // Display zoom as % of output-accurate scale so "100%" = accurate dots
  const zoomPercent = Math.round((viewport.zoom / outputScaleZoom) * 100)
  const isOutputScale = Math.abs(viewport.zoom - outputScaleZoom) < outputScaleZoom * 0.02

  // Size canvas to container and re-fit when container resizes or image loads
  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return

    const resize = () => {
      const w = container.clientWidth
      const h = container.clientHeight
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
    }

    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(container)
    return () => ro.disconnect()
  }, [])

  // Fit when a new image is loaded
  useEffect(() => {
    if (source) fitToView()
  }, [source?.fileName]) // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-focus and select zoom input when entering edit mode
  useEffect(() => {
    if (zoomEditing) {
      setTimeout(() => zoomInputRef.current?.select(), 0)
    }
  }, [zoomEditing])

  useHalftonePreview(canvasRef, {
    source,
    transformSettings,
    halftoneSettings,
    cmykSettings,
    spotSettings,
    channelView,
    outputSettings,
    viewport,
    mask: mask ?? null,
    maskSettings,
    editMasks,
    editMasksKeys,
    editingColorId,
    editsVersion,
  })

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const file = e.dataTransfer.files[0]
    if (!file || !file.type.startsWith('image/')) return

    const rawBytes = new Uint8Array(await file.arrayBuffer())
    const img = new Image()
    const url = URL.createObjectURL(file)
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      URL.revokeObjectURL(url)
      onImageLoad({
        imageData: ctx.getImageData(0, 0, canvas.width, canvas.height),
        width: canvas.width,
        height: canvas.height,
        fileName: file.name,
        rawBytes,
      })
    }
    img.src = url
  }, [onImageLoad])

  // Layer editing only exists in spot mode; the edit bar replaces the view bar
  // while it is active so the two never overlap in a narrow window.
  const showEditBar = isEditing && halftoneSettings.colorMode === 'spot'
  const editingName = editingColorId === KEY_EDIT_ID
    ? 'Key plate'
    : spotSettings.colors.find((c) => c.id === editingColorId)?.name ?? 'Layer'
  const hideBrushRing = useCallback(() => setBrushCursor(null), [])

  const commitZoom = (raw: string) => {
    const v = parseFloat(raw)
    if (!isNaN(v) && v > 0) zoomTo((v / 100) * outputScaleZoom)
    setZoomEditing(false)
  }

  return (
    <div
      className="preview-area"
      ref={containerRef}
      style={{
        // While editing, the brush ring below IS the cursor — hide the system
        // one so the ring alone shows exactly what the next stroke will cover.
        cursor: isEditing ? 'none' : seedPickingActive ? 'cell' : source ? 'crosshair' : 'default',
        outline: isEditing
          ? '2px solid var(--accent)'
          : seedPickingActive
          ? '2px solid var(--accent)'
          : dragOver ? '2px dashed var(--accent)' : undefined,
      }}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      onMouseDown={isEditing ? handlePaintMouseDown : handleSeedMouseDown}
      onMouseUp={handleSeedMouseUp}
      onMouseMove={isEditing ? handleBrushCursorMove : undefined}
      onMouseEnter={isEditing ? handleBrushCursorMove : undefined}
      onMouseLeave={isEditing ? () => setBrushCursor(null) : undefined}
    >
      <canvas
        ref={canvasRef}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          display: source ? 'block' : 'none',
        }}
      />

      {/* Brush size ring. editBrushPx is in source pixels, so scale by zoom to
          match what the stroke will actually cover on screen. Double-stroked
          (dark under light) so it stays visible on both ink and paper. */}
      {isEditing && brushCursor && (
        <div
          style={{
            position: 'absolute',
            left: brushCursor.x,
            top: brushCursor.y,
            width: Math.max(4, (editBrushPx ?? 24) * viewport.zoom),
            height: Math.max(4, (editBrushPx ?? 24) * viewport.zoom),
            transform: 'translate(-50%, -50%)',
            borderRadius: '50%',
            border: '1px solid rgba(255,255,255,0.95)',
            outline: '1px solid rgba(0,0,0,0.65)',
            boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.45)',
            pointerEvents: 'none',
            zIndex: 5,
          }}
        />
      )}

      {source && (
        <CropOverlay
          viewport={viewport}
          transformedW={transformedDims.width}
          transformedH={transformedDims.height}
          settings={transformSettings}
          onChange={onTransformChange}
        />
      )}

      {!source && (
        <div className="preview-placeholder">
          {dragOver ? 'Drop image here' : 'Drop an image here or use the file picker above'}
        </div>
      )}

      {source && !showEditBar && (
        <CanvasViewBar
          halftoneSettings={halftoneSettings}
          spotSettings={spotSettings}
          channelView={channelView}
          onHalftoneChange={onHalftoneChange}
          onSpotChange={onSpotChange}
          onChannelViewChange={onChannelViewChange}
          onHover={hideBrushRing}
        />
      )}

      {source && showEditBar && (
        <CanvasEditBar
          name={editingName}
          eraseOnly={editingColorId === KEY_EDIT_ID}
          brushPx={editBrushPx ?? 24}
          onBrushPxChange={onBrushPxChange}
          erase={editErase ?? false}
          onEraseChange={onEraseChange}
          stale={editsStale ?? false}
          onDone={onExitEdit}
          onHover={hideBrushRing}
        />
      )}

      {source && (
        <div
          className="zoom-controls"
          data-canvas-ui
          style={{ cursor: 'default' }}
          onMouseDown={(e) => e.stopPropagation()}
          onMouseMove={(e) => e.stopPropagation()}
          onMouseEnter={hideBrushRing}
        >
          <button className="zoom-btn" onClick={fitToView} title="Fit to view">
            Fit
          </button>
          <button
            className={`zoom-btn${isOutputScale ? ' zoom-btn--active' : ''}`}
            onClick={() => zoomTo(outputScaleZoom)}
            title="100% — one output pixel per screen pixel, accurate dot size"
          >
            100%
          </button>

          {zoomEditing ? (
            <input
              ref={zoomInputRef}
              type="number"
              value={zoomDraft}
              onChange={(e) => setZoomDraft(e.target.value)}
              onBlur={(e) => commitZoom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setZoomEditing(false)
              }}
              style={{
                width: 56,
                fontSize: 12,
                fontFamily: 'monospace',
                background: 'var(--bg-primary)',
                border: '1px solid var(--accent)',
                borderRadius: 3,
                padding: '1px 4px',
                color: 'var(--text-primary)',
                textAlign: 'right',
                MozAppearance: 'textfield' as React.CSSProperties['MozAppearance'],
              }}
            />
          ) : (
            <span
              className="zoom-label"
              onClick={() => { setZoomDraft(String(zoomPercent)); setZoomEditing(true) }}
              title="Click to enter zoom %"
              style={{ cursor: 'text', borderBottom: '1px dotted color-mix(in srgb, var(--text-secondary) 60%, transparent)', paddingBottom: 1 }}
            >
              {zoomPercent}%
            </span>
          )}
        </div>
      )}
    </div>
  )
}
