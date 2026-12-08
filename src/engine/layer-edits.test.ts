import { describe, it, expect } from 'vitest'
import { dimsForTransformKey, migrateLegacyEditKeys, activeEditMasks, EditMasks } from './layer-edits'
import { ImageTransformSettings } from '../types'

const t = (over: Partial<ImageTransformSettings>) =>
  ({ rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...over }) as ImageTransformSettings

describe('dimsForTransformKey', () => {
  it('matches crop rounding', () => {
    expect(dimsForTransformKey(768, 1024, '0|0.17743632371154783|0|0.1147183640170612|0.06726236830697171'))
      .toEqual({ width: 632, height: 838 })
    expect(dimsForTransformKey(768, 1024, '0|0|0|0|0')).toEqual({ width: 768, height: 1024 })
    expect(dimsForTransformKey(100, 50, '90|0|0|0|0')).toEqual({ width: 50, height: 100 })
  })
})

describe('migrateLegacyEditKeys', () => {
  // Real case: one mask painted at a tight crop (stamped), a later one painted uncropped.
  const legacy = '0|0.17743632371154783|0|0.1147183640170612|0.06726236830697171'
  const current = '0|0|0|0|0.0770969148780151'
  it('keeps the legacy stamp only for masks that fit it', () => {
    const keys = migrateLegacyEditKeys(
      [{ id: 'a', width: 632, height: 838 }, { id: 'b', width: 768, height: 1024 }, { id: 'c', width: 768, height: 945 }],
      legacy, 768, 1024, current)
    expect(keys).toEqual({ a: legacy, b: '0|0|0|0|0', c: current })
  })
  it('falls back to the legacy stamp when nothing fits', () => {
    expect(migrateLegacyEditKeys([{ id: 'x', width: 1, height: 1 }], legacy, 768, 1024, current)).toEqual({ x: legacy })
  })
})

describe('activeEditMasks', () => {
  it('filters per color by stamp', () => {
    const a = {} as HTMLCanvasElement, b = {} as HTMLCanvasElement, c = {} as HTMLCanvasElement
    const masks: EditMasks = new Map([['a', a], ['b', b], ['c', c]])
    const out = activeEditMasks(masks, { a: '0|0|0|0|0', b: '0|0.1|0|0|0' }, t({}))
    expect([...out.keys()]).toEqual(['a', 'c'])
  })
})
