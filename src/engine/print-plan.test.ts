import { describe, it, expect } from 'vitest'
import { planScreens, derivePlates, fitsNUp, Plate } from './print-plan'
import {
  ColorMode, HalftoneSettings, DEFAULT_OUTPUT_SETTINGS, DEFAULT_HALFTONE_SETTINGS, DEFAULT_CMYK_SETTINGS,
  DEFAULT_SPOT_SETTINGS, DEFAULT_MASK_SETTINGS, DEFAULT_KEY_PLATE, ShopProfile,
} from '../types'

const profile: ShopProfile = {
  frames: [{ widthIn: 23, heightIn: 31, meshes: [110, 156, 230] }],
  edgeClearanceIn: 1,
}
const output = { ...DEFAULT_OUTPUT_SETTINGS, widthInches: 4, heightInches: 4, cropMarks: false, showMargin: false }
const inks = (n: number): Plate[] =>
  Array.from({ length: n }, (_, i) => ({ name: `C${i + 1}`, kind: 'flat' as const }))

describe('planScreens ganging', () => {
  it('1 per screen = one screen per plate', () => {
    expect(planScreens(inks(5), output, profile, 1).screenCount).toBe(5)
  })

  it('spreads plates so consecutive colors land on different screens', () => {
    const names = (n: number) =>
      planScreens(inks(6), output, profile, n).screens.map((s) => s.plates.map((p) => p.name).join('+'))
    expect(names(2)).toEqual(['C1+C4', 'C2+C5', 'C3+C6'])
    expect(names(3)).toEqual(['C1+C3+C5', 'C2+C4+C6'])
    expect(names(4)).toEqual(['C1+C3+C5', 'C2+C4+C6']) // ceil(6/4)=2 screens
  })

  it('keeps underbase and stroke solo', () => {
    const plates: Plate[] = [{ name: 'UB', kind: 'underbase' }, ...inks(4), { name: 'Stroke', kind: 'stroke' }]
    const plan = planScreens(plates, output, profile, 4)
    expect(plan.screens.map((s) => s.nUp)).toEqual([1, 4, 1])
  })
})

describe('fitsNUp', () => {
  const f = { widthIn: 20, heightIn: 24, meshes: [156] }
  it('fits a 2×2 grid when a single row would not', () => {
    // usable 14×18: four 6×6 → 2×2 grid = 13.5×13.5 fits; 1×4 row = 28.5 does not
    expect(fitsNUp(f, 6, 6, 3, 4)).toBe(true)
    expect(fitsNUp(f, 8, 8, 3, 4)).toBe(false)
  })
})

describe('stochastic plates', () => {
  // Key plate only in spot mode, so every mode yields nothing but screened plates.
  const spot = { ...DEFAULT_SPOT_SETTINGS, key: { ...DEFAULT_KEY_PLATE, enabled: true } }
  const platesFor = (colorMode: ColorMode, partial: Partial<HalftoneSettings>) =>
    derivePlates(colorMode, { ...DEFAULT_HALFTONE_SETTINGS, ...partial }, spot, DEFAULT_CMYK_SETTINGS, DEFAULT_MASK_SETTINGS)
  const modes: ColorMode[] = ['grayscale', 'cmyk', 'spot']

  it.each(modes)('carry no LPI in %s mode', (mode) => {
    const lpis = (pattern: 'dot' | 'stochastic') => platesFor(mode, { pattern }).map((p) => p.lpi)
    expect(lpis('dot').every((lpi) => lpi === 55)).toBe(true)
    expect(lpis('stochastic').length).toBeGreaterThan(0)
    expect(lpis('stochastic').every((lpi) => lpi === undefined)).toBe(true)
  })

  it('get the finest mesh the frame stocks, whatever the hidden LPI is', () => {
    const mesh = (lpi: number) =>
      planScreens(platesFor('grayscale', { pattern: 'stochastic', lpi }), output, profile, 1).screens[0].mesh
    expect([25, 55, 100].map(mesh)).toEqual([230, 230, 230])
  })

  it('do not rule out a frame because of the hidden LPI', () => {
    // 100 LPI would need 350 mesh, which this shop does not stock.
    const plan = planScreens(platesFor('grayscale', { pattern: 'stochastic', lpi: 100 }), output, profile, 1)
    expect(plan.screens[0].frame).toBe(profile.frames[0])
  })

  it('get no Min Dot warning, since the pattern ignores Min Dot', () => {
    const plan = planScreens(platesFor('grayscale', { pattern: 'stochastic', minDot: 0.01 }), output, profile, 1)
    expect(plan.screens[0].warnings).toEqual([])
  })
})
