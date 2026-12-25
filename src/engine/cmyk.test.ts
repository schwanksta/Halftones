import { describe, expect, it } from 'vitest'
import { DEFAULT_CMYK_SETTINGS, DEFAULT_HALFTONE_SETTINGS, PatternType } from '../types'
import { blueNoiseTile, BLUE_NOISE_N } from './blue-noise'
import { cmykPlate, hasMixedLpi, PLATE_NOISE_OFFSET, separateChannels, setAllLpi } from './cmyk'

// Node has no ImageData; the separation only needs its shape.
globalThis.ImageData ??= class {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
} as unknown as typeof ImageData

describe('global CMYK LPI', () => {
  it('sets every channel, on or off, and leaves angle and enabled alone', () => {
    const before = { ...DEFAULT_CMYK_SETTINGS, y: { angle: 0, lpi: 30, enabled: false } }
    const after = setAllLpi(before, 42)
    for (const ch of ['c', 'm', 'y', 'k'] as const) {
      expect(after[ch]).toEqual({ ...before[ch], lpi: 42 })
    }
    expect(before.y.lpi).toBe(30)
  })

  it('reports when channels differ', () => {
    expect(hasMixedLpi(DEFAULT_CMYK_SETTINGS)).toBe(false)
    const mixed = { ...DEFAULT_CMYK_SETTINGS, y: { ...DEFAULT_CMYK_SETTINGS.y, lpi: 30 } }
    expect(hasMixedLpi(mixed)).toBe(true)
    expect(hasMixedLpi(setAllLpi(mixed, 55))).toBe(false)
  })
})

describe('CMYK plates', () => {
  it('prints nothing where the source is transparent, and fades with alpha', () => {
    const src = new ImageData(new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 128, 0, 0, 0, 255]), 3, 1)
    const ch = separateChannels(src)
    for (const k of ['c', 'm', 'y', 'k'] as const) expect(ch[k].data[0]).toBe(255)
    expect(ch.k.data[4]).toBeGreaterThan(120)
    expect(ch.k.data[4]).toBeLessThan(135)
    expect(ch.k.data[8]).toBe(0)
  })

  it('keeps hex plates apart: the hex lattice repeats every 60°, not 90°', () => {
    const angles = (pattern: PatternType) => (['c', 'm', 'k'] as const).map((ch) =>
      cmykPlate({ ...DEFAULT_HALFTONE_SETTINGS, pattern }, DEFAULT_CMYK_SETTINGS, ch).settings.angle)
    expect(angles('dot')).toEqual([15, 75, 45])
    const hex = angles('hex')
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
      const d = Math.abs(hex[i] - hex[j]) % 60
      expect(Math.min(d, 60 - d)).toBeGreaterThanOrEqual(19.9)
    }
  })

  it('gives each stochastic plate its own part of the noise tile', () => {
    const chans = ['c', 'm', 'y', 'k'] as const
    const tile = blueNoiseTile(), N = BLUE_NOISE_N
    for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) {
      const [ax, ay] = PLATE_NOISE_OFFSET[chans[a]], [bx, by] = PLATE_NOISE_OFFSET[chans[b]]
      let both = 0
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const at = (ox: number, oy: number) => tile[((y + oy) % N) * N + ((x + ox) % N)] < 0.4
        if (at(ax, ay) && at(bx, by)) both++
      }
      expect(both / (N * N)).toBeGreaterThan(0.13)   // independent plates: 0.4² = 0.16
      expect(both / (N * N)).toBeLessThan(0.19)
    }
  })
})
