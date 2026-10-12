import type { Projected } from './route';

export interface FogHex {
  x: number;
  y: number;
  /** 0 = clear (near a ridden road) … 3 = deepest fog. */
  level: 0 | 1 | 2 | 3;
}

/**
 * Atlas fog of war (design round 4/5): a flat-top hex grid over the canvas; hexes within `clearR` px of any ridden
 * point are clear, then fog thickens in three steps out to `clearR + fadeR`. Points are binned into a coarse grid so
 * the cost is ~hexes × nearby points, not hexes × all points.
 */
export function fogHexes(points: readonly Projected[], width: number, height: number, hexR = 16, clearR = 40, fadeR = 110): FogHex[] {
  if (width <= 0 || height <= 0) return [];
  const reach = clearR + fadeR;
  const cell = Math.max(8, reach);
  const bins = new Map<string, Projected[]>();
  for (const p of points) {
    const key = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`;
    const b = bins.get(key);
    if (b) b.push(p);
    else bins.set(key, [p]);
  }
  const rowH = (Math.sqrt(3) * hexR) / 2;
  const out: FogHex[] = [];
  for (let row = 0; row * rowH <= height + rowH; row++) {
    for (let col = 0; col * hexR * 3 <= width + hexR * 3; col++) {
      const x = col * hexR * 3 + (row % 2 === 1 ? hexR * 1.5 : 0);
      const y = row * rowH;
      const cx = Math.floor(x / cell);
      const cy = Math.floor(y / cell);
      let best = Infinity;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const b = bins.get(`${cx + dx},${cy + dy}`);
          if (!b) continue;
          for (const p of b) {
            const d = (p.x - x) ** 2 + (p.y - y) ** 2;
            if (d < best) best = d;
          }
        }
      }
      const dist = Math.sqrt(best);
      const t = (dist - clearR) / fadeR;
      const level: FogHex['level'] = dist <= clearR ? 0 : t < 1 / 3 ? 1 : t < 2 / 3 ? 2 : 3;
      out.push({ x, y, level });
    }
  }
  return out;
}

/** SVG path for a flat-top hexagon of radius r centred on (x, y). */
export function hexPath(x: number, y: number, r: number): string {
  let d = '';
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i;
    d += `${i === 0 ? 'M' : 'L'}${(x + r * Math.cos(a)).toFixed(1)} ${(y + r * Math.sin(a)).toFixed(1)} `;
  }
  return `${d}Z`;
}
