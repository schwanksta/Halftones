/**
 * Blue-noise threshold tile for FM (stochastic) dithering.
 *
 * The tile (generated offline by scripts/gen-blue-noise.mjs with the
 * void-and-cluster algorithm) holds every rank 0..N²-1 once, arranged so
 * the pixels below any threshold are evenly spread. Dithering is then just
 * a lookup: ink where tone > threshold at (x mod N, y mod N). Each dot
 * depends only on its own position and tone — unlike error diffusion — so
 * the pattern is stable under crops/edits and identical in preview and
 * export, with no "worm" artifacts. The tile wraps seamlessly.
 */
import { BLUE_NOISE_SIZE, BLUE_NOISE_RANKS_B64 } from './blue-noise-data'

export const BLUE_NOISE_N = BLUE_NOISE_SIZE

let tile: Float32Array | null = null

/** Thresholds in (0, 1), row-major, BLUE_NOISE_N × BLUE_NOISE_N. Decoded once. */
export function blueNoiseTile(): Float32Array {
  if (tile) return tile
  const bin = atob(BLUE_NOISE_RANKS_B64)
  const n = BLUE_NOISE_N * BLUE_NOISE_N
  const t = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const rank = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)   // Uint16 LE
    t[i] = (rank + 0.5) / n
  }
  tile = t
  return t
}

/** Threshold in (0, 1) at integer position (x, y); wraps for any x, y (including negative). */
export function blueNoiseAt(x: number, y: number): number {
  const N = BLUE_NOISE_N
  const xx = ((x % N) + N) % N
  const yy = ((y % N) + N) % N
  return blueNoiseTile()[yy * N + xx]
}
