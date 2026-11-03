import type { DueStatus, LastDone } from '@/analysis/maintenance';
import type { ChipTone } from '@/design/components/Chip';
import { formatNumber } from '@/format/units';

export const DUE_TONE: Record<DueStatus['state'], ChipTone> = { DUE: 'danger', SOON: 'warn', OK: 'ok', NOT_SET: 'neutral' };
export const DUE_WORD: Record<DueStatus['state'], string> = { DUE: 'Due', SOON: 'Soon', OK: 'OK', NOT_SET: 'Not set' };

/** "Due in at most 120 km · 41 days" — the km figure is an upper bound because unrecorded riding is missing. */
export function dueLine(s: DueStatus, last: LastDone | null): string {
  if (s.state === 'NOT_SET') return last ? 'Off' : 'Tap to record when you last did this';
  const parts: string[] = [];
  if (s.kmLeftAtMost != null) parts.push(s.kmLeftAtMost <= 0 ? `${formatNumber(Math.floor(-s.kmLeftAtMost))}+ km overdue` : `in at most ${formatNumber(Math.ceil(s.kmLeftAtMost))} km`);
  if (s.daysLeft != null) parts.push(s.daysLeft <= 0 ? `${-s.daysLeft} day${s.daysLeft === -1 ? '' : 's'} overdue` : `in ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}`);
  const reason = s.reasons.includes('rode in rain since the last lube') ? ' · rode in rain' : '';
  return `${parts.join(' · ')}${reason}`;
}
