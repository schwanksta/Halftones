/**
 * Ink opacity for the on-screen preview and the color proof.
 *
 * Screen ink is part opaque pigment (covers what's below) and part
 * transparent (filters what's below like stained glass). With opacity o and
 * ink color c, an inked pixel over backdrop B becomes
 *
 *     o·c + (1 − o)·(c·B)        (per channel, 0–1)
 *
 * — at o = 1 a plain cover, at o = 0 a pure multiply. The plate's coverage a
 * (0–1, from its black-on-white mask) weights that against the untouched
 * backdrop, so anti-aliased edges blend smoothly. A rough guide only: real
 * pigments don't multiply exactly, so the number is calibrated by eye
 * against a printed swatch.
 */

/**
 * Blend an ink into `backdrop` in place. `mask` is the plate, black-on-white
 * (0 = full ink), same size as the backdrop. Backdrop alpha is left alone
 * except where ink lands, which becomes opaque.
 */
export function blendInk(backdrop: ImageData, mask: ImageData, hex: string, opacity: number): void {
  const cr = parseInt(hex.slice(1, 3), 16) / 255
  const cg = parseInt(hex.slice(3, 5), 16) / 255
  const cb = parseInt(hex.slice(5, 7), 16) / 255
  const o = Math.min(1, Math.max(0, opacity))
  const t = 1 - o
  const d = backdrop.data, m = mask.data
  for (let p = 0; p < d.length; p += 4) {
    const a = (255 - m[p]) / 255
    if (a <= 0) continue
    // ink over B: o·c·255 + t·c·B  (B in 0–255)
    d[p]     += a * (o * cr * 255 + t * cr * d[p]     - d[p])
    d[p + 1] += a * (o * cg * 255 + t * cg * d[p + 1] - d[p + 1])
    d[p + 2] += a * (o * cb * 255 + t * cb * d[p + 2] - d[p + 2])
    d[p + 3] = Math.max(d[p + 3], Math.round(a * 255))
  }
}

/** Effective opacity of an ink (absent = fully opaque, as in older files). */
export function inkOpacity(color: { opacity?: number }): number {
  return color.opacity ?? 1
}

/**
 * `layer` flattened over `backdrop` (same size) for blending, plus a way back:
 * restore() returns the blended pixels as a layer again — opaque where the
 * layer or the new ink covers, untouched (transparent) elsewhere.
 */
export function flattenOver(layer: ImageData, backdrop: ImageData): { composite: ImageData; restore: () => ImageData } {
  const L = layer.data, B = backdrop.data
  const composite = new ImageData(new Uint8ClampedArray(L.length), layer.width, layer.height)
  const C = composite.data
  for (let p = 0; p < L.length; p += 4) {
    const a = L[p + 3] / 255
    C[p]     = L[p]     * a + B[p]     * (1 - a)
    C[p + 1] = L[p + 1] * a + B[p + 1] * (1 - a)
    C[p + 2] = L[p + 2] * a + B[p + 2] * (1 - a)
    // Alpha = the layer's own; blendInk raises it where ink lands.
    C[p + 3] = L[p + 3]
  }
  return {
    composite,
    restore: () => {
      const out = new ImageData(new Uint8ClampedArray(C.length), layer.width, layer.height)
      const O = out.data
      for (let p = 0; p < C.length; p += 4) {
        // Untouched and not fully opaque: keep the layer pixel as it was (its
        // flattened color would count the backdrop twice).
        if (L[p + 3] < 255 && C[p + 3] <= L[p + 3]) { O[p] = L[p]; O[p + 1] = L[p + 1]; O[p + 2] = L[p + 2]; O[p + 3] = L[p + 3]; continue }
        // Opaque already, or ink landed here: the blended color includes the backdrop.
        O[p] = C[p]; O[p + 1] = C[p + 1]; O[p + 2] = C[p + 2]; O[p + 3] = 255
      }
      return out
    },
  }
}
