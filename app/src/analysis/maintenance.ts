import type { MeasuredValue } from '@/engine/types';

import { gnssSdM, type Calibration } from './fuel';

/**
 * A2: maintenance and document reminders (docs/research/features.md §3.2, §3.4, §5 A2). Pure functions.
 *
 * The odometer is never guessed: it is the last reading the rider entered plus the GPS distance of the rides
 * recorded on this bike since. Unrecorded riding is missing, so the result is a LOWER BOUND ("at least N km").
 */

export type MaintenanceKind =
  | 'CHAIN_LUBE'
  | 'ENGINE_OIL'
  | 'AIR_FILTER'
  | 'TYRES'
  | 'BRAKE_PADS'
  | 'BRAKE_FLUID'
  | 'COOLANT'
  | 'GENERAL_SERVICE'
  | 'CUSTOM';

export type IntervalSource = 'GENERIC' | 'RIDER';

export interface MaintenanceDefault {
  kind: Exclude<MaintenanceKind, 'CUSTOM'>;
  label: string;
  intervalKm: number | null;
  intervalDays: number | null;
  /** Off by default (e.g. coolant: only liquid-cooled bikes). */
  enabled: boolean;
  /** Where the interval comes from, shown to the rider. */
  basis: string;
}

/**
 * Generic defaults, labelled "generic — check your owner's manual" in the UI. The bike catalog has no per-model
 * manual intervals yet: sources for the founder's Guerrilla 450 conflict (5,000 vs 10,000 km; Royal Enfield's footnote:
 * oil and filter every 12 months whatever the distance), so no model-specific numbers are shipped (docs/research/app.md).
 */
export const GENERIC_MAINTENANCE: readonly MaintenanceDefault[] = [
  { kind: 'CHAIN_LUBE', label: 'Chain clean & lube', intervalKm: 500, intervalDays: null, enabled: true, basis: 'Indian owner practice: every 500–700 km and after wet rides (Team-BHP, Autocar India)' },
  { kind: 'ENGINE_OIL', label: 'Engine oil & filter', intervalKm: 5000, intervalDays: 365, enabled: true, basis: 'Generic: many Indian schedules use 3,000–10,000 km; most makers also say every 12 months' },
  { kind: 'GENERAL_SERVICE', label: 'General service', intervalKm: 5000, intervalDays: 180, enabled: true, basis: 'Generic: typical periodic-service spacing; your manual sets the real one' },
  { kind: 'AIR_FILTER', label: 'Air filter check', intervalKm: 10000, intervalDays: null, enabled: true, basis: 'Generic estimate; dusty roads need it sooner' },
  { kind: 'TYRES', label: 'Tyre check (tread, pressure)', intervalKm: 1000, intervalDays: 30, enabled: true, basis: 'Generic habit; tyres are replaced by wear, not by a fixed interval' },
  { kind: 'BRAKE_PADS', label: 'Brake pad check', intervalKm: 5000, intervalDays: null, enabled: true, basis: 'Generic estimate; pads are replaced by wear' },
  { kind: 'BRAKE_FLUID', label: 'Brake fluid replace', intervalKm: null, intervalDays: 730, enabled: true, basis: 'Every 2 years (Harley-Davidson and Suzuki service manuals); fluid absorbs water over time' },
  { kind: 'COOLANT', label: 'Coolant replace', intervalKm: 20000, intervalDays: 730, enabled: false, basis: 'Generic estimate; only liquid-cooled bikes — turn on if yours is' },
];

/** Chain lube after a ride tagged "rain": due once at least this far has been ridden since the last lube [estimate]. */
export const WET_CHAIN_KM = 150;
/** Uncalibrated odometers are assumed to read no lower than 6 % below GPS [estimate], for the lower bound. */
export const UNCALIBRATED_LOWER_FACTOR = 0.94;

export interface RideDistance {
  id: string;
  startedAt: string;
  distanceM: MeasuredValue;
  tags?: readonly string[] | undefined;
}

export interface OdometerAnchor {
  atIso: string;
  km: number;
}

export interface OdometerEstimate {
  /** At least this many km on the odometer. */
  atLeastKm: number;
  anchorKm: number;
  anchorAt: string;
  ridesSince: number;
  /** Rides since the anchor without a GPS distance (not counted). */
  ridesWithoutDistance: number;
}

const ms = (iso: string) => new Date(iso).getTime();

/** Ride km converted to odometer km as a lower bound (2 σ below the GPS value, calibration-aware). */
function lowerOdoKm(d: MeasuredValue, calibration: Calibration | null): number {
  if (d.value == null || d.confidence == null) return 0;
  const gpsKm = Math.max(0, d.value - 2 * gnssSdM(d)) / 1000;
  return calibration ? gpsKm / (calibration.factor + 2 * calibration.factorSd) : gpsKm * UNCALIBRATED_LOWER_FACTOR;
}

