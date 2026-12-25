# Halftones — Project Guide

Browser-based halftone image processor. React + TypeScript + Vite, no backend.
Packaged as a native macOS app via Tauri 2. Default workflow is single-branch (`main`), but feature branches do get created for larger changes (e.g. `feature/separation-modes`) — check `git log main..HEAD` rather than assuming `main` is current, and merge the feature branch back to `main` before tagging a release.

Releases are **signed with a Developer ID and notarized** by `npm run tauri:release` (`scripts/release-build.sh`). The script reads everything from this Mac's login keychain: the "Developer ID Application … (DAXPV2F85V)" certificate, and a generic-password entry `halftones-notary` (account = Apple ID, password = app-specific password). Nothing secret is in the repo or `tauri.conf.json`. Plain `npm run tauri:build` still produces an **unsigned** app, fine for local testing but not for release. Notarization uploads to Apple and adds a few minutes. Verify with `spctl -a -vv -t exec <app>` → `source=Notarized Developer ID`.

**Status (Dec 11, 2026): notarization is blocked on Apple's side.** Signing works, but Apple's notarization service returns HTTP 403 "A required agreement is missing or has expired" even though the Program License Agreement is accepted (`xcrun altool --list-providers` shows team DAXPV2F85V with "Is Signup Complete: NO", no agreements). Until that's fixed, `tauri:release` fails at notarization: release with plain `npm run tauri:build` (unsigned) and keep the Gatekeeper workaround (right-click → Open, or `xattr -cr` if "damaged") in the release notes and README. v1.0.0, v1.1.0 and v1.1.1 shipped unsigned.

## Working Rules

- **Always commit when done.** After completing any task, run `npm run build` and `npm test` to verify, then `git add -A && git commit`.
- **Also run `npm run tauri:build` when done.** This produces the `.app` and `.dmg` at `src-tauri/target/release/bundle/macos/`. Takes ~50s on second+ Rust builds (just JS changed), ~2–3 min after Rust changes.
- **Before creating a GitHub release, ask the user what version number to use.** Don't infer it from prior releases.
- **Releasing, in order**: (1) if work is on a feature branch, fast-forward merge it into `main` and push; (2) bump the version in all **three** places it's duplicated — `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`; (3) `npm run build` then `npm run tauri:release` (signed + notarized; not `tauri:build`), and check `spctl -a -vv -t exec` on the `.app` — while notarization is blocked (see top), use `npm run tauri:build` instead; (4) `git tag vX.Y.Z && git push origin vX.Y.Z`; (5) `gh release create vX.Y.Z <path-to-dmg> --title ... --notes ...`.

## Quick Reference

```bash
npm run dev          # start dev server (Vite, port 5173)
npm run build        # typecheck (tsc -b) then bundle
npm test             # vitest (node env) — *.test.ts colocated with source
npm run lint         # eslint; should be clean (0 problems)
npm run tauri:dev    # boot Vite + native window (for testing Tauri features)
npm run tauri:build  # unsigned build → Halftones.app + .dmg (local testing)
npm run tauri:release # signed + notarized build for GitHub releases
```

## Architecture

