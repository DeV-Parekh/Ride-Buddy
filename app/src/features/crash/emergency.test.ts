import { createRideEngine, FakeRideEngineNative, type CrashAlarmStatus } from '@ride-engine';

import { migrate } from '@/data/migrations';
import { createConsentRepository } from '@/data/repositories/consentRepository';
import { createMetaRepository } from '@/data/repositories/metaRepository';
import { exportAllData, wipeAllData } from '@/data/privacy';
import type { RideEngineApi } from '@/engine/types';
import { createTestDb } from '@/test/betterSqliteDb';
import { FakeRideEngine } from '@/test/fakeRideEngine';

import {
  clearEngineEmergency,
  contactError,
  loadEmergency,
  normalizePhone,
  recordSosConsent,
  safetyEngine,
  saveEmergency,
  SOS_NOTICE_VERSION,
  syncEmergencyToEngine,
  whatHappens,
} from './emergency';

async function setup() {
  const db = createTestDb();
  await migrate(db);
  const meta = createMetaRepository(db);
  const consents = createConsentRepository(db, { appVersion: 't', installId: () => meta.installId() });
  const native = new FakeRideEngineNative();
  const engine = createRideEngine(native, { validation: 'strict' }) as unknown as RideEngineApi;
  return { db, meta, consents, native, engine };
}

describe('emergency contacts', () => {
  it('normalises phone numbers like the engine (PhoneNumbers.normalize)', () => {
    expect(normalizePhone(' +91 98765-43210 ')).toBe('+919876543210');
    expect(normalizePhone('(098) 765.43210')).toBe('09876543210');
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('+1234567890123456')).toBeNull();
    expect(normalizePhone('98765abc10')).toBeNull();
    expect(normalizePhone('++919876543210')).toBeNull();
  });

  it('validates a new contact against the list', () => {
    const list = [{ name: 'Asha', phone: '+91 98765 43210' }];
    expect(contactError({ name: '', phone: '9876543210' }, list)).toBe('name');
    expect(contactError({ name: 'Ravi', phone: '123' }, list)).toBe('phone');
    expect(contactError({ name: 'Ravi', phone: '+919876543210' }, list)).toBe('duplicate');
    expect(contactError({ name: 'Ravi', phone: '9123456789' }, list)).toBeNull();
    const five = Array.from({ length: 5 }, (_, i) => ({ name: `C${i}`, phone: `98765432${i}${i}` }));
    expect(contactError({ name: 'Ravi', phone: '9123456789' }, five)).toBe('too_many');
  });

  it('keeps contacts in app_meta (exported, wiped) and survives garbage', async () => {
    const { db, meta } = await setup();
    expect(await loadEmergency(meta)).toEqual({ contacts: [], riderName: null });
    await saveEmergency(meta, { contacts: [{ name: ' Asha ', phone: '+91 98765 43210' }], riderName: ' Dev ' });
    expect(await loadEmergency(meta)).toEqual({ contacts: [{ name: 'Asha', phone: '+919876543210' }], riderName: 'Dev' });
    const dump = await exportAllData(db, { appVersion: 't', exportedAt: 'now' });
    expect(JSON.stringify(dump.app_meta)).toContain('+919876543210');
    await wipeAllData(db);
    expect(await loadEmergency(meta)).toEqual({ contacts: [], riderName: null });
    await meta.set('emergency_contacts_v1', '{"contacts":[null,{"name":1},{"name":"A","phone":"9876543210"}]}');
    expect((await loadEmergency(meta)).contacts).toEqual([{ name: 'A', phone: '9876543210' }]);
    db.close();
  });

  it('sends the consent to the engine only when it was given for the current notice', async () => {
    const { db, meta, consents, native, engine } = await setup();
    await saveEmergency(meta, { contacts: [{ name: 'Asha', phone: '+919876543210' }], riderName: null });
    expect(await syncEmergencyToEngine(engine, meta, consents)).toBe(true);
    expect(native.sosConfig.consentGranted).toBe(false);
    await recordSosConsent(consents, true);
    await syncEmergencyToEngine(engine, meta, consents);
    expect(native.sosConfig).toMatchObject({ consentGranted: true, consentNoticeVersion: SOS_NOTICE_VERSION, contacts: [{ name: 'Asha', phone: '+919876543210' }] });
    // an older notice version does not count
    await consents.record('crash_detection', true, { version: 'old', sha256: 'x' });
    await syncEmergencyToEngine(engine, meta, consents);
    expect(native.sosConfig.consentGranted).toBe(false);
    // withdrawal is a new row
    await recordSosConsent(consents, true);
    await recordSosConsent(consents, false);
    await syncEmergencyToEngine(engine, meta, consents);
    expect(native.sosConfig.consentGranted).toBe(false);
    expect((await consents.history()).filter((c) => c.purpose === 'crash_detection').length).toBe(4);
    await clearEngineEmergency(engine);
    expect(native.sosConfig).toMatchObject({ contacts: [], consentGranted: false });
    db.close();
  });

  it('is a no-op on an engine without SOS support', async () => {
    const { db, meta, consents } = await setup();
    const plain = new FakeRideEngine();
    expect(safetyEngine(plain)).toBeNull();
    expect(await syncEmergencyToEngine(plain, meta, consents)).toBe(false);
    await expect(clearEngineEmergency(plain)).resolves.toBeUndefined();
    db.close();
  });

  it('says honestly what happens when an alarm expires', () => {
    const base: CrashAlarmStatus = {
      setup: {
        smsPermission: 'granted', telephony: true, fullScreenIntent: true, notifications: true, alarmChannelEnabled: true, alarmVolume: 5,
        alarmVolumeMax: 7, sdkInt: 34, contacts: 2, consentGranted: true, crashDetectionFlag: true,
      },
      alarm: null,
    };
    const ready = whatHappens(base, 2, true, true);
    expect(ready.ok).toBe(true);
    expect(ready.lines.join(' ')).toMatch(/sends the SOS SMS itself to 2 contacts.*delivery is not confirmed/);
    const noSms = whatHappens({ ...base, setup: { ...base.setup, smsPermission: 'denied', fullScreenIntent: false, alarmVolume: 0 } }, 2, true, true);
    expect(noSms.ok).toBe(false);
    expect(noSms.lines.join(' ')).toMatch(/SMS app opens with the SOS ready, and someone must press Send/);
    expect(noSms.lines.join(' ')).toMatch(/notification banner/);
    expect(noSms.lines.join(' ')).toMatch(/alarm volume is 0/);
    const off = whatHappens(null, 0, false, false);
    expect(off.lines.join(' ')).toMatch(/Crash detection is off.*consent is not given.*nobody would be texted/s);
  });
});
