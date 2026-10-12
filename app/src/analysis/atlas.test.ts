import { fogHexes, hexPath } from './atlas';

describe('atlas fog of war', () => {
  it('clears hexes along a ridden road and thickens fog with distance', () => {
    const road = Array.from({ length: 50 }, (_, i) => ({ x: 20 + i * 6, y: 200 }));
    const hexes = fogHexes(road, 360, 400);
    expect(hexes.length).toBeGreaterThan(100);
    const near = hexes.filter((h) => Math.abs(h.y - 200) < 20 && h.x > 30 && h.x < 300);
    expect(near.length).toBeGreaterThan(0);
    expect(near.every((h) => h.level === 0)).toBe(true);
    const far = hexes.filter((h) => Math.abs(h.y - 200) > 170);
    expect(far.length).toBeGreaterThan(0);
    expect(far.every((h) => h.level === 3)).toBe(true);
    const levels = new Set(hexes.map((h) => h.level));
    expect([...levels].sort()).toEqual([0, 1, 2, 3]);
  });

  it('is all fog without rides and empty without a canvas', () => {
    expect(fogHexes([], 200, 200).every((h) => h.level === 3)).toBe(true);
    expect(fogHexes([{ x: 1, y: 1 }], 0, 100)).toEqual([]);
  });

  it('draws a closed hexagon', () => {
    const d = hexPath(10, 10, 5);
    expect(d.startsWith('M15.0 10.0')).toBe(true);
    expect(d.trim().endsWith('Z')).toBe(true);
    expect(d.match(/L/g)).toHaveLength(5);
  });
});
