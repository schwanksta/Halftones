// src/engine/webgl/patterns/diamond.ts
import { FRAG_PRELUDE } from '../shared.glsl'

// Diamond (L1 distance), aligned to the rotated grid.
// Past ~50-78% the marks overlap into neighbouring cells, so the three
// neighbours nearest this pixel are drawn too (union = max coverage).
export const DIAMOND_FRAG = FRAG_PRELUDE + `
float markCoverage(vec2 p, float c) {
  float h = shapeSize(c) * uCellSize;
  return 1.0 - smoothstep(h - 0.5, h + 0.5, abs(p.x) + abs(p.y));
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