```
src/
  App.tsx                     # root: state, refs, image load, auto-save
  platform/
    index.ts                  # detects Tauri vs web, exports `platform` singleton + `isTauri`
    types.ts                  # PlatformAPI interface, AllSettings, ProjectFile, MenuEvent
    platform-tauri.ts         # Tauri implementation (file I/O, dialogs, prefs, menus, window)
    platform-web.ts           # Web stubs (blob download, localStorage, no-ops)
    halftones-file.ts         # .halftones zip pack/unpack (JSZip, schemaVersion 2) + migrateProjectJson()
  types.ts                    # all interfaces, defaults, type unions
  components/
    TopBar.tsx                # project name (editable), projects dropdown, image loader
    ControlPanel.tsx          # sidebar: mode switch + Image / Screen / Plates / Print sections
    ImageSection.tsx          # rotation, crop (numeric), levels, clean-up, mask group
    ScreenSection.tsx         # pattern, LPI/angle (per-mode rules), dot shape, tone curve, invert
    CmykPlates.tsx            # CMYK plate rows: enable, angle, LPI
    PrintSection.tsx          # width/height, DPI, margins, sheet size, print plan group
    spot/
      SpotPlates.tsx          # spot Plates container: update helpers, drag-reorder state, row list
      PalettePanel.tsx        # extraction controls, seeds, extract/merge, saved palettes, add background
      PlateRowShell.tsx       # shared plate-row chrome (grip, swatch, name, badge, enable, expand)
      InkRow.tsx              # one spot ink / background layer: color, render, trap, merge, edit toggle
      UnderbaseRow.tsx        # underbase plate row (always first; dimmed when off)
      KeyRow.tsx              # key plate row (always last; dimmed when off)
      SeparationPanel.tsx     # Separation (mode, despeckle, mosaic, reach) + Edges (trap, vectorize)
      ClearEditsButton.tsx    # two-step "Clear edits" confirm
    ui/
      Section.tsx             # Section / Group collapsibles (state via ui-state.ts)
      rows.tsx                # SliderRow, ToggleRow, SelectRow, ColorRow, Note
      Segmented.tsx, Popover.tsx
      ui-state.ts             # open/closed state in localStorage['halftones_ui'] (+ ui-state.test.ts)
    CropOverlay.tsx           # on-canvas crop handles (drag edges/corners)
    PaletteBar.tsx            # saved ink palettes (save current / apply)
    MaskControls.tsx          # global layer mask body: load image/SVG, source mode, invert, stroke
    PrintPlan.tsx             # screen/frame/mesh recommendations from engine/print-plan.ts
    PreviewCanvas.tsx         # viewport canvas, zoom controls, drag-drop; renders the canvas bars
    CanvasViewBar.tsx         # floating view-only settings: CMYK channel view, ink/paper, substrate, vibrancy
    CanvasEditBar.tsx         # floating layer-edit bar: paint/erase, brush size, Done
    ExportMenu.tsx            # single Export popover: PDF (+ its options) / channel PNGs / PNG / color proof
    ImageLoader.tsx           # file picker
    EditableValue.tsx         # click-to-edit numeric readout used by sliders
    SavePromptModal.tsx, Toast.tsx
  hooks/
    useHalftonePreview.ts     # main render loop: transforms, viewport extract, halftone, compositing
    useCanvasTransform.ts     # pan/zoom viewport state (wheel, drag)
    useProjectPersistence.ts  # localStorage read/write for project snapshots
    useAppShell.ts            # Tauri menu/drop/save/open/quit handlers
    useUndoHistory.ts         # settings-snapshot undo/redo (50 deep, 600ms debounce)
    useDirtyTracking.ts       # dirty flag for unsaved-changes prompt / setDocumentEdited
  engine/
    halftone.ts               # renderHalftone() — routes to pattern renderers
    patterns.ts               # grid-based patterns: dot, line, ellipse, diamond, hex, euclidean,
                              #   crosshatch, concentric, brick, radial, radial-lines, stochastic
    stipple.ts                # Poisson-disk stipple (Bridson's algorithm, variable spacing)
    dot-shape.ts              # shapeSize() — mark size that inks a requested fraction of its cell (all renderers)
    dot-settings.ts           # applyDotSettings() — minDot/maxDot/dotGain/dotSize/gamma/shadow/highlight pipeline
    sampling.ts               # precomputeGrayscale(), sampleGray() — fast luminance sampling
    cmyk.ts                   # separateChannels(), compositeChannels(), setAllLpi() (global CMYK LPI), cmykPlate() (per-plate render options)
    transform.ts              # applyTransforms() — rotation, crop, levels
    spot-separation.ts        # separateSpotChannels(), renderFlat(), boostSaturation(), extractPalette(), darkestSpotColor()
    key-plate.ts              # buildKeyPlateCanvas(), buildExportEdgeMask() — shared by preview + both export paths
    edge.ts                   # Sobel edge mask + alpha-boundary mask for key plate stroke/outline
    layer-edits.ts            # layer edit mode: per-color paint/erase masks applied to spot label ownership
    mosaic.ts                 # applyMosaic() — quantize spot label partition to a square tile grid + grout
    edge-dither.ts            # applyEdgeDither() — FM-dither ink↔ink boundaries of the spot label partition
    blue-noise.ts             # blueNoiseTile()/blueNoiseAt() — FM threshold tile (data in blue-noise-data.ts, generated by scripts/gen-blue-noise.mjs)
    mask.ts                   # global layer mask: rasterize (SVG re-rasterized per size), overlay/stroke/cut
    vectorize.ts              # marching-squares raster → polygon tracer for smooth flat-plate edges
    print-plan.ts             # pure: derive plates + recommend screens/frames/mesh from ShopProfile
    dilate.ts                 # dilateMask() — morphological dilation for spot trap
    export.ts                 # exportPNG(), exportChannelPNGs(), exportPDF(), exportColorProof()
    png-metadata.ts           # setPngDpi() — inject pHYs chunk for DPI metadata
    webgl/                    # GL2 fast path — see "WebGL Fast Path" below
      render.ts               #   shouldUseGL(), renderHalftoneGL(), uniform uploads
      shared.glsl.ts          #   vertex shader + FRAG_PRELUDE (applyDotSettings, sampleLum in GLSL)
      patterns/*.ts           #   one fragment shader per GL pattern
      context.ts, program.ts, quad.ts, texture.ts  # GL context cache, shader compile, fullscreen tri, uploads
```

