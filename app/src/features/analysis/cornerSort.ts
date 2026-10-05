import type { Corner } from '@/engine/types';

export type CornerSort = 'time' | 'heading' | 'lean';

/** Corner list order (plan §3.4 rule 4): chronological by default, or by heading change / lean — never by speed. */
export function sortCorners(corners: readonly Corner[], by: CornerSort): Corner[] {
  const list = [...corners];
  if (by === 'time') return list.sort((a, b) => a.apex.offsetS - b.apex.offsetS);
  if (by === 'heading') return list.sort((a, b) => Math.abs(b.headingChangeRad) - Math.abs(a.headingChangeRad) || a.index - b.index);
  return list.sort((a, b) => (b.maxLeanRad.value ?? -1) - (a.maxLeanRad.value ?? -1) || a.index - b.index);
}
