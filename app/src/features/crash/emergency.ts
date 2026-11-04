/**
 * Emergency contacts and consent (d) for crash detection + SOS (ARCHITECTURE §2.3 and §6 (d), docs/research/app.md
 * §16). Kept on this phone only: the contacts live in `app_meta` (so "Export my data" includes them and "Delete all
 * data" wipes them), the consent is an append-only `consents` row (purpose `crash_detection`), and a copy of both goes
 * to the engine (`setEmergencyContacts`), which is what texts the contacts when an alarm expires — JS may be dead then.
 */
import type {
  CrashAlarmSettingsTarget,
  CrashAlarmState,
  CrashAlarmStatus,
  EmergencyContactsConfig,
  ObdLiveSnapshot,
} from '@ride-engine';

import type { ConsentRepository } from '@/data/repositories/consentRepository';
import type { MetaRepository } from '@/data/repositories/metaRepository';
import { sha256Hex } from '@/data/hash';
import type { RideEngineApi, Subscription } from '@/engine/types';

export const SOS_NOTICE_VERSION = 'sos-2026-11-1';

/** The consent text (d). Any wording change MUST bump SOS_NOTICE_VERSION (its hash is stored with the consent). */
export const SOS_NOTICE_TEXT = [
  'Crash detection and emergency SMS (experimental).',
  'While a ride you started is recording, Ride Buddy watches the phone’s motion and GPS speed for a likely crash: a hard impact, tumble or fall, then the bike stopping and no riding motion.',
  'It then sounds a 30-second alarm on this phone. If nobody holds “I’m OK”, Ride Buddy sends an SMS from this phone to the emergency contacts you list here, with your name, the time and your last GPS location as a map link. If riding at speed resumes, the alarm stops by itself.',
  'Your contacts’ names and numbers stay on this phone; they are not uploaded anywhere. SMS charges of your mobile plan apply.',
  'It can miss a crash (for example below 15 km/h, or a phone without GPS) and it can raise a false alarm. It is not an emergency service.',
  'You can withdraw this consent at any time here; nothing is armed or sent without it.',
].join('\n\n');

export const MAX_CONTACTS = 5;
const META_KEY = 'emergency_contacts_v1';

export interface EmergencyContact {
  name: string;
  phone: string;
}

export interface EmergencyData {
  contacts: EmergencyContact[];
  riderName: string | null;
}

/** Same rule as the engine (`PhoneNumbers.normalize`): optional `+`, 7–15 digits; spaces, dashes, dots, brackets dropped. */
export function normalizePhone(raw: string): string | null {
  const t = raw.trim();
  if (t === '') return null;
  const plus = t.startsWith('+');
  const body = (plus ? t.slice(1) : t).replace(/[\s\-.()]/g, '');
  if (!/^[0-9]{7,15}$/.test(body)) return null;
  return (plus ? '+' : '') + body;
}

export type ContactError = 'name' | 'phone' | 'duplicate' | 'too_many';

/** Validates one contact against the list (null = fine). */
export function contactError(c: EmergencyContact, others: readonly EmergencyContact[]): ContactError | null {
  if (c.name.trim() === '' || c.name.trim().length > 40) return 'name';
  const p = normalizePhone(c.phone);
  if (p === null) return 'phone';
  if (others.some((o) => normalizePhone(o.phone) === p)) return 'duplicate';
  if (others.length >= MAX_CONTACTS) return 'too_many';
  return null;
}

export async function loadEmergency(meta: MetaRepository): Promise<EmergencyData> {
  const raw = await meta.get(META_KEY);
  if (raw === null) return { contacts: [], riderName: null };
  try {
    const o = JSON.parse(raw) as Partial<EmergencyData>;
    const contacts = Array.isArray(o.contacts)
      ? (o.contacts as unknown[])
          .filter((c): c is EmergencyContact => typeof c === 'object' && c !== null && typeof (c as EmergencyContact).name === 'string' && typeof (c as EmergencyContact).phone === 'string')
          .slice(0, MAX_CONTACTS)
      : [];
    return { contacts, riderName: typeof o.riderName === 'string' && o.riderName.trim() !== '' ? o.riderName : null };
  } catch {
    return { contacts: [], riderName: null };
  }
}

export async function saveEmergency(meta: MetaRepository, d: EmergencyData): Promise<void> {
  await meta.set(META_KEY, JSON.stringify({ contacts: d.contacts.map((c) => ({ name: c.name.trim(), phone: normalizePhone(c.phone) ?? c.phone })), riderName: d.riderName?.trim() || null }));
}

