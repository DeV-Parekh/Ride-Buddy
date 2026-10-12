import type { MeasuredValue } from '@/engine/types';
import { localParts, partOfDay } from '@/format/time';
import { formatDistance, type Units } from '@/format/units';

/**
 * "Morning ride · 64.2 km" when the rider has not named the ride. The distance appears only when it is reliable enough
 * for a headline: "≈" for medium confidence, left out for low or unknown (audit M10).
 */
export function rideTitle(r: { title: string | null; startedAt: string; timezone: string | null; distanceM: MeasuredValue; isSelfTest?: boolean }, units: Units): string {
  if (r.title) return r.title;
  if (r.isSelfTest === true) return 'Battery self-check';
  const p = localParts(r.startedAt, r.timezone);
  const base = p ? `${partOfDay(p.hour)} ride` : 'Ride';
  if (r.distanceM.value == null || r.distanceM.confidence == null || r.distanceM.confidence === 'low') return base;
  const d = formatDistance(r.distanceM.value, units);
  return `${base} · ${r.distanceM.confidence === 'medium' ? '≈' : ''}${d.value} ${d.unit}`;
}
