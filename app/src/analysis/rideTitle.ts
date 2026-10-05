import type { MeasuredValue } from '@/engine/types';
import { localParts, partOfDay } from '@/format/time';
import { formatDistance, type Units } from '@/format/units';

/** "Morning ride · 64.2 km" when the rider has not named the ride. Distance only when it is known. */
export function rideTitle(r: { title: string | null; startedAt: string; timezone: string | null; distanceM: MeasuredValue; isSelfTest?: boolean }, units: Units): string {
  if (r.title) return r.title;
  if (r.isSelfTest === true) return 'Battery self-check';
  const p = localParts(r.startedAt, r.timezone);
  const base = p ? `${partOfDay(p.hour)} ride` : 'Ride';
  if (r.distanceM.value == null) return base;
  const d = formatDistance(r.distanceM.value, units);
  return `${base} · ${d.value} ${d.unit}`;
}