/** The engine-side safety API, or null on an engine without it (older build, iOS, tests with the plain fake). */
export interface SafetyEngine {
  setEmergencyContacts(c: EmergencyContactsConfig): Promise<EmergencyContactsConfig>;
  getEmergencyContacts(): Promise<EmergencyContactsConfig>;
  getCrashAlarmStatus(): Promise<CrashAlarmStatus>;
  testCrashAlarm(): Promise<CrashAlarmState>;
  crashAlarmOk(): Promise<void>;
  openCrashAlarmSettings(t: CrashAlarmSettingsTarget): Promise<boolean>;
  obdGetLive(): Promise<ObdLiveSnapshot>;
  addListener(event: 'onCrashAlarm', cb: (s: CrashAlarmState) => void): Subscription;
}

const SAFETY_METHODS = ['setEmergencyContacts', 'getEmergencyContacts', 'getCrashAlarmStatus', 'testCrashAlarm', 'crashAlarmOk', 'openCrashAlarmSettings'] as const;

export function safetyEngine(e: RideEngineApi): SafetyEngine | null {
  const x = e as unknown as Record<string, unknown>;
  return SAFETY_METHODS.every((m) => typeof x[m] === 'function') ? (e as unknown as SafetyEngine) : null;
}

/** Pushes contacts + the current consent (d) to the engine. Returns false when this engine has no SOS support. */
export async function syncEmergencyToEngine(engine: RideEngineApi, meta: MetaRepository, consents: ConsentRepository): Promise<boolean> {
  const s = safetyEngine(engine);
  if (!s) return false;
  const d = await loadEmergency(meta);
  const c = (await consents.current()).crash_detection;
  const granted = c?.granted === true && c.noticeVersion === SOS_NOTICE_VERSION;
  await s.setEmergencyContacts({
    contacts: d.contacts.map((x) => ({ name: x.name, phone: normalizePhone(x.phone) ?? x.phone })),
    riderName: d.riderName,
    consentGranted: granted,
    consentNoticeVersion: granted ? SOS_NOTICE_VERSION : null,
  });
  return true;
}

/** Records consent (d) (append-only; withdrawal is a new row with granted = false). */
export async function recordSosConsent(consents: ConsentRepository, granted: boolean): Promise<void> {
  await consents.record('crash_detection', granted, { version: SOS_NOTICE_VERSION, sha256: await sha256Hex(SOS_NOTICE_TEXT) });
}

/** "Delete all data": the engine's copy of the contacts goes too. Never throws. */
export async function clearEngineEmergency(engine: RideEngineApi): Promise<void> {
  const s = safetyEngine(engine);
  if (!s) return;
  try {
    await s.setEmergencyContacts({ contacts: [], riderName: null, consentGranted: false, consentNoticeVersion: null });
  } catch {
    // engine unavailable: its file is removed with the app data on uninstall
  }
}

/** Plain-language checklist of what will happen when an alarm expires on this phone (honest, no guessing). */
export function whatHappens(status: CrashAlarmStatus | null, contacts: number, consent: boolean, flagOn: boolean): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  if (!flagOn) {
    lines.push('Crash detection is off (Settings → Feature flags). Nothing is watched during rides.');
    ok = false;
  }
  if (!consent) {
    lines.push('Your consent is not given: no ride is armed and nothing is sent.');
    ok = false;
  }
  if (contacts === 0) {
    lines.push('No emergency contacts: an alarm would sound, but nobody would be texted.');
    ok = false;
  }
  if (status) {
    const s = status.setup;
    if (!s.telephony) {
      lines.push('This phone cannot send SMS (no telephony). Only the alarm would sound.');
      ok = false;
    } else if (s.smsPermission === 'granted') {
      lines.push(`When the 30 s alarm ends, Ride Buddy sends the SOS SMS itself to ${contacts} contact${contacts === 1 ? '' : 's'} (SMS permission given). “Sent” means the network accepted it; delivery is not confirmed.`);
    } else {
      lines.push('No SMS permission: when the alarm ends, your SMS app opens with the SOS ready, and someone must press Send. Allow SMS below so Ride Buddy can send it for you.');
      ok = false;
    }
    if (!s.fullScreenIntent) {
      lines.push('Full-screen alarm not allowed: on a locked phone the alarm shows as a notification banner (sound and vibration still run). Allow it below.');
      ok = false;
    }
    if (!s.notifications || !s.alarmChannelEnabled) {
      lines.push('Notifications for the crash alarm are off: there is no lock-screen alarm or “I’m OK” button outside the app. Turn them on below.');
      ok = false;
    }
    if (s.alarmVolume === 0) {
      lines.push('The phone’s alarm volume is 0: the alarm would be silent (vibration only). Raise the alarm volume.');
      ok = false;
    }
  }
  return { ok, lines };
}
