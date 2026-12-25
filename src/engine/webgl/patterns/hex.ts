// src/engine/webgl/patterns/hex.ts
import { FRAG_PRELUDE } from '../shared.glsl'

// Round dot on a hex grid: row spacing = cellSize * sqrt(3)/2, odd rows offset by
// cellSize/2. A pixel sits between two rows and, in each, between two dots;
// those four cover every dot that can reach it, even at 100%.
export const HEX_FRAG = FRAG_PRELUDE + `
void main() {
  vec2 gridP = rotate2(vUv * uSize - uSize * 0.5, -uAngle);
  float rowSpacing = uCellSize * 0.8660254037844386;  // sqrt(3)/2
  int row0 = int(floor(gridP.y / rowSpacing));

  float coverage = 0.0;
  float nearest = 1e20;
  float nearestC = 0.0;
  for (int j = 0; j < 2; j++) {
    int row = row0 + j;
    float hexOffset = (row % 2 != 0) ? uCellSize * 0.5 : 0.0;
    float x0 = floor((gridP.x - hexOffset) / uCellSize) * uCellSize + hexOffset;
    for (int i = 0; i < 2; i++) {
      vec2 center = vec2(x0 + float(i) * uCellSize, float(row) * rowSpacing);
      float d = distance(gridP, center);
      float c = cellCoverage(center);
      if (d < nearest) { nearest = d; nearestC = c; }
      if (c < 0.01) continue;
      float r = shapeSize(c) * uCellSize;
      coverage = max(coverage, 1.0 - smoothstep(r - 0.5, r + 0.5, d));
    }
  }
  if (nearestC >= SOLID) coverage = 1.0;
  fragColor = vec4(mix(uBgColor, uFgColor, coverage), 1.0);
}
`
