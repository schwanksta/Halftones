// src/engine/webgl/patterns/ellipse.ts
import { FRAG_PRELUDE } from '../shared.glsl'

// Ellipse with ry = 0.6 rx (ELLIPSE_RATIO in dot-shape.ts), long axis along the grid.
// Past ~50-78% the marks overlap into neighbouring cells, so the three
// neighbours nearest this pixel are drawn too (union = max coverage).
export const ELLIPSE_FRAG = FRAG_PRELUDE + `
float markCoverage(vec2 p, float c) {
  float rx = shapeSize(c) * uCellSize;
  float ry = rx * 0.6;
  // Elliptical distance, normalized so d <= 1 means inside. The AA band is in
  // normalized space too: half a pixel along the tighter (minor) axis.
  float d = length(vec2(p.x / rx, p.y / ry));
  float aa = 0.5 / ry;
  return 1.0 - smoothstep(1.0 - aa, 1.0 + aa, d);
}

void main() {
  vec2 gridP = rotate2(vUv * uSize - uSize * 0.5, -uAngle);
  vec2 cell = (floor(gridP / uCellSize) + 0.5) * uCellSize;
  vec2 dir = towards(gridP - cell);

  float coverage = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      vec2 center = cell + vec2(float(i), float(j)) * dir * uCellSize;
      float c = cellCoverage(center);
      if (c < 0.01) continue;
      if (i + j == 0 && c >= SOLID) coverage = 1.0;
      coverage = max(coverage, markCoverage(gridP - center, c));
    }
  }
  fragColor = vec4(mix(uBgColor, uFgColor, coverage), 1.0);
}
`
