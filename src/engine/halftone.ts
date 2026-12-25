import { CMYKChannel, HalftoneSettings, PatternType } from '../types'
import { precomputeGrayscale, sampleGray } from './sampling'
import { applyDotSettings } from './dot-settings'
import { ELLIPSE_RATIO, euclideanPolygon, shapeSize } from './dot-shape'
import { PLATE_NOISE_OFFSET, PLATE_RING_SCALE } from './cmyk'
import { drawLine, renderStochastic, renderBlueNoiseStochastic, drawCrosshatch, drawConcentric, drawBrick, renderRadial, renderRadialLines } from './patterns'
import { renderStipple } from './stipple'
import { shouldUseGL, renderHalftoneGL } from './webgl/render'

export interface RenderOptions {
  source: ImageData
  settings: HalftoneSettings
  renderDpi: number
  radialCenter?: { x: number; y: number }
  /** Output DPI — when provided, stochastic dithers at this density and scales up for display. */
  outputDpi?: number
  /** Set true for full-resolution exports — routes GL to a dedicated one-shot
   *  context so preview state isn't disrupted. */
  isExport?: boolean
  /**
   * The CMYK plate this is (see cmykPlate()). Patterns with no usable screen
   * angle use it to keep the plates from landing dot-on-dot.
   */
  plate?: CMYKChannel
}

export function renderHalftone(
  ctx: CanvasRenderingContext2D,
  options: RenderOptions
) {
  const { source, settings, renderDpi, radialCenter, plate } = options
  const { width, height } = source
  const { lpi, angle, pattern, invert } = settings

  // Resolve ink/paper colors from settings, then swap if invert is on
  const rawFg = settings.fgColor || '#000000'
  const rawBg = settings.bgColor || '#ffffff'
  const fgColor = invert ? rawBg : rawFg
  const bgColor = invert ? rawFg : rawBg

  ctx.fillStyle = bgColor
  ctx.fillRect(0, 0, width, height)

  if (pattern === 'stochastic') {
    const { outputDpi } = options
    const dither = (src: ImageData, target: CanvasRenderingContext2D) =>
      settings.stochasticMethod === 'diffusion'
        ? renderStochastic(src, target, 1, invert, plate && PLATE_NOISE_OFFSET[plate])
        : renderBlueNoiseStochastic(src, target, invert, plate && PLATE_NOISE_OFFSET[plate])
    if (outputDpi && Math.abs(outputDpi - renderDpi) > 1) {
      // Scale source to output pixel density, dither there, scale back up.
      // This makes the grain size reflect the actual DPI setting.
      const scale = outputDpi / renderDpi
      const scaledW = Math.max(1, Math.round(width * scale))
      const scaledH = Math.max(1, Math.round(height * scale))

      const srcCanvas = document.createElement('canvas')
      srcCanvas.width = width
      srcCanvas.height = height
      srcCanvas.getContext('2d')!.putImageData(source, 0, 0)

      const downCanvas = document.createElement('canvas')
      downCanvas.width = scaledW
      downCanvas.height = scaledH
      const downCtx = downCanvas.getContext('2d')!
      downCtx.drawImage(srcCanvas, 0, 0, scaledW, scaledH)

      const ditherCanvas = document.createElement('canvas')
      ditherCanvas.width = scaledW
      ditherCanvas.height = scaledH
      const ditherCtx = ditherCanvas.getContext('2d')!
      dither(downCtx.getImageData(0, 0, scaledW, scaledH), ditherCtx)

      // Scale back up with nearest-neighbor so dither pixels appear as crisp blocks
      ctx.fillStyle = bgColor
      ctx.fillRect(0, 0, width, height)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(ditherCanvas, 0, 0, width, height)
      ctx.imageSmoothingEnabled = true
    } else {
      dither(source, ctx)
    }
    return
  }

  const cellSize = renderDpi / lpi

  if (pattern === 'radial' || pattern === 'radial-lines') {
    if (cellSize < 1) return   // sub-pixel cell → millions of arcs → hang
    const cx = radialCenter?.x ?? width / 2
    const cy = radialCenter?.y ?? height / 2
    const ringScale = plate ? PLATE_RING_SCALE[plate] : 1
    if (pattern === 'radial') renderRadial(source, ctx, cellSize, cx, cy, settings, fgColor, bgColor, ringScale)
    else renderRadialLines(source, ctx, cellSize, cx, cy, settings, fgColor, bgColor, ringScale)
    return
  }

  if (pattern === 'stipple') {
    renderStipple(ctx, source, cellSize, settings, fgColor, bgColor)
    return
  }

  if (cellSize < 1) return

  // Try GL fast path first for supported patterns. Falls through to CPU on failure.
  if (shouldUseGL(pattern)) {
    const ok = renderHalftoneGL(ctx, {
      source, settings, renderDpi,
      width, height,
      pattern,
      isExport: !!options.isExport,
    })
    if (ok) return
  }

  // Pre-compute grayscale buffer once — avoids per-pixel luminance math in the hot loop
  const gray = precomputeGrayscale(source)

  const angleRad = (angle * Math.PI) / 180
  const cos = Math.cos(angleRad)
  const sin = Math.sin(angleRad)

  const isHex = pattern === 'hex'
  const rowSpacing = isHex ? cellSize * Math.sqrt(3) / 2 : cellSize

  const diagonal = Math.sqrt(width * width + height * height)
  const gridCols = Math.ceil(diagonal / cellSize) + 2
  const gridRows = Math.ceil(diagonal / rowSpacing) + 2

  const offsetX = width / 2
  const offsetY = height / 2

  // Check if this pattern can be batched into a single Path2D
  const batchable = pattern === 'dot' || pattern === 'hex' || pattern === 'diamond' || pattern === 'ellipse' || pattern === 'euclidean'

  if (batchable) {
    renderBatched(ctx, gray, width, height, pattern, settings, cellSize, angleRad, cos, sin, rowSpacing, isHex, gridRows, gridCols, offsetX, offsetY, fgColor)
  } else {
    renderUnbatched(ctx, gray, width, height, pattern, settings, cellSize, angleRad, cos, sin, rowSpacing, isHex, gridRows, gridCols, offsetX, offsetY, fgColor)
  }
}

