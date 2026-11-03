import { formatNumber, type Formatted, type Units } from './units';

/**
 * Formatters for A1/A2 (fuel, odometer, money). Odometer readings are taken and shown in km (Indian bikes), whatever
 * the units setting; mileage follows the setting (km/L or US mpg) and money is ₹.
 */
const KMPL_TO_MPG_US = 2.352145833;
const KM_PER_MI = 1.609344;

export function formatKmPerL(kmPerL: number, units: Units): Formatted {
  if (units === 'imperial') return { value: formatNumber(kmPerL * KMPL_TO_MPG_US, 1), unit: 'mpg (US)' };
  return { value: formatNumber(kmPerL, 1), unit: 'km/L' };
}

export function formatCostPerKm(rupeesPerKm: number, units: Units): Formatted {
  const v = units === 'imperial' ? rupeesPerKm * KM_PER_MI : rupeesPerKm;
  return { value: `₹${formatNumber(v, 2)}`, unit: units === 'imperial' ? 'per mi' : 'per km' };
}

export function formatRupees(v: number): string {
  return `₹${formatNumber(v, v < 1000 ? 2 : 0)}`;
}

export function formatOdometerKm(km: number): string {
  return `${formatNumber(Math.floor(km), 0)} km`;
}

/** "+3.1 %" / "−0.8 %" with the sign word handled by the caller. */
export function formatSignedPercent(ratio: number, decimals = 1): string {
  const v = Number((ratio * 100).toFixed(decimals));
  return `${v > 0 ? '+' : ''}${formatNumber(v, decimals)} %`;
}

/** Parses a rider-typed number ("12.5", "12,5", "4,120"): null when empty, NaN when invalid. */
export function parseNumberInput(s: string): number | null {
  const t = s.trim().replace(/\s/g, '');
  if (t === '') return null;
  // A single comma followed by 1–2 digits is a decimal comma; otherwise commas are thousands separators.
  const norm = /^\d+,\d{1,2}$/.test(t) ? t.replace(',', '.') : t.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(norm)) return Number.NaN;
  return Number(norm);
}

/** 0.1 when the rider typed a decimal (trip meters), else 1 (whole-km odometers). */
export function resolutionOf(s: string): 0.1 | 1 {
  return /[.,]\d$/.test(s.trim()) ? 0.1 : 1;
}

/** Local "YYYY-MM-DD" + "HH:MM" → ISO, or null. */
export function localDateTimeToIso(date: string, time: string): string | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const t = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!d || !t) return null;
  const v = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]));
  if (v.getMonth() !== Number(d[2]) - 1 || Number(t[1]) > 23 || Number(t[2]) > 59) return null;
  return v.toISOString();
}

export function localDateString(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function localTimeString(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "3 Nov 2026" in the device zone. */
export function formatLocalDay(iso: string): string {
  const d = new Date(iso);
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getDate()} ${M[d.getMonth()] ?? ''} ${d.getFullYear()}`;
}
