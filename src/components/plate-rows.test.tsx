import { describe, it, expect, vi } from 'vitest'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CmykPlates } from './CmykPlates'
import { InkRow } from './spot/InkRow'
import { KeyRow } from './spot/KeyRow'
import { DEFAULT_CMYK_SETTINGS, DEFAULT_KEY_PLATE, SpotColor } from '../types'

// Rows start collapsed and there is no DOM here to click them open, so stand
// in a shell that always shows its badge and body.
vi.mock('./spot/PlateRowShell', () => ({
  PlateRowShell: ({ badge, children }: { badge?: ReactNode; children?: ReactNode }) => <div>{badge}{children}</div>,
}))

const noop = () => {}
const ink: SpotColor = {
  id: 'a', name: 'Red', hex: '#ff0000', lab: [53, 80, 67], enabled: true,
  renderMode: 'halftone', lpi: 55, angle: 45, threshold: 0.5,
}
const editing = { isEditing: false, onToggleEdit: noop, hasEdits: false, onClearEdits: noop, editsStale: false }

const rows: Record<string, (stochastic: boolean) => ReactNode> = {
  CMYK: (stochastic) => (
    <CmykPlates settings={DEFAULT_CMYK_SETTINGS} onChange={noop} stochastic={stochastic} disabled={false} />
  ),
  ink: (stochastic) => (
    <InkRow
      color={ink} index={0} stochastic={stochastic} disabled={false} globalTrap={0} globalSmooth={false}
      allColors={[ink]} mergeOptions={[]} keyEnabled={false} keyStrokeEnabled={false}
      onChange={noop} onRemove={noop} onGripDown={noop} isDropTarget={false} isDragging={false} {...editing}
    />
  ),
  key: (stochastic) => (
    <KeyRow
      keySettings={DEFAULT_KEY_PLATE} onChange={noop} stochastic={stochastic} colors={[ink]} mergeOptions={[]}
      hasTransparency={false} disabled={false} {...editing}
    />
  ),
}

/** Screen controls and readouts: the slider labels, or a "15° · 55 LPI" badge. */
const screenText = (html: string) => html.match(/>(LPI|Angle)<|\d+° · \d+ LPI/g) ?? []

describe('plate rows', () => {
  it.each(Object.keys(rows))('%s: LPI and Angle show for a pattern that uses them', (name) => {
    const found = screenText(renderToStaticMarkup(rows[name](false)))
    expect(found).toContain('>LPI<')
    expect(found).toContain('>Angle<')
  })

  it.each(Object.keys(rows))('%s: LPI and Angle are hidden under Stochastic', (name) => {
    expect(screenText(renderToStaticMarkup(rows[name](true)))).toEqual([])
  })

  it('key: Min Dot and Max Dot show only for a pattern that uses them', () => {
    const dotLimits = (stochastic: boolean) =>
      renderToStaticMarkup(rows.key(stochastic)).match(/>(Min|Max) Dot</g) ?? []
    expect(dotLimits(false)).toEqual(['>Min Dot<', '>Max Dot<'])
    expect(dotLimits(true)).toEqual([])
  })
})
