import { SpotSettings, SeparationMode, DitherDirection } from '../../types'
import {
  DEFAULT_MOSAIC_TILE_INCHES, DEFAULT_MOSAIC_GROUT_PCT, MOSAIC_TILE_MIN_INCHES, MOSAIC_TILE_MAX_INCHES,
  MOSAIC_GROUT_MAX_PCT, tileInchesToSlider, sliderToTileInches,
} from '../../engine/mosaic'
import {
  DEFAULT_DITHER_WIDTH_INCHES, DEFAULT_DITHER_GRAIN_INCHES, DITHER_WIDTH_MIN_INCHES, DITHER_WIDTH_MAX_INCHES,
  DITHER_GRAIN_MIN_INCHES, DITHER_GRAIN_MAX_INCHES, DEFAULT_DITHER_DENSITY, DITHER_DENSITY_MIN,
} from '../../engine/edge-dither'
import { Group } from '../ui/Section'
import { SliderRow, ToggleRow, SelectRow, Note } from '../ui/rows'

interface Props {
  settings: SpotSettings
  update: (partial: Partial<SpotSettings>) => void
  onSortLightToDark: () => void
  disabled: boolean
}

const DITHER_DIRECTIONS: { value: DitherDirection; label: string }[] = [
  { value: 'both', label: 'Both ways' },
  { value: 'lightIntoDark', label: 'Light into dark' },
]

const MODES: { value: SeparationMode; label: string }[] = [
  { value: 'knockout', label: 'Knockout' },
  { value: 'buildup', label: 'Build-up (overprint)' },
]

