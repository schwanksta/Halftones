import { beforeAll, describe, expect, it } from 'vitest'
import { buildSpotChannels, type SpotLabelData } from './spot-separation'

beforeAll(() => {
  // Node test env has no ImageData; buildSpotChannels only needs the container.
  if (!('ImageData' in globalThis)) {
    ;(globalThis as Record<string, unknown>).ImageData = class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    }
  }
})

/** One row: label 0 = a light ink (tone 200 ≈ L*78), label 1 = a dark ink (tone 40), -1 = paper. */
function row(): SpotLabelData {
  const labels = Int32Array.from([0, 0, 1, 1, -1])
  const values = Uint8ClampedArray.from([200, 220, 40, 30, 255])
  return {
    width: 5, height: 1, labels, values,
    labColorIds: ['light', 'dark'], labColorL: [78, 15],
    backgroundChannels: new Map(),
  }
}

const plate = (ch: Map<string, ImageData>, id: string) =>
  Array.from({ length: 5 }, (_, i) => ch.get(id)!.data[i * 4])

describe('buildSpotChannels — knockout', () => {
  it('prints a flat plate solid wherever its ink owns the pixel, however light', () => {
    const ch = buildSpotChannels(row(), 0, 'knockout')
    expect(plate(ch, 'light')).toEqual([0, 0, 255, 255, 255])
    expect(plate(ch, 'dark')).toEqual([255, 255, 0, 0, 255])
  })

  it('keeps the tone on halftone plates so they can be screened', () => {
    const ch = buildSpotChannels(row(), 0, 'knockout', 0, new Set(['light']))
    expect(plate(ch, 'light')).toEqual([200, 220, 255, 255, 255])
    expect(plate(ch, 'dark')).toEqual([255, 255, 0, 0, 255])
  })

  it('matches build-up for flat plates on the darkest ink', () => {
    const ko = buildSpotChannels(row(), 0, 'knockout')
    const bu = buildSpotChannels(row(), 0, 'buildup')
    expect(plate(ko, 'dark')).toEqual(plate(bu, 'dark'))
  })
})
