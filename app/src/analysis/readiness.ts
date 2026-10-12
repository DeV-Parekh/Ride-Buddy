import type { PermissionsState, PowerStatus } from '@/engine/types';

export type CheckState = 'ok' | 'warn' | 'block';

export type CheckId = 'location' | 'gps' | 'notifications' | 'restricted' | 'battery' | 'powerSave' | 'storage' | 'consent';

export interface ReadinessCheck {
  id: CheckId;
  label: string;
  state: CheckState;
  detail: string;
  fix: 'requestLocation' | 'appSettings' | 'locationSettings' | 'requestNotifications' | 'batteryGuide' | 'notificationSettings' | 'privacy' | null;
}

const MIN_FREE_BYTES = 100 * 1024 * 1024;
/** 300 MB in the 1000-based units Android Settings uses (formatBytes matches). */
export const WARN_FREE_BYTES = 300 * 1000 * 1000;

/**
 * Pre-ride checks (research §7.3, D-E). Blocking: no precise location, location/GPS off, the battery "Restricted"
 * state (Android removes the foreground service), storage below the engine's 100 MB start limit, consent withdrawn.
 * Everything else only warns.
 */
export function readinessChecks(input: {
  permissions: PermissionsState | null;
  power: PowerStatus | null;
  freeBytes: number | null;
  recordingConsent: boolean;
}): ReadinessCheck[] {
  const { permissions: p, power, freeBytes } = input;
  const checks: ReadinessCheck[] = [];
  checks.push(
    input.recordingConsent
      ? { id: 'consent', label: 'Recording consent', state: 'ok', detail: 'Given', fix: null }
      : { id: 'consent', label: 'Recording consent', state: 'block', detail: 'Withdrawn — rides cannot be recorded', fix: 'privacy' },
  );
  if (p) {
    const loc = p.location;
    checks.push(
      loc === 'granted'
        ? { id: 'location', label: 'Precise location', state: 'ok', detail: 'Allowed', fix: null }
        : {
            id: 'location',
            label: 'Precise location',
            state: 'block',
            detail: loc === 'blocked' ? 'Blocked — allow it in app settings' : 'Needed for speed, distance and lean',
            fix: loc === 'blocked' ? 'appSettings' : 'requestLocation',
          },
    );
    checks.push(
      p.locationServicesEnabled && p.gpsProviderEnabled
        ? { id: 'gps', label: 'GPS', state: 'ok', detail: 'On', fix: null }
        : { id: 'gps', label: 'GPS', state: 'block', detail: 'Location is switched off', fix: 'locationSettings' },
    );
    checks.push(
      p.notifications === 'granted'
        ? { id: 'notifications', label: 'Notifications', state: 'ok', detail: 'Allowed', fix: null }
        : {
            id: 'notifications',
            label: 'Notifications',
            state: 'warn',
            detail: 'Recording still works, but you will not see its status or "interrupted" alerts',
            fix: p.notifications === 'blocked' ? 'notificationSettings' : 'requestNotifications',
          },
    );
  }
  if (power) {
    checks.push(
      power.backgroundRestricted
        ? { id: 'restricted', label: 'Battery restriction', state: 'block', detail: 'Battery usage is "Restricted" — Android would stop the recording', fix: 'batteryGuide' }
        : { id: 'restricted', label: 'Battery restriction', state: 'ok', detail: 'Not restricted', fix: null },
    );
    checks.push(
      power.ignoringBatteryOptimizations
        ? { id: 'battery', label: 'Battery optimisation', state: 'ok', detail: 'Ride Buddy is exempt', fix: null }
        : { id: 'battery', label: 'Battery optimisation', state: 'warn', detail: 'The phone may stop long recordings — run the battery guide', fix: 'batteryGuide' },
    );
    if (power.powerSaveMode) {
      checks.push({ id: 'powerSave', label: 'Battery saver', state: 'warn', detail: 'Battery saver is on; it can slow sensors and GPS', fix: null });
    }
  }
  if (freeBytes !== null) {
    checks.push(
      freeBytes < MIN_FREE_BYTES
        ? { id: 'storage', label: 'Storage', state: 'block', detail: 'Less than 100 MB free', fix: null }
        : freeBytes < WARN_FREE_BYTES
          ? { id: 'storage', label: 'Storage', state: 'warn', detail: 'Less than 300 MB free — a long ride may not fit', fix: null }
          : { id: 'storage', label: 'Storage', state: 'ok', detail: 'Enough free space', fix: null },
    );
  }
  return checks;
}

export function canStart(checks: readonly ReadinessCheck[]): boolean {
  return checks.every((c) => c.state !== 'block');
}