## Tauri — Key Facts

### Platform Abstraction
- `src/platform/index.ts` detects `'__TAURI_INTERNALS__' in window` and exports the right impl
- `platform-web.ts` stubs keep `npm run dev` (browser) working unchanged
- All file I/O, dialogs, exports, and recent-project state go through `platform.*`
- Prefs stored at Tauri app data dir (`~/Library/Application Support/com.schwank.halftones/prefs.json`)

### Icon Generation
- Master SVG: `src-tauri/icons/halftones-icon.svg` (Inkscape-edited)
- **Always regenerate via Tauri CLI** — manual ImageMagick produces 16-bit PNGs that crash on startup:
  ```bash
  npx @tauri-apps/cli@latest icon src-tauri/icons/halftones-icon.svg -o src-tauri/icons
  ```
- Commit the regenerated files, then `npm run tauri:build`

### Tauri 2 Gotchas
- Drag-drop: use `getCurrentWebview().onDragDropEvent()`, NOT `listen('tauri://file-drop')` (doesn't exist in v2)
- `setDocumentEdited` is macOS-only; cast window to `any` and use optional chaining
- `use tauri::Emitter` must be imported explicitly for `app.emit()` — not in prelude
- Bundle identifier must NOT end in `.app` (`com.schwank.halftones`, not `com.halftones.app`)
- `tauri-build` embeds icon PNGs at compile time — icon changes require a full `tauri:build`

## Key Design Decisions

### Rendering Pipeline (preview)
1. `applyTransforms(source, transformSettings)` — rotation, crop, levels → `ImageData` (memoized)
2. Cache as `transformedCanvas` (memoized, avoids `putImageData` per frame)
3. `extractRegionFromCanvas(...)` — viewport region at render DPI
4. `renderHalftone(ctx, { source, settings, renderDpi })` — pattern-specific renderer
5. Composite onto main canvas with gutter gray + clip to image+margin rect

### Spot Color Rendering (preview)
- **Separation** (`separateSpotChannels`): expensive O(pixels × colors) LAB-distance pass, memoized behind a key of `colorId:lab` values — only re-runs when LAB assignments change, not when angle/lpi/hex/threshold change
- **Channel canvases**: separation ImageData is converted to HTMLCanvasElement once per separation (also memoized)
- **Per-frame render**: each enabled color is extracted from its channel canvas via `extractRegionFromCanvas` at the current viewport region, then rendered (`renderFlat` or `renderHalftone`) at `renderDpi = viewport.zoom × sourcePixelsPerInch` — same approach as CMYK, so dots rescale correctly with zoom
- **Trap**: after rendering BW mask, `dilateMask(bwCanvas, trapPx)` expands the black ink region outward, causing layers to bleed into each other and hiding paper-coloured seams between halftone and flat layers. Trap value in UI = output-DPI pixels; preview scales by `renderDpi / outputDpi` with a 1-px floor for visible feedback at low zoom
- **Key plate**: `spotSettings.key` (optional `KeyPlateSettings`) renders a halftone of the full image on top of all color layers. Independent of whether spot colors are present — the `colorMode === 'spot'` branch always checks for key separately from the color channel loop.

### Spot Color Export
- `exportChannelPNGs` / `exportPDF` both call `renderSpotChannelCanvases()` which: transforms → scales to output resolution → separates → renders each plate (halftone or flat) → applies trap dilation → returns per-color BW canvases. Key plate (if enabled) is appended with id `'__key__'` and label `'Key'`.
- `exportColorProof` composites all colors with their actual hex colours source-over on white, using `colorizeForOverlay()`. Key plate composited last (source-over). Height is derived from the transformed image's actual AR (not outputSettings.heightInches) to avoid distortion
- Trap is applied in all three paths; per-color override (`color.trap`) wins over global (`spotSettings.trap`); `null` = use global (safe for older .halftones files that don't have the field)
- In `exportPDF` spot loop: `id === '__key__'` is detected to generate the correct plate label

### Performance
- **Path2D batching**: dot/hex/diamond/ellipse all add to one `Path2D`, single `ctx.fill()` call
- **Grayscale pre-computation**: `Uint8Array` via integer math `(77*R + 150*G + 29*B) >> 8`
- **Sub-sampling**: stride 2–3 for large cellSizes in `sampleGray()`
- **Memoization**: `useMemo` for `transformed`, `transformedCanvas`, `stippleCanvas`, `spotChannels`, `spotChannelCanvases`

### Dot Coverage (tone accuracy)
- **`engine/dot-shape.ts` is the only place mark sizes come from.** `shapeSize(pattern, c)` returns the size (radius, half-diagonal, thickness, or euclidean threshold) that inks fraction `c` of the cell, including overlap with neighbours, so tone in = ink out and ≥99.5% is solid. Used by `halftone.ts` (CPU), `renderVectorLayer` (vector PDF) and the shaders, which get the same table as the `uSizeLut` uniform. Don't go back to `cellSize/2 · sqrt(d)`: touching circles top out at 78.5%
- Marks grow past their cell, so the dot/ellipse/diamond/hex shaders draw the nearest 4 marks, not just the pixel's own cell
- `dot-shape.test.ts` measures every pattern's coverage by brute force and runs `SHAPE_GLSL` (transliterated to JS) against the CPU functions — keep that GLSL to plain scalar math
- Concentric, brick, radial (dots) and stipple are decorative and NOT coverage-accurate
- Default Max Dot is 100% so solids are solid; older projects keep their saved 95%

### CMYK Plates
- Always render a channel with `...cmykPlate(settings, cmykSettings, ch)` (preview + 3 export paths). It sets angle/LPI and `plate`, which keeps plates from printing dot-on-dot in patterns where the angle can't: hex prints at 2/3 of the set angle (60° lattice, `plateAngle()`), stochastic reads the noise tile at a per-plate offset (error diffusion gets a jittered threshold), radial patterns use a per-plate ring spacing
- `separateChannels()` composites transparency over white, matching the preview

### Stipple (Poisson disk)
- Full-image pre-render cached at max 1200px — dots are stable across pan/zoom
- Bridson's algorithm with darkness-weighted minimum distance
- MAX_DOTS = 40,000 auto-scaling cap to keep computation under ~500ms
- Best at Density (LPI) 5–30; higher values auto-scale up spacing

### WebGL Fast Path
- `src/engine/webgl/` — GL2 renderer for dot, hex, ellipse, diamond, line, crosshatch, euclidean
- `shouldUseGL(pattern)` gates on `GL_SUPPORTED_PATTERNS` + `isWebGL2Available()`; CPU fallback on failure
- Shared preview GL context (`getSharedGL`) reused across frames; export uses one-shot `createExportGL`
- `shared.glsl.ts` contains the vertex shader, shared uniforms, and `applyDotSettings()` / `sampleLum()` in GLSL — **must be kept in sync with `dot-settings.ts` and `sampling.ts`**
- `sampleLum()` checks `rgba.a < 0.5` → returns 1.0 (paper/no-ink) for transparent pixels, matching the CPU alpha guard in `precomputeGrayscale()`
- `src/engine/dot-settings.test.ts` extracts the GLSL `applyDotSettings()` from `FRAG_PRELUDE`, transliterates it to JS, and checks it against the CPU version over a grid of settings — if you change one side, `npm test` fails until the other matches. The transliteration is regex-based (`float x =` → `let`, `pow/min/max` → `Math.*`), so keep that GLSL function to plain scalar float math
- All tone-curve uniforms (`uHalftoneGamma`, `uShadowBoost`, `uHighlightBoost`) and dot uniforms (`uMinDot`, `uMaxDot`, `uDotGain`, `uDotSize`) must be uploaded in `render.ts` — adding new controls to `dot-settings.ts` requires parallel updates to the GLSL and uniform uploads

### Ink Opacity (preview + color proof only)
- `SpotColor.opacity` (0–1, absent = 1). `blendInk()` in `engine/ink-blend.ts`: inked pixel = `o·c + (1−o)·c·below` (cover + multiply), weighted by plate coverage. Plates/PNGs/PDF ignore it
- Preview: in the spot color loop, an ink below 100% blends into `offCtx`'s pixels instead of drawImage. Proof: `imgCanvas` is transparent over the substrate-filled `proofCanvas`, so `flattenOver()` composites it first and `restore()` hands back a layer (transparent where nothing printed). Underbase and key plate are always opaque
- Meant for dark→light build-up (manual order) with transparent inks; design note in `docs/superpowers/specs/2026-12-14-ink-opacity-design.md`

### Colors (preview only)
- `fgColor`/`bgColor` in `HalftoneSettings` — ink/paper color pickers
- `invert` swaps them at render time
- **Export always uses black-on-white** — `bwSettings()` wrapper in export.ts strips colors

### Output Dimensions & Export
- **On image load**: `fitToPaper(imgW, imgH, prev.widthInches, prev.heightInches)` fits the new image inside the current paper bounds while preserving aspect ratio. DPI no longer controls print size at load time (the old `pixelCount / DPI` formula produced tiny sizes whenever DPI was set high from a previous session).
- **On crop/rotation change**: proportional scaling via `prevTransformRef`. Computes the ratio of visible pixels before vs after the change (`visiblePx(prev)` / `visiblePx(newT)`) and scales current output dims by that ratio. This is DPI-independent and correct regardless of how dims were set (fit-to-paper, manual, or native-DPI from a scanner).
- **`prevTransformRef`** in App.tsx tracks the crop+rotation that the current output dims reflect. Updated in the useEffect's skip branch on image/project load, and after each proportional recalc.
- **`skipDimensionRecalcRef`**: set by `handleImageLoad`, `applySettings`, and `handleLoadProject` to suppress the crop/rotation useEffect once. The skip branch also syncs `prevTransformRef` to the newly applied transforms.
- PDF layout: image + margin + 0.5" crop mark waste strip on all sides. Orientation must come from the page size, not the image size (jsPDF swaps the sides when they disagree)
- Crop marks in waste strip only — cutting along them preserves full margin
- Alignment marks (circle + crosshair) live in the waste strip midpoints — removed on trim. Only rendered when `outputSettings.alignmentMarks` is true and `cropMarkPts >= 6`.
- PNG export includes DPI metadata via pHYs chunk
- Filenames: `[project-slug]-[pattern].ext`
- **Transparent source pixels**: treated as paper (no ink) throughout — `precomputeGrayscale()` maps alpha<128 → 255, `separateSpotChannels()` skips alpha<128 pixels, GLSL `sampleLum()` returns 1.0 for alpha<0.5

### Project Persistence
- localStorage key `halftones_projects` → `Record<string, ProjectSnapshot>`
- Auto-save with 1-second debounce on any settings change (web mode only; Tauri uses explicit save)
- Source image NOT saved (too large) — user must reload file, but all sliders restore
- `.halftones` file format: zip of `project.json` (schemaVersion 2) + `source.<ext>`, plus optional `mask.<ext>`, `thumbnail.png`, `edits/<colorId>.png`
- Migration chain in `halftones-file.ts` — add new `case` before `default` to upgrade old files, and add a case to `halftones-file.test.ts`

### Sidebar & Canvas UI
- Sidebar order is the workflow: mode switch (sticky) → Image → Screen → Plates → Print. Plates is hidden in grayscale (one plate, nothing to set).
- **Use the `ui/` primitives for new controls** (`SliderRow`, `ToggleRow`, `SelectRow`, `ColorRow`, `Segmented`, `Section`/`Group`) and the button classes in `App.css` (`btn--small`, `btn--primary`, `btn--ghost`, `btn--danger`, `btn--icon`, `.is-active`) rather than inline-styled one-offs. `SliderRow percent` is for 0–1 settings shown as %; `slider={...}` gives the range input its own scale (mosaic tile, crop).
- **Global LPI/Angle are grayscale-only**: CMYK channels and spot inks override both (`{ ...halftoneSettings, angle, lpi }` in preview and export). `ScreenSection` hides Angle outside grayscale, shows "LPI (all plates)" in CMYK mode (writes `cmykSettings` for all four channels via `setAllLpi()`, not `halftoneSettings.lpi`), and labels LPI "Default LPI" in spot mode, where it only seeds new inks and the key plate.
- **Plate list = print order**: `UnderbaseRow` (first) → background + ink rows (draggable) → `KeyRow` (last), matching `derivePlates()` in `print-plan.ts`. Underbase/Key rows are always present and dimmed when off; only background/ink rows carry `data-row-idx`, which the drag-reorder in `SpotPlates` resolves drop targets from.
- **View-only settings live on the canvas** (`CanvasViewBar`): CMYK channel view, grayscale ink/paper, spot substrate + vibrancy. They still save with the project exactly as before.
- **Layer-edit brush controls live on the canvas** (`CanvasEditBar`), which replaces the view bar while editing. Rows keep only the Edit toggle, stale warning and Clear edits.
- **Floating canvas UI must carry `data-canvas-ui`** and stop `mousedown`/`mousemove` propagation: `useCanvasTransform` skips pan for it (native listener), and `PreviewCanvas` would otherwise paint a stroke / pick a seed under the control.
- Switching mode away from Spot (in `ControlPanel`) turns off layer editing and seed picking.
- PDF options (crop marks, margin, alignment marks, vector) are edited in `ExportMenu`, but still live in `OutputSettings`; `PrintSection`'s sheet-size readout depends on them.

## Patterns

| Pattern | Type | Angle? | Notes |
|---------|------|--------|-------|
| dot | grid/batched | yes | standard AM halftone |
| euclidean | grid/batched | yes | round dot → checkerboard at 50% → round paper holes at the cell corners |
| ellipse | grid/batched | yes | |
| diamond | grid/batched | yes | |
| hex | grid/batched | yes | sqrt(3)/2 row spacing, odd-row offset |
| line | grid/unbatched | yes | |
| crosshatch | grid/unbatched | yes | |
| concentric | standalone | no | |
| brick | standalone | no | |
| radial | standalone | no | polar dot grid from adjustable origin |
| radial-lines | standalone | no | arc segments, lineCap='round' |
| stochastic | standalone | no | FM, one dot per output px, DPI-accurate preview. `stochasticMethod`: blue-noise threshold tile (default, absent = this) or Floyd–Steinberg `'diffusion'` |
| stipple | cached full-image | no | Poisson disk, density 5–40 |

### Tone Curve Controls
- `halftoneGamma` (0.5–3): power curve over the full tonal range. Applied first in `applyDotSettings()`.
- `shadowBoost` / `highlightBoost` (0–1): piecewise power on each half of the range (split at d=0.5). Continuous at boundary regardless of boost value.
- Both CPU (`dot-settings.ts`) and GPU (`shared.glsl.ts`) implementations must match exactly.

### Layer Edit Mode
- Brush paint/erase edits a spot color's **ownership**, not its rendered plate. Per-color RGBA canvases (`EditMasks`, at transformed-image dims: transparent = untouched, black = force ink, white = force paper) are applied to `SpotLabelData` via `applyLabelEdits()` before separation feeds channels/underbase/key knockout/build-up — so edits survive LPI/angle/threshold/trap changes
- `transformKeyOf(transformSettings)` stamps the crop/rotation geometry **per color** (`EditMaskKeys`, stamped on that color's first stroke); a color whose stamp no longer matches is ignored (`activeEditMasks()`) rather than misaligned — other colors keep working. Saved as `layerEditsKeys` in `.halftones`; legacy single `layerEditsKey` files are migrated on load by matching each mask's pixel size (`migrateLegacyEditKeys`)
- Key plate erase uses the reserved id `KEY_EDIT_ID = '__key__'`
- Edit canvases are mutated in place during a stroke; `editsVersion` is bumped to invalidate memos/redraw

### Mosaic
- `maybeApplyMosaic(ld, spotSettings, widthInches)` runs on `SpotLabelData` **after** `applyLabelEdits` and **before** `buildSpotChannels` — in the preview's `partition` memo, `renderSpotChannelCanvases`, and `exportColorProof`. Every downstream consumer (plates, underbase, key knockout masks, build-up reach) must read the mosaicked data, not `editedLabels`
- Per tile: majority label (paper/-1 is a candidate), tone = mean `values` of the winning label, `painted`/`erased` bits by strict majority. Grout pixels become -1 (no ink on any partition plate; background-type colors still print there)
- Tile px come from width alone (`ld.width / widthInches`) because the color proof's height follows the image aspect, not `heightInches`. Grout is a % of tile pitch (`mosaicGroutPct`), rounded to whole px so every line matches — it can round to 0 in a low-res preview. Grid is centered; edge slivers < ¼ tile merge into their neighbour; grout only on interior lines. Tile slider is log-scale (`tileInchesToSlider`/`sliderToTileInches`), 0.01–0.5"
- Mosaicked data is marked `tiled: true`; `buildSpotChannels`/`buildOwnershipMask` skip `smoothLabelField` for it (the neighbour vote would round tile corners). Flat-edge vectorizing is also bypassed under mosaic (`smoothFor()` in export.ts, `flatVectorPaths` in the preview)

### Dithered Edges
- `maybeDitherEdges(ld, spotSettings, widthInches)` runs right **after** `maybeApplyMosaic` at the same three call sites (preview `partition` memo, `renderSpotChannelCanvases`, `exportColorProof`), and is a no-op under mosaic
- Only ink↔ink boundaries: a chamfer distance (inside each region) to the nearest *other* ink; within `bandPx` a pixel switches to that ink when `0.5·(1 − d/band)` beats its grain cell's blue-noise threshold (`blueNoiseAt(cellX, cellY)`). A switched pixel takes the neighbour's tone so flat thresholds still print it. Paper edges and hand-edited pixels are left alone
- Despeckle is applied inside the dither step (it would erase the scatter afterwards); the result is marked `presmoothed: true`, which `buildSpotChannels`/`buildOwnershipMask` honour like `tiled`
- `ditherDirection: 'lightIntoDark'` (absent = `'both'`) makes it one-way: seeds only count a *lighter* neighbour (`labColorL`), so light ink scatters into dark and the dark side keeps its edge. `ditherDensity` (0.05–1, absent = 1) scales the switch probability — low density + wide band = sparse glints. `ditherRound` draws each firing grain cell as a disc of the cell's area (checks the 3×3 neighbour cells; grains under 3 px stay square)
- **Grains switch whole**: each grain (square or round) is decided once, from the ramp at its *centre* — a per-pixel decision cuts grains to slivers. In two-way mode the two sides of a boundary compare against opposite ends of the threshold (`t` vs `1 − t`); using the same end makes a straddling grain swap its halves and traces a ragged line along the edge
- **Dither + vectorized flat plates**: the outline is traced from channels built from the partition *before* dithering (`unditheredChannels()` in export.ts, `baseSpotChannels` in the preview), then grains are stamped where the dithered plate differs (`stampScatter` on export). Never trace the dithered plate directly — `traceBinaryMask` downsamples large masks and drops small grains
- Band/grain px come from width alone, like mosaic; grain clamps to 1 px in a low-res label field
- **Preview dithers flat plates at screen resolution**: at source resolution a print-sized grain is often < 1 px, so Grain/Round would do nothing. Flat plates render from the *undithered* channels (`baseSpotChannels` / `baseSpotChannelCanvases`; vector paths trace these too), and the render loop calls `previewScatterOverlays(ditherBase, …, region)` — nearest-neighbour samples the visible region (+ band padding) at viewport px, dithers it with `originX/Y` so the grain grid stays anchored to the image as you pan, then `plateScatterOverlays` turns label changes into per-plate add/remove overlays drawn over each plate. Cached in `scatterCacheRef` by viewport + dither settings. Halftone plates, underbase and key masks still use the source-res dithered `partition`

### Blue-Noise Tile
- `src/engine/blue-noise-data.ts` is **generated** — regenerate with `node scripts/gen-blue-noise.mjs [size]` (void-and-cluster, σ=1.5, fixed seed, so output is reproducible), never edit by hand. 128×128 Uint16 ranks, base64; decoded once on first use
- Used by Dither edges (one threshold per grain cell) and the Stochastic pattern's default method (one per output pixel). `blue-noise.test.ts` checks every rank appears once and that 10%-coverage dots don't touch

## Common Gotchas
- `radialOriginX/Y` can be undefined from stale state — always `?? 0.5`
- Radial `maxRadius` must use max of all 4 corner distances (not just one)
- Circular imports: `applyDotSettings` is in its own `dot-settings.ts` to break patterns ↔ halftone cycle
- The aspect lock in `PrintSection` maintains the *current output ratio* (width ÷ height as set), not the image's natural ratio
- Stipple in the preview hook bypasses the normal `renderHalftone` path — uses its own cached canvas + `drawImage`
- **Output dimension clobbering on project/image load**: `applySettings()`, `handleImageLoad`, and `handleLoadProject` all set `skipDimensionRecalcRef` to suppress the crop/rotation useEffect. They also sync `prevTransformRef` to the loaded transforms so the first user crop delta is computed from the correct baseline.
- **Flat plates are solid wherever their ink prints, in both separation modes**: `buildSpotChannels` writes 0 for flat plates and carries the tone (`values[i]`) only for colors in `halftoneToneIds`. Ownership decides where a flat ink prints, so `color.threshold` has nothing to cut (its slider is gone; the field stays in files). Before this, knockout carried lightness into flat plates and the threshold dropped the lighter part of light inks to paper — always pass `halftoneIds` to `buildSpotChannels`
- **Spot trap `color.trap` nullable**: `null`/`undefined` means "use global `spotSettings.trap`". A number (including 0) overrides. Older .halftones files omit the field → `undefined` → falls through to global cleanly. Use `color.trap ?? spotSettings.trap ?? 0` everywhere.
- **`dilateMask` returns a NEW canvas** of the same dimensions. It does NOT modify the source. The iterative 8-neighbour darken-composite approach expands black regions by N pixels (Chebyshev metric) in N passes.
- **Drag-drop image in Tauri uses `handleDroppedPaths`** (in `useAppShell.ts`), NOT `handleImageLoad` (in App.tsx). Both must apply the same fit-to-paper logic; keep them in sync if you change either.
- **Key plate is independent of spot color channels**: in the preview hook, `colorMode === 'spot'` is the outer condition; spot channel rendering and key plate rendering are separate sub-blocks. Key plate must NOT be nested inside `spotSettings.colors.length > 0 && spotChannelCanvases` — it can render even with no colors extracted.
- **Adding new tone-curve controls**: update `dot-settings.ts` (CPU), `shared.glsl.ts` (GLSL uniform declaration + applyDotSettings body), and `render.ts` (uniform upload). All three must stay in sync.
- **DMG bundler occasionally flakes** on macOS — if `npm run tauri:build` fails at `bundle_dmg.sh`, just re-run; it succeeds on the next attempt.
- **Key plate canvas-build logic is shared via `src/engine/key-plate.ts`** (`buildKeyPlateCanvas`, `buildExportEdgeMask`) — used by `useHalftonePreview.ts`, `renderSpotChannelCanvases`, and `exportColorProof`. The shared function only covers the final "render dots, composite stroke, composite outline" step; each call site still acquires its own `dotsSource`/`edgeMask`/`outlineMask` inputs differently (preview crops memoized source-resolution masks per frame for performance; export computes and scales them fresh against the full output canvas). When adding a new key-plate feature, check whether it belongs in the shared function (rendering/compositing) or needs to be replicated per call site (mask acquisition/resolution).
