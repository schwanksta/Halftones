# Halftones

A native macOS app (or browser-based app) for halftone image processing and spot color separation aimed at artists who screen print. Drop in an image, choose a pattern, adjust settings, and export print-ready files and color proofs. Halftones allows you to experiment with many different options, mixing and matching color separation layers and halftones in different ways.

There are three modes: 
* Grayscale / halftone, with a single halftone pattern.
* Color separation (which can include halftoned layers or a halftoned key plate)
* CMYK. 

Built with Claude for my own purposes, but perhaps it's useful to you as well.

![Four-color spot separation of a disco ball with vectorized flat edges](docs/screenshot-spot-disco.png)
![Two-color spot separation of a poodle, with a halftoned edge and the key plate merged into black](docs/screenshot-spot-poodle.png)
![Radial-line halftone of a disco ball in grayscale](docs/screenshot-radial.png)

## Download

**[Download Halftones for macOS (Apple Silicon)](https://github.com/schwanksta/Halftones/releases/latest)**

The app isn't signed or notarized by Apple, so macOS will block it the first time. Right-click the app and choose **Open**, or go to **System Settings → Privacy & Security** and click **Open Anyway**. If macOS says the app is "damaged" instead, your browser has flagged the download. Clear the flag in Terminal, then open the app as usual:

```bash
xattr -cr /Applications/Halftones.app
```

Halftones also runs in a browser (see [Development](#development)). The browser version has the same image tools and exports, but it can't save `.halftones` project files. It keeps your settings in the browser instead.

## How it works

Open or drop an image, pick a mode at the top of the sidebar, then work down the sidebar:

1. **Image**: crop, rotate, adjust levels and clean up the source.
2. **Screen**: choose the halftone pattern and shape the dots.
3. **Plates**: set up the inks: angles and LPI per plate, or the full spot-color separation. Hidden in grayscale mode, which has only one plate.
4. **Print**: set the print size, resolution, margins and sheet, and get a screen-room plan.

Then use **Export** in the top bar to write the plates as a PDF or PNGs, or a color proof.

## Modes

- **Grayscale**: one halftone plate. Preview it with any ink and paper colors.
- **CMYK**: four-color process separation, with its own angle and LPI for each plate. View the composite or any single channel.
- **Spot color**: separate the image into a palette of spot inks, each printed flat or halftoned, with an optional underbase and key plate.

## Halftone patterns

13 patterns: dot, euclidean dot, ellipse, diamond, hexagonal, line, crosshatch, concentric, brick, radial dots, radial lines, stochastic (FM dither) and stipple. Stochastic uses a blue-noise FM screen by default, with classic error diffusion as an option.

Shape the dots with **Min Dot**, **Max Dot**, **Dot Gain** compensation and dot size. **Gamma** curves the whole tonal range, and **Shadows** and **Highlights** adjust each half on its own. **Invert** swaps ink and paper.

## Spot color separation

### Palette
- Extract a palette from the image automatically, or click the image to pick the colors yourself.
- **Treat white as paper** keeps near-white areas as bare paper, so every extracted color is a real ink. Turn it off to print white ink on colored stock.
- Save a set of inks as a **palette** and apply it to later prints to recolor the layers without redoing the separation.

### Separation
- **Knockout** (the default) prints one ink per spot on the image. **Build-up** stacks inks: each tone prints its own plate plus every lighter plate beneath it, from light to dark. Build-up forgives misregistration and suits tonal and duotone palettes. **Limit overprint reach** keeps a lighter plate from spreading under the whole design, so it extends only a set distance past its own area.
- **Despeckle** removes stray specks, and at higher values smooths jagged boundaries between colors.
- **Mosaic** breaks the separation into square tiles, each taking the color that covers most of it. Set the tile size (0.01–0.5") and an optional **grout** gap of bare paper between tiles.
- **Trap** spreads each ink slightly into its neighbours to hide paper gaps from misregistration. Set it for all inks, or override it per ink.
- **Dither edges** scatters neighbouring inks into each other where they meet, with a fine FM dither instead of a hard line, so they blend and misregistration shows as a few shifted dots rather than a gap. Set how far the blend reaches and the size of the dots. Edges against paper stay crisp.
- **Vectorize flat edges** traces flat plates into smooth outlines, so curves and diagonals aren't stair-stepped. **Rounding** controls how much corners are softened. You can turn it off for individual inks, such as fine line work you want kept crisp.

### Plates
The plate list is in print order: underbase first, then the inks, then the key plate last. Drag inks to reorder them.

- Each ink prints **flat** or **halftoned**, with its own LPI and angle.
- **Underbase**: a base plate under the whole design, such as white or silver, choked inward so it stays hidden.
- **Key plate**: a halftone of the full image printed over the colors for tonal depth. It can add an edge stroke and a silhouette outline, be kept off chosen inks so flat colors print clean, or be merged onto your darkest ink's screen.
- **Background layer**: for cutout images with a transparent background, adds an ink plate covering the transparent area, with optional bleed toward the trim.
- **Merge colors**: print several layers that use the same ink, such as a black background, a black ink and the key plate, from a single screen.
- **Layer editing**: paint or erase directly on a plate to fix an edge or drop a stray detail. Your edits survive later changes to LPI, angle and trap. Shortcuts: **E** toggles editing, **[** and **]** set the brush size, **⌘Z** and **⌘⇧Z** undo and redo, **Esc** finishes.

### Preview
Set the paper or garment color the preview and color proof are shown on, and turn up **Vibrancy** to see the inks more saturated. Neither changes the exported plates.

## Image controls

- Crop (on the canvas or numerically), rotation and levels (black point, white point, midtones).
- Clean-up before halftoning: **blur** to smooth gradients and noise, **sharpen** to hold detail through the screen, and **noise** to break up banding.
- **Layer mask**: clip every plate with a shape. SVG masks stay sharp at any size, and PNG, JPG and WebP also work. White keeps the image and black cuts it away, or the mask's transparency is used if it has any. You can add a **keyline** stroke around the mask edge, which exports as its own plate in spot mode.
- Transparent areas of a PNG print no ink on any plate.

## Export

- **PDF**: one page per plate, with crop marks, an optional margin and optional registration marks. Spot plates are labelled by print order. Most patterns export as vector paths.
- **Channel PNGs**: one black-on-white PNG per plate, laid out on the full page like the PDF.
- **PNG**: the whole image at full resolution with DPI metadata.
- **Color proof**: all the plates composited in their real ink colors.

Plates always export black on white, whatever preview colors you choose.

## Print plan

The Print section turns the job into a plan for the screen room, using your own frame sizes and mesh counts:
- How many screens you need, which frame size fits the printed page, and a suggested mesh for each plate.
- A warning when a halftone's smallest dot is too fine to hold on its mesh.
- **Gang plates per screen**: burn 2, 3 or 4 plates onto one screen. Plates are spread out so consecutive colors land on different screens, giving each screen time to rest between runs.

## Projects

- Save your work as a `.halftones` file, which holds the settings, the source image and any layer edits. Saved projects get a thumbnail as their Finder icon and in **Open Recent**.
- **Replace Image…** in the File menu swaps in new art while keeping every setting, so you can reuse a separation setup.
- Share images to Halftones from Photos or Finder, or choose **Open With → Halftones**.

## Development

React + TypeScript + Vite, packaged as a Mac app with Tauri 2. There's no backend: rendering uses canvas and WebGL2, and PDFs are made with jsPDF.

```bash
npm install
npm run dev          # browser version at localhost:5173
npm run tauri:dev    # native macOS window
npm test             # unit tests
npm run tauri:build  # Halftones.app + .dmg in src-tauri/target/release/bundle/
```

Halftones is built and tested on macOS only. Tauri also supports Windows and Linux, and the app has little platform-specific code, but those builds would need their own bundle settings and menus.

## License

MIT
