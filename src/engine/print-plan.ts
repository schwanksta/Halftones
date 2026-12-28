/**
 * Print Plan — recommends how many screens, which frame size, and which mesh
 * count per plate for the current job, given the shop's screen inventory.
 *
 * Pure / framework-free: the UI passes in the current settings and shop profile
 * and renders the returned PrintPlan. Nothing here touches the DOM.
 */

import {
  ColorMode, HalftoneSettings, SpotSettings, CMYKSettings, MaskSettings,
  OutputSettings, ShopFrame, ShopProfile, resolveMargins,
} from '../types'
import { resolveMergeTarget, resolveMergeChains } from './spot-separation'

/** 'stochastic' = an FM-screened plate: one dot per output pixel, so no LPI or Min Dot. */
export type PlateKind = 'halftone' | 'stochastic' | 'flat' | 'underbase' | 'stroke'

export interface Plate {
  name: string
  kind: PlateKind
  /** Lines-per-inch for halftone plates (undefined for every other kind). */
  lpi?: number
  /** Minimum dot fraction (0–1) for halftone plates, used for the mesh hold-check. */
  minDot?: number
}

/** One physical screen: 1 plate normally, or 2–4 when ganging. */
export interface ScreenPlan {
  plates: Plate[]
  frame: ShopFrame | null
  /** One mesh for the whole screen (finest its plates need, so all hold). */
  mesh: number
  /** How many images the screen carries (1, or 2–4 when ganged). */
  nUp: number
  warnings: string[]
}

export interface PrintPlan {
  plateCount: number
  screenCount: number
  screens: ScreenPlan[]
  notes: string[]
}

// ── Mesh selection ──────────────────────────────────────────────────────────

const MESH_TARGET_FACTOR = 4.5   // ideal mesh ≈ LPI × this
const MESH_MIN_FACTOR = 3.5      // never coarser than LPI × this for a halftone

/** Roughly the finest dot a mesh can hold, as a fraction (0–1). */
function holdableMinDot(mesh: number): number {
  if (mesh >= 305) return 0.05
  if (mesh >= 230) return 0.08
  if (mesh >= 195) return 0.10
  if (mesh >= 156) return 0.12
  return 0.15
}

function nearest(target: number, options: number[]): number {
  return options.reduce((best, m) => (Math.abs(m - target) < Math.abs(best - target) ? m : best), options[0])
}

/** Suggested mesh for a plate, chosen from the meshes stocked on its frame. */
export function suggestMesh(plate: Plate, meshes: number[]): number {
  const sorted = [...meshes].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  if (plate.kind === 'underbase') return sorted[0]          // lowest = heaviest deposit
  if (plate.kind === 'flat' || plate.kind === 'stroke') return nearest(230, sorted)  // solid coverage
  if (plate.kind === 'stochastic') return sorted[sorted.length - 1]  // tiny dots: finest available
  // halftone: aim for ~4.5× LPI, but never coarser than 3.5×
  const lpi = plate.lpi ?? 55
  let m = nearest(lpi * MESH_TARGET_FACTOR, sorted)
  if (m < lpi * MESH_MIN_FACTOR) {
    const finer = sorted.find((x) => x >= lpi * MESH_MIN_FACTOR)
    if (finer) m = finer
  }
  return m
}

// ── Plate derivation ────────────────────────────────────────────────────────

/**
 * Derive the list of physical plates (= screens) the current settings produce —
 * mirrors what the export paths emit, so the count matches what you'd burn.
 */
