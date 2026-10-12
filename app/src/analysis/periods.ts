export type Range = '4w' | '3m' | 'all';

/**
 * Range bounds aligned to whole local buckets (audit M6): 4 or 13 whole weeks (Monday 00:00) ending with this week, or
 * 12 whole months ending with this month, so the first bar is never a partial week. Pure in `now`. Exported for tests.
 */
export function rangeBounds(range: Range, now: Date): { from: string; to: string; bucket: 'week' | 'month' } {
  if (range === 'all') {
    const from = new Date(now.getFullYear(), now.getMonth() - 11, 1);
    const to = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return { from: from.toISOString(), to: to.toISOString(), bucket: 'month' };
  }
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const weeks = range === '4w' ? 4 : 13;
  const from = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - 7 * (weeks - 1));
  const to = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7);
  return { from: from.toISOString(), to: to.toISOString(), bucket: 'week' };
}
