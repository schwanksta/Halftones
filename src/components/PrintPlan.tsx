import { useState, useEffect, useMemo } from 'react'
import {
  HalftoneSettings, SpotSettings, CMYKSettings, MaskSettings, OutputSettings,
  ShopProfile, ShopFrame, DEFAULT_SHOP_PROFILE,
} from '../types'
import { platform } from '../platform'
import { derivePlates, planScreens } from '../engine/print-plan'
import { ToggleRow, Note } from './ui/rows'
import { Segmented } from './ui/Segmented'

interface Props {
  halftoneSettings: HalftoneSettings
  spotSettings: SpotSettings
  cmykSettings: CMYKSettings
  outputSettings: OutputSettings
  maskSettings: MaskSettings
  disabled: boolean
}

const fmtIn = (n: number) => String(Math.round(n * 100) / 100)

export function PrintPlan({
  halftoneSettings, spotSettings, cmykSettings, outputSettings, maskSettings, disabled,
}: Props) {
  const [profile, setProfile] = useState<ShopProfile>(DEFAULT_SHOP_PROFILE)
  const [editing, setEditing] = useState(false)
  // Per-frame mesh text drafts so the comma list can be typed freely.
  const [meshDrafts, setMeshDrafts] = useState<string[]>(() => DEFAULT_SHOP_PROFILE.frames.map(f => f.meshes.join(', ')))

  // Load persisted profile once on mount.
  useEffect(() => {
    let cancelled = false
    platform.getShopProfile().then((p) => {
      if (cancelled || !p) return
      setProfile(p)
      setMeshDrafts(p.frames.map(f => f.meshes.join(', ')))
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  // Persist + update state together.
  const update = (next: ShopProfile) => {
    setProfile(next)
    platform.setShopProfile(next).catch(() => {})
  }

  const plan = useMemo(() => {
    const plates = derivePlates(halftoneSettings.colorMode, halftoneSettings, spotSettings, cmykSettings, maskSettings)
    return planScreens(plates, outputSettings, profile, profile.gangPerScreen ? (profile.gangCount ?? 2) : 1)
  }, [halftoneSettings, spotSettings, cmykSettings, maskSettings, outputSettings, profile])

  // ── Editor mutations ──────────────────────────────────────────────────────
  const setFrame = (i: number, patch: Partial<ShopFrame>) => {
    const frames = profile.frames.map((f, idx) => (idx === i ? { ...f, ...patch } : f))
    update({ ...profile, frames })
  }
  const commitMesh = (i: number, text: string) => {
    const meshes = text.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n > 0)
    setFrame(i, { meshes })
    setMeshDrafts(d => d.map((t, idx) => (idx === i ? meshes.join(', ') : t)))
  }
  const addFrame = () => {
    update({ ...profile, frames: [...profile.frames, { widthIn: 20, heightIn: 24, meshes: [110, 156, 230] }] })
    setMeshDrafts(d => [...d, '110, 156, 230'])
  }
  const removeFrame = (i: number) => {
    update({ ...profile, frames: profile.frames.filter((_, idx) => idx !== i) })
    setMeshDrafts(d => d.filter((_, idx) => idx !== i))
  }

  return (
    <>
      <ToggleRow
        label="Gang plates per screen"
        title="Burn several different plates on one screen to cut the screen count. Plates are spread so consecutive print colors are on different screens (1&3 on one, 2&4 on another) — each screen rests between runs. Underbase / mask-stroke stay on their own screens."
        checked={profile.gangPerScreen ?? false}
        onChange={(gangPerScreen) => update({ ...profile, gangPerScreen })}
        disabled={disabled}
      />
      {profile.gangPerScreen && (
        <div className="control-row control-row--inline">
          <span className="control-row__label">Plates per screen</span>
          <Segmented
            size="sm"
            fill={false}
            options={[2, 3, 4].map((v) => ({ value: v as 2 | 3 | 4, label: String(v) }))}
            value={profile.gangCount ?? 2}
            onChange={(gangCount) => update({ ...profile, gangCount })}
            disabled={disabled}
          />
        </div>
      )}

      {disabled ? (
        <Note>Load an image to see the recommended screens and mesh.</Note>
      ) : (
        <>
          <div style={{ fontSize: 12, margin: '4px 0' }}>
            <strong>{plan.screenCount}</strong> screen{plan.screenCount === 1 ? '' : 's'}
            {plan.screenCount !== plan.plateCount && (
              <span style={{ color: 'var(--text-secondary)' }}> · {plan.plateCount} plates ganged</span>
            )}
          </div>

          {plan.screens.map((sc, i) => (
            <div key={i} style={{ fontSize: 11, lineHeight: 1.4, marginBottom: sc.warnings.length ? 3 : 0 }}>
              <div className="control-row control-row--inline" style={{ marginBottom: 2 }}>
                <span style={{ color: 'var(--text-secondary)', justifyContent: 'flex-start', gap: 4 }}>
                  {sc.plates.map((p) => p.name).join(' + ')}
                  {sc.plates.length === 1 && sc.plates[0].kind === 'halftone' && sc.plates[0].lpi != null && (
                    <span style={{ opacity: 0.6 }}> · {sc.plates[0].lpi} LPI</span>
                  )}
                </span>
                <strong style={{ whiteSpace: 'nowrap' }}>
                  {sc.frame ? `${fmtIn(sc.frame.widthIn)}×${fmtIn(sc.frame.heightIn)}″ · ` : ''}
                  {sc.mesh ? `${sc.mesh}` : '—'}
                </strong>
              </div>
              {sc.warnings.map((w, j) => (
                <div key={j} style={{ color: 'var(--warning, #d99a2b)', fontSize: 10, paddingLeft: 2 }}>⚠ {w}</div>
              ))}
            </div>
          ))}

          {plan.notes.map((n, i) => (
            <div key={i} style={{ fontSize: 10, color: 'var(--warning, #d99a2b)', marginTop: 4 }}>⚠ {n}</div>
          ))}
        </>
      )}

      <div className="plate-row__footer" style={{ marginTop: 8 }}>
        <button className="btn--small btn--ghost" onClick={() => setEditing(e => !e)}>
          {editing ? 'Done' : 'Edit screens…'}
        </button>
      </div>

      {editing && (
        <div>
          <div style={{ fontSize: 10, color: 'var(--text-secondary)', marginBottom: 4 }}>
            Your screens — size (in) and the mesh counts each comes in:
          </div>
          {profile.frames.map((f, i) => (
            <div key={i} style={{ display: 'flex', gap: 4, alignItems: 'center', marginBottom: 4 }}>
              <input type="number" min={1} max={60} step={1} value={f.widthIn}
                onChange={(e) => setFrame(i, { widthIn: Number(e.target.value) })}
                style={{ width: 38 }} title="Width (in)" />
              <span style={{ fontSize: 11, opacity: 0.6 }}>×</span>
              <input type="number" min={1} max={60} step={1} value={f.heightIn}
                onChange={(e) => setFrame(i, { heightIn: Number(e.target.value) })}
                style={{ width: 38 }} title="Height (in)" />
              <input type="text" value={meshDrafts[i] ?? ''}
                onChange={(e) => setMeshDrafts(d => d.map((t, idx) => (idx === i ? e.target.value : t)))}
                onBlur={(e) => commitMesh(i, e.target.value)}
                placeholder="110, 156, 230"
                style={{ flex: 1, minWidth: 0 }} title="Mesh counts (comma-separated)" />
              <button className="btn--icon" onClick={() => removeFrame(i)} title="Remove">×</button>
            </div>
          ))}
          <button className="btn--small" onClick={addFrame} style={{ marginBottom: 6 }}>
            + Add frame
          </button>
          <label className="control-row control-row--inline" title="Rails + squeegee/flood buffer reserved on each side. Usable image area ≈ frame − 2× this.">
            <span className="control-row__label">Edge clearance (in)</span>
            <input type="number" min={0} max={8} step={0.25} value={profile.edgeClearanceIn}
              onChange={(e) => { const v = parseFloat(e.target.value); if (!isNaN(v)) update({ ...profile, edgeClearanceIn: Math.max(0, v) }) }}
              style={{ width: 60 }} />
          </label>
        </div>
      )}
    </>
  )
}
