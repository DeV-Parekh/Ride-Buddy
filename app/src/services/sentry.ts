import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';

/**
 * Optional crash reporting (PHASE2_PLAN §2.4, research §9). Initialised only when the build has a DSN **and** the
 * rider granted `crash_reporting`. No PII, no traces, no screenshots; anything that looks like a coordinate is removed.
 */
let started = false;

const COORD = /-?\d{1,3}\.\d{4,}/g;

export function scrubCoordinates(s: string): string {
  return s.replace(COORD, '[redacted]');
}

function scrubDeep(v: unknown, depth = 0): unknown {
  if (depth > 6) return v;
  if (typeof v === 'string') return scrubCoordinates(v);
  if (typeof v === 'number') return Number.isFinite(v) && !Number.isInteger(v) && Math.abs(v) <= 180 ? 0 : v;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = /^(lat|lon|latitude|longitude|position|route|polyline|coordinates)$/i.test(k) ? '[redacted]' : scrubDeep(x, depth + 1);
    return out;
  }
  return v;
}

export function sentryDsn(): string | null {
  const dsn = (Constants.expoConfig?.extra as { sentryDsn?: unknown } | undefined)?.sentryDsn;
  return typeof dsn === 'string' && dsn !== '' ? dsn : null;
}

export function startCrashReporting(input: { consent: boolean; flagOn: boolean; release: string }): boolean {
  const dsn = sentryDsn();
  if (started || dsn === null || !input.consent || !input.flagOn) return started;
  Sentry.init({
    dsn,
    release: input.release,
    sendDefaultPii: false,
    tracesSampleRate: 0,
    attachScreenshot: false,
    attachViewHierarchy: false,
    enableAutoSessionTracking: false,
    beforeBreadcrumb: (b) => (b.category === 'console' ? null : (scrubDeep(b) as typeof b)),
    beforeSend: (event) => scrubDeep(event) as typeof event,
  });
  started = true;
  return true;
}

/** Withdrawn consent: stop sending (takes full effect on the next app start, when init is skipped). */
export async function stopCrashReporting(): Promise<void> {
  if (!started) return;
  await Sentry.close();
  started = false;
}

export function isCrashReportingStarted(): boolean {
  return started;
}
