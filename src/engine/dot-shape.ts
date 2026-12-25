/**
 * Dot geometry: how big a halftone mark must be to ink a given fraction of its
 * cell. Every renderer (canvas, WebGL, vector PDF) takes its sizes from here,
 * so 30% tone prints 30% ink and 100% prints solid in every pattern.
 *
 * Marks are allowed to grow past the point where they touch their neighbours —
 * a circle that stops at the cell edge can only ever cover 78.5%.
 */

export type ShapePattern = 'dot' | 'hex' | 'ellipse' | 'diamond' | 'euclidean' | 'line'

/** Minor/major axis ratio of the ellipse pattern. */
export const ELLIPSE_RATIO = 0.6

/** At or above this coverage a cell is simply solid. */
export const SOLID = 0.995
/** Solid marks are drawn slightly too big so no anti-aliased seams show between cells. */
const OVERSIZE = 1.08

const TWO_PI = Math.PI * 2
const LUT_STEPS = 128

/** Area of a circle of radius r beyond a line at distance d from its center. */
function segment(r: number, d: number): number {
  return r <= d ? 0 : r * r * Math.acos(d / r) - d * Math.sqrt(r * r - d * d)
}

/** The euclidean spot function: 1 at the cell center, -1 at its corners. (x, y) in cells. */
export function euclideanField(x: number, y: number): number {
  return (Math.cos(TWO_PI * x) + Math.cos(TWO_PI * y)) / 2
}

/** Fraction of the cell where euclideanField > t. */
function euclideanCoverage(t: number): number {
  if (t < 0) return 1 - euclideanCoverage(-t)
  if (t >= 1) return 0
  const xMax = Math.acos(2 * t - 1) / TWO_PI
  const n = 400
  let sum = 0
  for (let i = 0; i < n; i++) {
    const x = ((i + 0.5) / n) * xMax
    sum += Math.acos(Math.min(1, 2 * t - Math.cos(TWO_PI * x))) / TWO_PI
  }
  return (4 * sum * xMax) / n
}

/**
 * Coverage as a function of the size parameter, with the sizes that give 0%
 * and 100%. Sizes are in cells: circle radius, ellipse x-radius, diamond
 * half-diagonal, line thickness — or the field threshold for euclidean.
 */
const SHAPES: Record<ShapePattern, { empty: number; full: number; coverage: (size: number) => number }> = {
  dot: { empty: 0, full: Math.SQRT1_2, coverage: (r) => Math.PI * r * r - 4 * segment(r, 0.5) },
  hex: {
    empty: 0, full: 1 / Math.sqrt(3),
    coverage: (r) => (Math.PI * r * r - 6 * segment(r, 0.5)) / (Math.sqrt(3) / 2),
  },
  ellipse: {
    // Stretched by 1/ratio in y this is a circle in a 1 × 1/ratio rectangle.
    empty: 0, full: Math.hypot(0.5, 0.5 / ELLIPSE_RATIO),
    coverage: (r) =>
      (Math.PI * r * r - 2 * segment(r, 0.5) - 2 * segment(r, 0.5 / ELLIPSE_RATIO)) * ELLIPSE_RATIO,
  },
  diamond: { empty: 0, full: 1, coverage: (h) => (h <= 0.5 ? 2 * h * h : 1 - 2 * (1 - h) ** 2) },
  euclidean: { empty: 1, full: -1, coverage: euclideanCoverage },
  line: { empty: 0, full: 1, coverage: (t) => t },
}

const luts = new Map<ShapePattern, Float32Array>()

/** Size for coverage (i / LUT_STEPS)² — square-root spaced so small dots stay accurate. */
export function sizeLut(pattern: ShapePattern): Float32Array {
  let lut = luts.get(pattern)
  if (!lut) {
    const { empty, full, coverage } = SHAPES[pattern]
    lut = new Float32Array(LUT_STEPS + 1)
    for (let i = 0; i <= LUT_STEPS; i++) {
      const target = (i / LUT_STEPS) ** 2
      let lo = empty, hi = full
      for (let k = 0; k < 40; k++) {
        const mid = (lo + hi) / 2
        if (coverage(mid) < target) lo = mid
        else hi = mid
      }
      lut[i] = i === 0 ? empty : i === LUT_STEPS ? full : (lo + hi) / 2
    }
    luts.set(pattern, lut)
  }
  return lut
}

/** Size (see SHAPES) that inks `c` (0–1) of the cell. Keep in sync with SHAPE_GLSL. */
export function shapeSize(pattern: ShapePattern, c: number): number {
  const lut = sizeLut(pattern)
  if (c >= SOLID) return lut[LUT_STEPS] * OVERSIZE
  const s = Math.sqrt(Math.max(c, 0)) * LUT_STEPS
  const i = Math.min(Math.floor(s), LUT_STEPS - 1)
  return lut[i] + (lut[i + 1] - lut[i]) * (s - i)
}

/**
 * Thickness (in cells) of crosshatch's two line families. Only the first
 * prints up to 50%; the second then fills in. Keep in sync with SHAPE_GLSL.
 */
export function crosshatchThickness(c: number): [number, number] {
  const first = c <= 0.5 ? c : 0.5 + (c - 0.5) * 0.5
  return [first, c <= 0.5 ? 0 : 1 - (1 - c) / (1 - first)]
}

const POLYGON_POINTS = 48
const polygons = new Map<number, Float32Array>()

/**
 * One euclidean mark as a closed polygon (x, y pairs in cells, unrotated): a
 * dot in the middle up to 50%, the cell minus its corner holes above that.
 * Cached per 1/256 of tone.
 */
export function euclideanPolygon(c: number): Float32Array {
  const level = Math.round(Math.min(1, Math.max(0, c)) * 256)
  let poly = polygons.get(level)
  if (!poly) {
    const t = shapeSize('euclidean', level / 256)
    poly = new Float32Array(POLYGON_POINTS * 2)
    for (let i = 0; i < POLYGON_POINTS; i++) {
      const a = (i / POLYGON_POINTS) * TWO_PI
      const cos = Math.cos(a), sin = Math.sin(a)
      const edge = 0.5 / Math.max(Math.abs(cos), Math.abs(sin))
      let r = edge * 1.02   // reaches the cell edge: overlap the neighbour so no seam shows
      if (euclideanField(cos * edge, sin * edge) <= t) {
        let lo = 0, hi = edge
        for (let k = 0; k < 24; k++) {
          const mid = (lo + hi) / 2
          if (euclideanField(cos * mid, sin * mid) > t) lo = mid
          else hi = mid
        }
        r = lo
      }
      poly[i * 2] = cos * r
      poly[i * 2 + 1] = sin * r
    }
    polygons.set(level, poly)
  }
  return poly
}
