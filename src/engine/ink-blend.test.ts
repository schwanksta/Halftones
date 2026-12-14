import { describe, expect, it } from 'vitest'
import { blendInk, flattenOver } from './ink-blend'

// Node test env has no ImageData.
;(globalThis as Record<string, unknown>).ImageData ??= class {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
}

const img = (pixels: number[][]) => {
  const data = new Uint8ClampedArray(pixels.flat())
  return { width: pixels.length, height: 1, data } as ImageData
}
const rgb = (im: ImageData, i: number) => Array.from(im.data.slice(i * 4, i * 4 + 3))

describe('blendInk', () => {
  const navy = [10, 85, 152, 255]
  const ink = '#60f0ff'
  const fullInk = img([[0, 0, 0, 255]])

  it('fully opaque ink covers the backdrop', () => {
    const b = img([navy])
    blendInk(b, fullInk, ink, 1)
    expect(rgb(b, 0)).toEqual([0x60, 0xf0, 0xff])
  })

  it('fully transparent ink multiplies: light cyan over navy tints it, never lightens it', () => {
    const b = img([navy])
    blendInk(b, fullInk, ink, 0)
    const [r, g, bl] = rgb(b, 0)
    expect(r).toBeLessThanOrEqual(10)
    expect(g).toBeLessThanOrEqual(85)
    expect(bl).toBeLessThanOrEqual(152)
    expect(r).toBe(Math.round(10 * 0x60 / 255))
  })

  it('half opacity lands between cover and multiply', () => {
    const cover = img([navy]); blendInk(cover, fullInk, ink, 1)
    const mult = img([navy]); blendInk(mult, fullInk, ink, 0)
    const half = img([navy]); blendInk(half, fullInk, ink, 0.5)
    for (let c = 0; c < 3; c++) {
      expect(Math.abs(rgb(half, 0)[c] - (rgb(cover, 0)[c] + rgb(mult, 0)[c]) / 2)).toBeLessThanOrEqual(1)
    }
  })

  it('leaves paper (unmasked) pixels alone and weights partial coverage', () => {
    const b = img([navy, navy])
    blendInk(b, img([[255, 255, 255, 255], [128, 128, 128, 255]]), ink, 1)
    expect(rgb(b, 0)).toEqual([10, 85, 152])
    const g = rgb(b, 1)[1]
    expect(g).toBeGreaterThan(85)
    expect(g).toBeLessThan(0xf0)
  })

  it('makes a transparent backdrop opaque where ink lands', () => {
    const b = img([[0, 0, 0, 0]])
    blendInk(b, fullInk, ink, 1)
    expect(b.data[3]).toBe(255)
  })
})

describe('flattenOver', () => {
  const paper = [255, 255, 255, 255]
  it('blends onto a transparent layer over the backdrop, and leaves untouched pixels transparent', () => {
    const layer = img([[0, 0, 0, 0], [0, 0, 0, 0]])
    const f = flattenOver(layer, img([paper, paper]))
    blendInk(f.composite, img([[0, 0, 0, 255], [255, 255, 255, 255]]), '#808080', 0)
    const out = f.restore()
    // Ink landed on paper: multiply by mid-grey.
    expect(Array.from(out.data.slice(0, 4))).toEqual([128, 128, 128, 255])
    // No ink: still transparent, so the backdrop keeps showing through.
    expect(out.data[7]).toBe(0)
  })

  it('blends over ink already printed on the layer', () => {
    const f = flattenOver(img([[100, 100, 100, 255]]), img([paper]))
    blendInk(f.composite, img([[0, 0, 0, 255]]), '#ffffff', 0)
    // A transparent white ink changes nothing.
    expect(Array.from(f.restore().data)).toEqual([100, 100, 100, 255])
    const g = flattenOver(img([[100, 100, 100, 255]]), img([paper]))
    blendInk(g.composite, img([[0, 0, 0, 255]]), '#000000', 1)
    expect(Array.from(g.restore().data)).toEqual([0, 0, 0, 255])
  })
})
