/** Duration and date formatters. Dates use the ride's IANA timezone when the runtime supports it. */
import { NO_VALUE } from './units';

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Clock style: "1:23:45" (≥ 1 h) or "23:45". */
export function formatClock(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return NO_VALUE;
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(sec)}` : `${pad2(m)}:${pad2(sec)}`;
}

/** Words: "2 h 05 min", "12 min", "45 s". */
export function formatDurationWords(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return NO_VALUE;
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const totalMin = Math.round(s / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h} h ${pad2(m)} min` : `${m} min`;
}

/** Ride offset "at 1:12:03" style, used for corners and events. */
export function formatOffset(offsetS: number): string {
  return formatClock(offsetS);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface LocalParts {
  year: number;
  month: number; // 1..12
  day: number;
  weekday: number; // 0 = Sunday
  hour: number;
  minute: number;
}

/**
 * Wall-clock parts of an instant in `timeZone`. Falls back to the device zone when the zone is unknown or the
 * runtime's Intl cannot handle it (research P11).
 */
/**
 * One formatter per zone (audit P5). Building an `Intl.DateTimeFormat` is the expensive part of `localParts` (it
 * loads the zone's rules), and the Journal formats each ride's date three times per render. `null` = the runtime
 * rejected the zone, so the device zone is used without retrying.
 */
const FORMATTERS = new Map<string, Intl.DateTimeFormat | null>();
const MAX_FORMATTERS = 64;

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  const hit = FORMATTERS.get(timeZone);
  if (hit !== undefined) return hit;
  let fmt: Intl.DateTimeFormat | null = null;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
  } catch {
    fmt = null;
  }
  if (FORMATTERS.size >= MAX_FORMATTERS) FORMATTERS.clear();
  FORMATTERS.set(timeZone, fmt);
  return fmt;
}

export function localParts(iso: string, timeZone: string | null | undefined): LocalParts | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = timeZone ? formatterFor(timeZone) : null;
  if (fmt) {
    try {
      const parts: Record<string, string> = {};
      for (const p of fmt.formatToParts(d)) parts[p.type] = p.value;
      const weekday = WEEKDAYS.indexOf(parts.weekday ?? '');
      const year = Number(parts.year);
      const month = Number(parts.month);
      const day = Number(parts.day);
      const hour = Number(parts.hour) % 24;
      const minute = Number(parts.minute);
      if ([year, month, day, hour, minute].every(Number.isFinite) && weekday >= 0) {
        return { year, month, day, weekday, hour, minute };
      }
    } catch {
      // fall through to the device zone
    }
  }
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    weekday: d.getDay(),
    hour: d.getHours(),
    minute: d.getMinutes(),
  };
}

/** "Sun 5 Oct 2026 · 06:30" */
export function formatRideDateTime(iso: string, timeZone: string | null | undefined): string {
  const p = localParts(iso, timeZone);
  if (!p) return NO_VALUE;
  return `${WEEKDAYS[p.weekday] ?? ''} ${p.day} ${MONTHS[p.month - 1] ?? ''} ${p.year} · ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** "5 Oct" */
export function formatShortDate(iso: string, timeZone: string | null | undefined): string {
  const p = localParts(iso, timeZone);
  if (!p) return NO_VALUE;
  return `${p.day} ${MONTHS[p.month - 1] ?? ''}`;
}

/** "October 2026", used for history section headers. */
export function formatMonthHeader(iso: string, timeZone: string | null | undefined): string {
  const FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const p = localParts(iso, timeZone);
  if (!p) return NO_VALUE;
  return `${FULL[p.month - 1] ?? ''} ${p.year}`;
}

/** Part of day for auto titles ("Morning ride"). */
export function partOfDay(hour: number): 'Early morning' | 'Morning' | 'Afternoon' | 'Evening' | 'Night' {
  if (hour < 5) return 'Night';
  if (hour < 8) return 'Early morning';
  if (hour < 12) return 'Morning';
  if (hour < 17) return 'Afternoon';
  if (hour < 21) return 'Evening';
  return 'Night';
}
