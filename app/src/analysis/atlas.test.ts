import { fogHexes, hexPath } from './atlas';
import { rangeBounds } from './periods';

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

describe('Rider date ranges (audit H1, M6)', () => {
  it('is identical for any time of the same day, so query keys stay stable', () => {
    const morning = rangeBounds('4w', new Date(2026, 9, 14, 7, 1, 2, 345));
    const night = rangeBounds('4w', new Date(2026, 9, 14, 23, 59, 59, 999));
    expect(night).toEqual(morning);
  });

  it('covers whole weeks ending with this week, Monday 00:00 local', () => {
    const b = rangeBounds('4w', new Date(2026, 9, 14, 12)); // Wednesday 14 Oct 2026
    const from = new Date(b.from);
    const to = new Date(b.to);
    expect(from.getDay()).toBe(1);
    expect([from.getHours(), from.getMinutes()]).toEqual([0, 0]);
    expect(from.getDate()).toBe(21); // Mon 21 Sep = 3 weeks before Mon 12 Oct
    expect(to.getDate()).toBe(19); // Mon 19 Oct
    expect(b.bucket).toBe('week');
    const q = rangeBounds('3m', new Date(2026, 9, 14, 12));
    expect(Math.round((new Date(q.to).getTime() - new Date(q.from).getTime()) / (7 * 864e5))).toBe(13);
  });

  it('covers 12 whole months ending with this month', () => {
    const b = rangeBounds('all', new Date(2026, 9, 14, 12));
    expect(new Date(b.from)).toEqual(new Date(2025, 10, 1));
    expect(new Date(b.to)).toEqual(new Date(2026, 10, 1));
    expect(b.bucket).toBe('month');
  });
});
