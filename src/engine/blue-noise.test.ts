import { describe, expect, it } from 'vitest'
import { BLUE_NOISE_N, blueNoiseAt, blueNoiseTile } from './blue-noise'

describe('blue-noise tile', () => {
  const N = BLUE_NOISE_N
  const t = blueNoiseTile()

  it('holds every threshold level exactly once', () => {
    expect(t.length).toBe(N * N)
    const sorted = Array.from(t).sort((a, b) => a - b)
    sorted.forEach((v, i) => expect(v).toBeCloseTo((i + 0.5) / (N * N), 6))
  })

  it('spreads sparse dots apart (blue noise, not white noise)', () => {
    // At 10% coverage white noise has ~57% of dots touching a neighbour;
    // a void-and-cluster tile keeps them apart.
    const on = (x: number, y: number) => blueNoiseAt(x, y) < 0.1
    let pts = 0, touching = 0
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if (!on(x, y)) continue
      pts++
      let near = false
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if ((dx || dy) && on(x + dx, y + dy)) near = true
      }
      if (near) touching++
    }
    expect(touching / pts).toBeLessThan(0.05)
  })

  it('wraps seamlessly for any coordinate', () => {
    expect(blueNoiseAt(3, 5)).toBe(blueNoiseAt(3 + N, 5 - N))
    expect(blueNoiseAt(-1, -1)).toBe(blueNoiseAt(N - 1, N - 1))
  })
})