/**
 * Batch all shapes into a single Path2D → one fill() call.
 * Massive speedup for dot/hex/diamond/ellipse/euclidean patterns.
 * Every mark winds the same way, so overlapping marks merge (nonzero fill).
 */
function renderBatched(
  ctx: CanvasRenderingContext2D,
  gray: Uint8Array,
  width: number,
  height: number,
  pattern: PatternType,
  settings: HalftoneSettings,
  cellSize: number,
  angleRad: number,
  cos: number,
  sin: number,
  rowSpacing: number,
  isHex: boolean,
  gridRows: number,
  gridCols: number,
  offsetX: number,
  offsetY: number,
  fgColor: string,
) {
  const path = new Path2D()
  const TWO_PI = Math.PI * 2

  for (let row = -Math.floor(gridRows / 2); row < Math.ceil(gridRows / 2); row++) {
    const hexOffset = isHex && row % 2 !== 0 ? cellSize / 2 : 0
    const gy = row * rowSpacing

    for (let col = -Math.floor(gridCols / 2); col < Math.ceil(gridCols / 2); col++) {
      const gx = col * cellSize + hexOffset
      const ix = gx * cos - gy * sin + offsetX
      const iy = gx * sin + gy * cos + offsetY

      if (ix < -cellSize || ix > width + cellSize || iy < -cellSize || iy > height + cellSize) continue

      const brightness = sampleGray(gray, width, height, ix, iy, cellSize)
      const rawDarkness = 1 - brightness
      const darkness = applyDotSettings(rawDarkness, settings)
      if (darkness === null || darkness < 0.01) continue

      switch (pattern) {
        case 'dot':
        case 'hex': {
          const radius = cellSize * shapeSize(pattern, darkness)
          if (radius < 0.3) continue
          path.moveTo(ix + radius, iy)
          path.arc(ix, iy, radius, 0, TWO_PI)
          break
        }
        case 'ellipse': {
          const rx = cellSize * shapeSize(pattern, darkness)
          const ry = rx * ELLIPSE_RATIO
          if (rx < 0.3) continue
          path.moveTo(ix + rx * cos, iy + rx * sin)
          path.ellipse(ix, iy, rx, ry, angleRad, 0, TWO_PI)
          break
        }
        case 'diamond': {
          const h = cellSize * shapeSize(pattern, darkness)
          if (h < 0.3) continue
          path.moveTo(ix + h * cos, iy + h * sin)
          path.lineTo(ix - h * sin, iy + h * cos)
          path.lineTo(ix - h * cos, iy - h * sin)
          path.lineTo(ix + h * sin, iy - h * cos)
          path.closePath()
          break
        }
        case 'euclidean': {
          const poly = euclideanPolygon(darkness)
          for (let i = 0; i < poly.length; i += 2) {
            const px = poly[i] * cellSize, py = poly[i + 1] * cellSize
            const x = ix + px * cos - py * sin
            const y = iy + px * sin + py * cos
            if (i === 0) path.moveTo(x, y)
            else path.lineTo(x, y)
          }
          path.closePath()
          break
        }
      }
    }
  }

  ctx.fillStyle = fgColor
  ctx.fill(path)
}

/**
 * Per-cell rendering for patterns that need individual draw calls
 * (line, crosshatch, concentric, brick).
 */
function renderUnbatched(
  ctx: CanvasRenderingContext2D,
  gray: Uint8Array,
  width: number,
  height: number,
  pattern: PatternType,
  settings: HalftoneSettings,
  cellSize: number,
  angleRad: number,
  cos: number,
  sin: number,
  rowSpacing: number,
  isHex: boolean,
  gridRows: number,
  gridCols: number,
  offsetX: number,
  offsetY: number,
  fgColor: string,
) {
  ctx.fillStyle = fgColor
  ctx.strokeStyle = fgColor

  for (let row = -Math.floor(gridRows / 2); row < Math.ceil(gridRows / 2); row++) {
    const hexOffset = isHex && row % 2 !== 0 ? cellSize / 2 : 0
    const gy = row * rowSpacing

    for (let col = -Math.floor(gridCols / 2); col < Math.ceil(gridCols / 2); col++) {
      const gx = col * cellSize + hexOffset
      const ix = gx * cos - gy * sin + offsetX
      const iy = gx * sin + gy * cos + offsetY

      if (ix < -cellSize || ix > width + cellSize || iy < -cellSize || iy > height + cellSize) continue

      const brightness = sampleGray(gray, width, height, ix, iy, cellSize)
      const rawDarkness = 1 - brightness
      const darkness = applyDotSettings(rawDarkness, settings)
      if (darkness === null || darkness < 0.01) continue

      switch (pattern) {
        case 'line': {
          const thickness = cellSize * shapeSize('line', darkness)
          drawLine(ctx, ix, iy, cellSize, thickness, angleRad)
          break
        }
        case 'crosshatch': {
          drawCrosshatch(ctx, ix, iy, cellSize, darkness, angleRad)
          break
        }
        case 'concentric': {
          drawConcentric(ctx, ix, iy, cellSize, darkness)
          break
        }
        case 'brick': {
          drawBrick(ctx, ix, iy, cellSize, darkness, row)
          break
        }
      }
    }
  }
}
