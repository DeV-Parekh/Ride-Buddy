import { createRideEngine, unavailableRideEngine } from '../createRideEngine';
import { FakeRideEngineNative } from '../mock/FakeRideEngineNative';
import type { CrashAlarmState } from '../RideEngine.types';

const state: CrashAlarmState = {
  phase: 'SENT', cause: 'CRASH', remainingS: null, countdownS: 30, startedAtUtcMs: 1, endedAtUtcMs: null, endReason: null, sentTo: 2,
  failed: 0, recipients: 2, message: 'SOS from Ride Buddy: …', armed: true, rideId: 'r',
};

describe('crash alarm + OBD live wrapper (2026-11-04)', () => {
  it('round-trips the contacts and parses status, test and live payloads strictly', async () => {
    const native = new FakeRideEngineNative();
    const e = createRideEngine(native, { validation: 'strict' });
    const saved = await e.setEmergencyContacts({ contacts: [{ name: 'Asha', phone: '+919876543210' }], riderName: 'Dev', consentGranted: true, consentNoticeVersion: 'v' });
    expect(saved.contacts).toHaveLength(1);
    expect(JSON.parse(native.calls.find((c) => c.method === 'setEmergencyContacts')?.args[0] as string)).toMatchObject({ riderName: 'Dev' });
    expect((await e.getCrashAlarmStatus()).setup).toMatchObject({ contacts: 1, consentGranted: true });
    expect(await e.testCrashAlarm()).toMatchObject({ phase: 'COUNTDOWN', cause: 'TEST', recipients: 1 });
    expect((await e.obdGetLive()).engineRpm).toBeNull();
    await expect(e.openCrashAlarmSettings('FULL_SCREEN_INTENT')).resolves.toBe(true);
    await e.crashAlarmOk();
    expect(native.calls.map((c) => c.method)).toContain('crashAlarmOk');
  });

  it('delivers onCrashAlarm events and drops malformed ones', () => {
    const native = new FakeRideEngineNative();
    const seen: CrashAlarmState[] = [];
    const violations: string[] = [];
    const e = createRideEngine(native, { validation: 'strict', onContractViolation: (w) => violations.push(w) });
    e.addListener('onCrashAlarm', (s) => seen.push(s));
    native.emit('onCrashAlarm', state);
    native.emit('onCrashAlarm', { ...state, phase: 'EXPLODED' });
    expect(seen).toEqual([state]);
    expect(violations).toEqual(['onCrashAlarm']);
  });

  it('maps engine rejections and is inert where there is no engine', async () => {
    const native = new FakeRideEngineNative();
    native.failNext('setEmergencyContacts', 'INVALID_ARGUMENT', 'emergency contacts: not a phone number');
    const e = createRideEngine(native, { validation: 'strict' });
    await expect(e.setEmergencyContacts({ contacts: [{ name: 'A', phone: '1' }], riderName: null, consentGranted: false, consentNoticeVersion: null })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const none = unavailableRideEngine();
    await expect(none.testCrashAlarm()).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
    await expect(none.crashAlarmOk()).resolves.toBeUndefined();
    await expect(none.openCrashAlarmSettings('APP_DETAILS')).resolves.toBe(false);
  });
});