/** km ridden (lower bound) in rides that started after `sinceIso`. */
export function kmSinceLowerBound(rides: readonly RideDistance[], sinceIso: string, calibration: Calibration | null): { km: number; rides: number; withoutDistance: number } {
  let km = 0;
  let n = 0;
  let unknown = 0;
  for (const r of rides) {
    if (ms(r.startedAt) <= ms(sinceIso)) continue;
    n++;
    if (r.distanceM.value == null || r.distanceM.confidence == null) unknown++;
    km += lowerOdoKm(r.distanceM, calibration);
  }
  return { km, rides: n, withoutDistance: unknown };
}

export function estimateOdometer(anchors: readonly OdometerAnchor[], rides: readonly RideDistance[], calibration: Calibration | null): OdometerEstimate | null {
  const latest = [...anchors].sort((a, b) => ms(b.atIso) - ms(a.atIso))[0];
  if (!latest) return null;
  const since = kmSinceLowerBound(rides, latest.atIso, calibration);
  return { atLeastKm: latest.km + since.km, anchorKm: latest.km, anchorAt: latest.atIso, ridesSince: since.rides, ridesWithoutDistance: since.withoutDistance };
}

export interface MaintenanceItemLike {
  id: string;
  kind: MaintenanceKind;
  label: string;
  intervalKm: number | null;
  intervalDays: number | null;
  enabled: boolean;
}

export interface LastDone {
  doneAt: string;
  odometerKm: number | null;
}

export type DueState = 'DUE' | 'SOON' | 'OK' | 'NOT_SET';

export interface DueStatus {
  itemId: string;
  state: DueState;
  /** km left until due, at most (the real value can only be smaller because unrecorded riding is missing). */
  kmLeftAtMost: number | null;
  /** km ridden since it was done, at least. */
  kmSinceAtLeast: number | null;
  daysLeft: number | null;
  /** Local due date for the time part (ISO), for notifications. */
  dueAtIso: string | null;
  reasons: string[];
  /** 0..∞: share of the interval used (max of km and time); sorts the list. */
  used: number;
}

const DAY = 86_400_000;

/**
 * Due logic (features §5 A2). km: since-done ≥ max(odometer lower bound − done-at km, GPS km since done) — both lower
 * bounds, so DUE is certain once reached, and "km left" is an upper bound. Time: exact. SOON = within 10 % of the
 * interval (at least 100 km / 7 days). Wet rule: a ride tagged "rain" after the last chain lube makes the chain DUE
 * once ≥ 150 km have been ridden since.
 */
export function dueStatus(
  item: MaintenanceItemLike,
  last: LastDone | null,
  ctx: { odometer: OdometerEstimate | null; rides: readonly RideDistance[]; calibration: Calibration | null; now: Date },
): DueStatus {
  const base: DueStatus = { itemId: item.id, state: 'NOT_SET', kmLeftAtMost: null, kmSinceAtLeast: null, daysLeft: null, dueAtIso: null, reasons: [], used: -1 };
  if (!item.enabled || !last) return base;
  if (item.intervalKm == null && item.intervalDays == null) return base;
  const reasons: string[] = [];
  let state: DueState = 'OK';
  let used = 0;
  const worse = (s: DueState) => {
    const rank: Record<DueState, number> = { NOT_SET: 0, OK: 1, SOON: 2, DUE: 3 };
    if (rank[s] > rank[state]) state = s;
  };
  const gps = kmSinceLowerBound(ctx.rides, last.doneAt, ctx.calibration);
  let kmSince = gps.km;
  if (last.odometerKm != null && ctx.odometer && ms(ctx.odometer.anchorAt) >= ms(last.doneAt)) {
    kmSince = Math.max(kmSince, ctx.odometer.atLeastKm - last.odometerKm);
  }
  let kmLeft: number | null = null;
  if (item.intervalKm != null) {
    kmLeft = item.intervalKm - kmSince;
    used = Math.max(used, kmSince / item.intervalKm);
    if (kmLeft <= 0) {
      worse('DUE');
      reasons.push('distance reached');
    } else if (kmLeft <= Math.max(100, item.intervalKm * 0.1)) worse('SOON');
  }
  let daysLeft: number | null = null;
  let dueAtIso: string | null = null;
  if (item.intervalDays != null) {
    const due = ms(last.doneAt) + item.intervalDays * DAY;
    dueAtIso = new Date(due).toISOString();
    daysLeft = Math.ceil((due - ctx.now.getTime()) / DAY);
    used = Math.max(used, (ctx.now.getTime() - ms(last.doneAt)) / (item.intervalDays * DAY));
    if (due <= ctx.now.getTime()) {
      worse('DUE');
      reasons.push('time reached');
    } else if (daysLeft <= Math.max(7, item.intervalDays * 0.1)) worse('SOON');
  }
  if (item.kind === 'CHAIN_LUBE') {
    const wet = ctx.rides.some((r) => ms(r.startedAt) > ms(last.doneAt) && (r.tags ?? []).includes('rain'));
    if (wet && kmSince >= WET_CHAIN_KM) {
      worse('DUE');
      reasons.push('rode in rain since the last lube');
      used = Math.max(used, 1);
    }
  }
  return { itemId: item.id, state, kmLeftAtMost: kmLeft, kmSinceAtLeast: kmSince, daysLeft, dueAtIso, reasons, used };
}

