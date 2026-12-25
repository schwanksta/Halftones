import { describe, expect, it } from 'vitest'
import {
  crosshatchThickness, euclideanField, euclideanPolygon, ShapePattern, shapeSize, sizeLut, SOLID,
} from './dot-shape'
import { SHAPE_GLSL } from './webgl/shared.glsl'

const ROW = Math.sqrt(3) / 2
const N = 240

/** Fraction of one cell inked by a uniform tone, by brute-force sampling of the lattice. */
function coverage(inked: (x: number, y: number) => boolean, h = 1): number {
  let n = 0
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    if (inked((i + 0.5) / N - 0.5, ((j + 0.5) / N - 0.5) * h)) n++
  }
  return n / (N * N)
}

const TESTS: Record<ShapePattern, (size: number) => number> = {
  dot: (r) => coverage((x, y) => Math.hypot(x, y) < r),
  // Rectangle spanning two rows of the hex lattice: every dot that can reach it.
  hex: (r) => coverage((x, y) => {
    for (let row = -2; row <= 2; row++) for (let col = -2; col <= 2; col++) {
      if (Math.hypot(x - col - (row % 2 ? 0.5 : 0), y - row * ROW) < r) return true
    }
    return false
  }, 2 * ROW),
  ellipse: (rx) => coverage((x, y) => Math.hypot(x / rx, y / (rx * 0.6)) < 1),
  diamond: (h) => coverage((x, y) => Math.abs(x) + Math.abs(y) < h),
  euclidean: (t) => coverage((x, y) => euclideanField(x, y) > t),
  line: (t) => coverage((_x, y) => Math.abs(y) < t / 2),
}

describe('shapeSize', () => {
  for (const pattern of Object.keys(TESTS) as ShapePattern[]) {
    it(`${pattern}: inks the fraction of the cell it is asked for`, () => {
      for (const c of [0.03, 0.1, 0.25, 0.4, 0.49, 0.51, 0.6, 0.75, 0.8, 0.9, 0.95, 0.98]) {
        expect(Math.abs(TESTS[pattern](shapeSize(pattern, c)) - c), `${pattern} at ${c}`).toBeLessThan(0.012)
      }
      expect(TESTS[pattern](shapeSize(pattern, 1)), `${pattern} solid`).toBe(1)
    })
  }

  it('crosshatch: the two line families together ink the requested fraction', () => {
    for (let c = 0; c <= 1.0001; c += 0.05) {
      const [a, b] = crosshatchThickness(Math.min(1, c))
      expect(1 - (1 - a) * (1 - b)).toBeCloseTo(Math.min(1, c), 6)
    }
  })

  it('euclidean polygons (CPU / PDF) have the requested area', () => {
    for (const c of [0.1, 0.3, 0.49, 0.51, 0.7, 0.9]) {
      const p = euclideanPolygon(c)
      let a = 0
      for (let i = 0; i < p.length; i += 2) {
        const j = (i + 2) % p.length
        a += p[i] * p[j + 1] - p[j] * p[i + 1]
      }
      expect(Math.abs(Math.abs(a) / 2 - c), `at ${c}`).toBeLessThan(0.03)
    }
  })

  it('matches the GLSL lookup and crosshatch formulas', () => {
    const js = SHAPE_GLSL
      .replace(/\/\/.*$/gm, '').replace(/uniform[^;]*;/g, '').replace(/const float/g, 'const')
      .replace(/float (\w+)\(float (\w+)\)/g, 'function $1($2)')
      .replace(/\b(?:float|int) (\w+)\s*=/g, 'let $1 =')
      .replace(/\bint\(/g, 'Math.trunc(').replace(/\bfloat\(/g, '(')
      .replace(/\b(min|max|sqrt|floor)\(/g, 'Math.$1(')
    const make = new Function('uSizeLut', 'mix', `${js}; return { shapeSize, crosshatchT1, crosshatchT2 }`)
    for (const pattern of Object.keys(TESTS) as ShapePattern[]) {
      const gl = make(sizeLut(pattern), (a: number, b: number, t: number) => a + (b - a) * t)
      for (let i = 0; i <= 200; i++) {
        const c = i / 200
        expect(gl.shapeSize(c)).toBeCloseTo(shapeSize(pattern, c), 5)
        expect([gl.crosshatchT1(c), gl.crosshatchT2(c)]).toEqual(crosshatchThickness(c).map((v) => expect.closeTo(v, 6)))
      }
    }
    expect(SOLID).toBeLessThan(1)
  })
})