export function derivePlates(
  colorMode: ColorMode,
  halftone: HalftoneSettings,
  spot: SpotSettings,
  cmyk: CMYKSettings,
  mask: MaskSettings,
): Plate[] {
  const plates: Plate[] = []
  // The pattern is global, so Stochastic applies to every screened plate.
  const screened = (name: string, lpi: number, minDot: number): Plate =>
    halftone.pattern === 'stochastic'
      ? { name, kind: 'stochastic' }
      : { name, kind: 'halftone', lpi, minDot }

  if (colorMode === 'grayscale') {
    plates.push(screened('Image', halftone.lpi, halftone.minDot))
    return plates
  }

  if (colorMode === 'cmyk') {
    const names: Record<'c' | 'm' | 'y' | 'k', string> = { c: 'Cyan', m: 'Magenta', y: 'Yellow', k: 'Black' }
    ;(['c', 'm', 'y', 'k'] as const).forEach((ch) => {
      if (cmyk[ch].enabled) {
        plates.push(screened(names[ch], cmyk[ch].lpi, halftone.minDot))
      }
    })
    return plates
  }

  // spot
  if (spot.underbase?.enabled) plates.push({ name: 'Underbase', kind: 'underbase' })
  const chains = resolveMergeChains(spot.colors)
  for (const c of spot.colors) {
    if (!c.enabled) continue
    if (chains.has(c.id)) continue
    const flat = c.renderMode === 'flat'
    plates.push(flat
      ? { name: c.name, kind: 'flat' }
      : screened(c.name, c.lpi, halftone.minDot))
  }
  if (spot.key?.enabled) {
    // A key merged into another color is NOT its own screen.
    const merged = resolveMergeTarget(spot.colors, spot.key)
    if (!merged) plates.push(screened('Key', spot.key.lpi, spot.key.minDot))
  }
  if (mask?.enabled && mask?.strokeEnabled) plates.push({ name: 'Mask stroke', kind: 'stroke' })

  return plates
}

// ── Frame fit ───────────────────────────────────────────────────────────────

const frameArea = (f: ShopFrame) => f.widthIn * f.heightIn
const maxMesh = (f: ShopFrame) => (f.meshes.length ? Math.max(...f.meshes) : 0)

/** Usable image area (inches) after clearance on every side. */
function usable(f: ShopFrame, clearance: number): { short: number; long: number } {
  const short = Math.max(0, Math.min(f.widthIn, f.heightIn) - 2 * clearance)
  const long = Math.max(0, Math.max(f.widthIn, f.heightIn) - 2 * clearance)
  return { short, long }
}

/** Does a w×h print fit in a usable area, trying both orientations? */
function fitsRect(w: number, h: number, uShort: number, uLong: number): boolean {
  return (w <= uLong && h <= uShort) || (w <= uShort && h <= uLong)
}

/** Can this frame hold a fine-enough mesh for every halftone plate (LPI × 3.5)? */
function meshCapable(f: ShopFrame, plates: Plate[]): boolean {
  const need = plates
    .filter((p) => p.kind === 'halftone')
    .reduce((mx, p) => Math.max(mx, (p.lpi ?? 55) * MESH_MIN_FACTOR), 0)
  return maxMesh(f) >= need
}

const GANG_GAP_IN = 1.5

/**
 * Can n copies of a pw×ph film fit on the frame, laid out in any cols×rows
 * grid (cols·rows ≥ n) with a gap between images, in either orientation?
 */
export function fitsNUp(f: ShopFrame, pw: number, ph: number, clr: number, n: number): boolean {
  const u = usable(f, clr)
  if (n <= 1) return fitsRect(pw, ph, u.short, u.long)
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    for (const [w, h] of [[pw, ph], [ph, pw]]) {
      const gw = cols * w + (cols - 1) * GANG_GAP_IN
      const gh = rows * h + (rows - 1) * GANG_GAP_IN
      if (fitsRect(gw, gh, u.short, u.long)) return true
    }
  }
  return false
}

/** The mesh a plate ideally wants (before snapping to a frame's stock). */
function idealMesh(p: Plate): number {
  if (p.kind === 'underbase') return 110
  if (p.kind === 'halftone') return (p.lpi ?? 55) * MESH_TARGET_FACTOR
  return 230
}