/** Settings that apply to every plate: how the image is split, and how plate edges are treated. */
export function SeparationPanel({ settings, update, onSortLightToDark, disabled }: Props) {
  const mode = settings.separationMode ?? 'knockout'
  const isBuildup = mode === 'buildup'
  const mosaic = settings.mosaic ?? false
  const tile = settings.mosaicTileInches ?? DEFAULT_MOSAIC_TILE_INCHES
  const reach = settings.buildupReachInches ?? 0
  const trap = settings.trap ?? 0
  const dither = (settings.ditherEdges ?? false) && !mosaic

  const sepSummary = `${isBuildup ? 'Build-up' : 'Knockout'}${mosaic ? ' · Mosaic' : ''}`
  const vector = (settings.smoothFlat ?? false) && !mosaic
  const edgeSummary = `Trap ${trap}px${dither ? ' · Dither' : ''}${vector ? ' · Vector' : ''}`

  return (
    <>
      {/* Separation — how the image is split into inks */}
      <Group id="spot.separation" title="Separation" summary={sepSummary}>
        <SelectRow
          label="Mode"
          title="Knockout: each pixel is one ink (exclusive regions). Build-up: nested overprint — each tone inks its plate plus every lighter plate beneath it, printed light→dark. Build-up is registration-forgiving and best for tonal/duotone palettes."
          value={mode}
          options={MODES}
          onChange={(separationMode) => update({ separationMode })}
          disabled={disabled}
        />

        {isBuildup && (
          <div className="control-row control-row--inline">
            <small style={{ color: 'var(--text-secondary)' }}>
              {settings.manualOrder ? 'Manual layer order' : 'Auto order: light→dark'}
            </small>
            {settings.manualOrder && (
              <button className="btn--small btn--ghost" onClick={onSortLightToDark} disabled={disabled}>
                Sort light→dark
              </button>
            )}
          </div>
        )}

        {isBuildup && (
          <>
            <ToggleRow
              label="Limit overprint reach"
              title="Classic build-up prints every lighter plate under ALL darker ink. Limiting the reach extends each lighter plate only a set distance past its own region — same misregistration protection at boundaries, without flooding ink under the whole design."
              checked={reach > 0}
              onChange={(on) => update({ buildupReachInches: on ? 0.1 : 0 })}
              disabled={disabled}
            />
            {reach > 0 && (
              <SliderRow
                label="Reach"
                title="How far a lighter plate extends under darker inks beyond its own region."
                value={reach}
                min={0.02} max={0.5} step={0.01} suffix={'"'}
                onChange={(v) => update({ buildupReachInches: v })}
                disabled={disabled}
              />
            )}
          </>
        )}

        <SliderRow
          label="Despeckle"
          title={mosaic
            ? 'Not used while Mosaic is on — each tile already takes its majority color.'
            : 'Clean up the color separation — jointly tidies which color owns each pixel so layers never erode apart and leave paper showing through. Low = remove stray specks; high = smooth ragged boundaries more.'}
          value={settings.smoothing ?? 0}
          min={0} max={100} step={5} suffix="%"
          onChange={(v) => update({ smoothing: v })}
          disabled={disabled || mosaic}
          dimmed={mosaic}
        />

        <ToggleRow
          label="Mosaic"
          title="Break the separation into square tiles: each tile takes the color that covers most of it, with an optional paper gap (grout) between tiles. Applies to every plate, the underbase and key knockouts."
          checked={mosaic}
          onChange={(on) => update({ mosaic: on })}
          disabled={disabled}
        />
        {mosaic && (
          <>
            <SliderRow
              label="Tile"
              title="Tile size, in inches on the print. The slider is logarithmic — most of its travel is in the fine range."
              value={tile}
              min={MOSAIC_TILE_MIN_INCHES} max={MOSAIC_TILE_MAX_INCHES} step={0.001} decimals={3} suffix={'"'}
              onChange={(v) => update({ mosaicTileInches: v })}
              slider={{
                min: 0, max: 1, step: 0.001,
                value: tileInchesToSlider(tile),
                onChange: (s) => update({ mosaicTileInches: sliderToTileInches(s) }),
              }}
              disabled={disabled}
            />
            <SliderRow
              label="Grout"
              title="Bare-paper gap between tiles, as a percentage of tile size, so it scales with the tiles. 0 = tiles touch. A background layer shows through the grout."
              value={settings.mosaicGroutPct ?? DEFAULT_MOSAIC_GROUT_PCT}
              min={0} max={MOSAIC_GROUT_MAX_PCT} step={1} suffix="%"
              onChange={(v) => update({ mosaicGroutPct: v })}
              disabled={disabled}
            />
          </>
        )}
      </Group>

      {/* Trapping & edges — global plate-rendering defaults (overridable per color) */}
      <Group id="spot.edges" title="Edges" summary={edgeSummary}>
        <SliderRow
          label="Trap"
          title="Expand each color's ink region so layers bleed into each other, hiding visible seams between halftone and flat layers. Sets the default; override per-color in each color's controls."
          value={trap}
          min={0} max={10} step={1} suffix="px"
          onChange={(v) => update({ trap: v })}
          disabled={disabled}
        />
        <ToggleRow
          label="Dither edges"
          title={mosaic
            ? 'Not used while Mosaic is on — tiles keep hard edges.'
            : 'Where two inks meet, scatter them into each other with a fine stochastic (FM) dither instead of a hard line, so they blend optically and misregistration shows as a few shifted dots rather than a gap. Edges against paper stay crisp. Usually wants little or no trap, which would fatten the dots.'}
          checked={settings.ditherEdges ?? false}
          onChange={(ditherEdges) => update({ ditherEdges })}
          disabled={disabled || mosaic}
          dimmed={mosaic}
        />
        {dither && (
          <>
            <SelectRow
              label="Direction"
              title="Both ways: each ink scatters into the other, a two-way blend. Light into dark: only the lighter ink scatters into the darker one, so light spills out as sparkle while the dark side keeps a clean edge — a shimmer."
              value={settings.ditherDirection ?? 'both'}
              options={DITHER_DIRECTIONS}
              onChange={(ditherDirection) => update({ ditherDirection })}
              disabled={disabled}
            />
            <SliderRow
              label="Width"
              title="How far the dither reaches into each ink from the boundary (into the darker ink only, for Light into dark), in inches on the print. Wider = a longer, softer blend."
              value={settings.ditherWidthInches ?? DEFAULT_DITHER_WIDTH_INCHES}
              min={DITHER_WIDTH_MIN_INCHES} max={DITHER_WIDTH_MAX_INCHES} step={0.005} decimals={3} suffix={'"'}
              onChange={(v) => update({ ditherWidthInches: v })}
              disabled={disabled}
            />
            <SliderRow
              label="Grain"
              title={'Size of each dither dot, in inches on the print. Smaller is smoother but needs a finer mesh to hold; around 0.006–0.01" suits 230–305 mesh.'}
              value={settings.ditherGrainInches ?? DEFAULT_DITHER_GRAIN_INCHES}
              min={DITHER_GRAIN_MIN_INCHES} max={DITHER_GRAIN_MAX_INCHES} step={0.001} decimals={3} suffix={'"'}
              onChange={(v) => update({ ditherGrainInches: v })}
              disabled={disabled}
            />
            <ToggleRow
              label="Round grains"
              title="Print each dither grain as a round dot instead of a square. Needs a few pixels per grain at the output DPI to show; very fine grains stay square."
              checked={settings.ditherRound ?? false}
              onChange={(ditherRound) => update({ ditherRound })}
              disabled={disabled}
            />
            <SliderRow
              label="Density"
              title="How many grains scatter. 100% = a dense fringe (half and half right at the edge). Lower = fewer, isolated grains; pair a low density with a wider Width for sparse glints that reach farther from the edge."
              value={settings.ditherDensity ?? DEFAULT_DITHER_DENSITY}
              min={DITHER_DENSITY_MIN} max={1} step={0.01} percent
              onChange={(v) => update({ ditherDensity: v })}
              disabled={disabled}
            />
          </>
        )}
        <ToggleRow
          label="Vectorize flat edges"
          title={mosaic
            ? 'Not used while Mosaic is on — tile edges are already straight.'
            : "Trace flat color plates into vector outlines so diagonal and curved edges aren't pixelated (staircased). Sets the default for all flat plates; override per-color in each color's controls (e.g. leave fine line/hatch art crisp). Halftone plates are unaffected. With Dither edges on, the clean edge is traced and the dither grains are added on top."}
          checked={settings.smoothFlat ?? false}
          onChange={(smoothFlat) => update({ smoothFlat })}
          disabled={disabled || mosaic}
          dimmed={mosaic}
        />
        {vector && (
          <SliderRow
            label="Rounding"
            title="How much the traced outlines are rounded. 0 = straight/angular (just de-staircased); higher rounds corners and curves more."
            value={settings.smoothFlatStrength ?? 50}
            min={0} max={100} step={1}
            onChange={(v) => update({ smoothFlatStrength: v })}
            disabled={disabled}
          />
        )}
        <Note>These are defaults for every plate. Each ink can override trap and vectorizing in its own row.</Note>
      </Group>
    </>
  )
}
