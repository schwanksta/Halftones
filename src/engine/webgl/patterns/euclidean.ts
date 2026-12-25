// src/engine/webgl/patterns/euclidean.ts
import { FRAG_PRELUDE } from '../shared.glsl'

// Classic euclidean dot: round dots that grow into a checkerboard at 50%, then
// round paper holes that shrink at the cell corners. The spot function is
// euclideanField() in dot-shape.ts; shapeSize() gives its threshold. Marks never
// leave their cell, so no neighbour sampling is needed.
export const EUCLIDEAN_FRAG = FRAG_PRELUDE + `
void main() {
  vec2 gridP = rotate2(vUv * uSize - uSize * 0.5, -uAngle);
  vec2 cell = (floor(gridP / uCellSize) + 0.5) * uCellSize;
  float c = cellCoverage(cell);

  float coverage = 0.0;
  if (c >= SOLID) {
    coverage = 1.0;
  } else if (c >= 0.01) {
    vec2 a = 6.283185307179586 * (gridP - cell) / uCellSize;
    float field = (cos(a.x) + cos(a.y)) * 0.5;
    // Field change across one pixel → 1px anti-alias band.
    float slope = length(sin(a)) * 3.141592653589793 / uCellSize;
    coverage = clamp((field - shapeSize(c)) / max(slope, 0.001) + 0.5, 0.0, 1.0);
  }
  fragColor = vec4(mix(uBgColor, uFgColor, coverage), 1.0);
}
`