/** Build a screen for the given plates (1, or 2–4 when ganged). */
function buildScreen(
  sp: Plate[], frames: ShopFrame[], pw: number, ph: number, clr: number,
): ScreenPlan {
  const nUp = sp.length
  const frame = frames.find((f) => fitsNUp(f, pw, ph, clr, nUp) && meshCapable(f, sp)) ?? null
  const meshFrame = frame ?? frames[frames.length - 1] ?? null
  // One mesh per screen = the finest any of its plates needs, so all hold.
  const mesh = meshFrame ? sp.reduce((mx, p) => Math.max(mx, suggestMesh(p, meshFrame.meshes)), 0) : 0

  const warnings: string[] = []
  for (const p of sp) {
    if (p.kind === 'halftone' && p.minDot != null && mesh > 0) {
      const floor = holdableMinDot(mesh)
      if (p.minDot < floor) {
        warnings.push(`${p.name}: Min Dot ${Math.round(p.minDot * 100)}% may not hold on ${mesh} — raise to ~${Math.round(floor * 100)}%`)
      }
    }
  }
  if (sp.length > 1) {
    const ideals = sp.map(idealMesh)
    if (Math.max(...ideals) / Math.min(...ideals) >= 1.6) {
      warnings.push(`${sp.map((p) => p.name).join(' + ')} want different mesh — sharing ${mesh} is a compromise`)
    }
  }
  if (!frame) {
    warnings.push(nUp > 1
      ? `No screen fits ${nUp} images — gang fewer plates or size up`
      : 'Larger than any configured screen — size up or reduce output')
  }
  return { plates: sp, frame, mesh, nUp, warnings }
}

export function planScreens(
  plates: Plate[], output: OutputSettings, profile: ShopProfile,
  /** Plates per screen: 1 = no ganging, 2–4 = gang that many. */
  perScreen: number,
): PrintPlan {
  const n = Math.max(1, Math.min(4, Math.round(perScreen)))
  // The screen must hold the whole film positive — image + margins + the
  // crop/registration-mark strip — i.e. the full output page (the same total
  // shown as "Output: W × H" in the Output panel), not just the image.
  const m = resolveMargins(output)
  const showM = output.showMargin !== false
  const cropIn = output.cropMarks !== false ? 0.5 : 0
  const pw = output.widthInches + (showM ? m.left + m.right : 0) + 2 * cropIn
  const ph = output.heightInches + (showM ? m.top + m.bottom : 0) + 2 * cropIn
  const clr = profile.edgeClearanceIn
  const frames = [...profile.frames].sort((a, b) => frameArea(a) - frameArea(b))

  const screens: ScreenPlan[] = []

  if (n === 1) {
    for (const p of plates) screens.push(buildScreen([p], frames, pw, ph, clr))
  } else {
    // Underbase / mask-stroke get their own screens (special ink & mesh).
    const isSolo = (p: Plate) => p.kind === 'underbase' || p.kind === 'stroke'
    const gangable = plates.filter((p) => !isSolo(p))
    const S = Math.ceil(gangable.length / n)
    // Underbase first (prints first).
    for (const p of plates.filter((p) => p.kind === 'underbase')) {
      screens.push(buildScreen([p], frames, pw, ph, clr))
    }
    // Screen k carries plates k, k+S, k+2S… so consecutive colors land on
    // different screens and each screen rests between its runs.
    for (let k = 0; k < S; k++) {
      const group: Plate[] = []
      for (let j = 0; j < n; j++) if (gangable[k + j * S]) group.push(gangable[k + j * S])
      screens.push(buildScreen(group, frames, pw, ph, clr))
    }
    for (const p of plates.filter((p) => p.kind === 'stroke')) {
      screens.push(buildScreen([p], frames, pw, ph, clr))
    }
  }

  const notes: string[] = []
  if (frames.length === 0) notes.push('No screens configured — add your frame sizes below.')

  return { plateCount: plates.length, screenCount: screens.length, screens, notes }
}
