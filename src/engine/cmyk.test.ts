import { describe, expect, it } from 'vitest'
import { DEFAULT_CMYK_SETTINGS } from '../types'
import { hasMixedLpi, setAllLpi } from './cmyk'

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