/** Due list order: by how due (DUE, SOON, OK, NOT_SET), then by share of the interval used. Not a performance list. */
export function sortDue<T extends { status: DueStatus }>(rows: readonly T[]): T[] {
  const rank: Record<DueState, number> = { DUE: 0, SOON: 1, OK: 2, NOT_SET: 3 };
  return [...rows].sort((a, b) => rank[a.status.state] - rank[b.status.state] || b.status.used - a.status.used);
}

// ---------------------------------------------------------------------------------------------- documents

export type DocumentKind = 'INSURANCE' | 'PUC' | 'RC' | 'LICENCE' | 'OTHER';

export const DOCUMENT_LABEL: Record<DocumentKind, string> = {
  INSURANCE: 'Insurance',
  PUC: 'PUC certificate',
  RC: 'Registration (RC)',
  LICENCE: 'Driving licence',
  OTHER: 'Other document',
};

/** Days before expiry when a reminder fires (features §3.4). */
export const DOCUMENT_REMINDER_DAYS = [30, 7, 1, 0] as const;
/** Local hour reminders fire at. */
export const REMINDER_HOUR = 9;

/** Parses YYYY-MM-DD as a local calendar date (midnight local), or null. */
export function parseLocalDate(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
  return d;
}

export function formatLocalDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Whole local days from today to the expiry date (0 = expires today, negative = expired). */
export function daysUntil(expiresOn: string, now: Date): number | null {
  const d = parseLocalDate(expiresOn);
  if (!d) return null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((d.getTime() - today.getTime()) / DAY);
}

export function documentState(expiresOn: string, now: Date): DueState {
  const n = daysUntil(expiresOn, now);
  if (n == null) return 'NOT_SET';
  if (n < 0) return 'DUE';
  if (n <= 30) return 'SOON';
  return 'OK';
}

// ---------------------------------------------------------------------------------------------- notifications

export interface PlannedNotification {
  /** Stable id: re-planning produces the same ids, so syncing is idempotent. */
  id: string;
  at: Date;
  title: string;
  body: string;
}

export interface DocumentLike {
  id: string;
  kind: DocumentKind;
  label: string | null;
  expiresOn: string;
  bikeName: string | null;
}

/**
 * Local notifications to schedule (features §3.4/§5 A2): documents at 30/7/1/0 days before expiry and time-based
 * maintenance on its due date, all at 09:00 local; only future times. km-based items cannot be scheduled ahead (the
 * distance is unknown until ridden) — they are checked after each ride (`newlyDueKm`).
 */
export function planNotifications(
  docs: readonly DocumentLike[],
  maintenance: readonly { item: MaintenanceItemLike; status: DueStatus; bikeName: string }[],
  now: Date,
): PlannedNotification[] {
  const out: PlannedNotification[] = [];
  for (const d of docs) {
    const exp = parseLocalDate(d.expiresOn);
    if (!exp) continue;
    const name = d.label?.trim() || DOCUMENT_LABEL[d.kind];
    const of = d.bikeName ? ` for ${d.bikeName}` : '';
    for (const days of DOCUMENT_REMINDER_DAYS) {
      const at = new Date(exp.getFullYear(), exp.getMonth(), exp.getDate() - days, REMINDER_HOUR, 0, 0);
      if (at.getTime() <= now.getTime()) continue;
      out.push({
        id: `doc-${d.id}-${days}`,
        at,
        title: days === 0 ? `${name} expires today` : `${name} expires in ${days} day${days === 1 ? '' : 's'}`,
        body: `${name}${of} is valid until ${d.expiresOn}. Renew it in time.`,
      });
    }
  }
  for (const m of maintenance) {
    if (!m.item.enabled || m.status.dueAtIso == null || m.item.intervalDays == null) continue;
    const due = new Date(m.status.dueAtIso);
    const at = new Date(due.getFullYear(), due.getMonth(), due.getDate(), REMINDER_HOUR, 0, 0);
    if (at.getTime() <= now.getTime()) continue;
    out.push({ id: `mnt-${m.item.id}-${formatLocalDate(at)}`, at, title: `${m.item.label} due`, body: `${m.item.label} on ${m.bikeName} is due today by time (every ${m.item.intervalDays} days).` });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Items that became DUE by distance and were not announced yet for this service cycle (keyed by the last-done time). */
export function newlyDueKm(
  rows: readonly { item: MaintenanceItemLike; status: DueStatus; last: LastDone | null; notifiedFor: string | null }[],
): { itemId: string; cycleKey: string; label: string }[] {
  return rows
    .filter((r) => r.last && r.status.state === 'DUE' && r.status.kmLeftAtMost != null && (r.status.kmLeftAtMost <= 0 || r.status.reasons.includes('rode in rain since the last lube')))
    .map((r) => ({ itemId: r.item.id, cycleKey: r.last?.doneAt ?? '', label: r.item.label }))
    .filter((x) => rows.find((r) => r.item.id === x.itemId)?.notifiedFor !== x.cycleKey);
}
