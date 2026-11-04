/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
import { Slot } from 'expo-router';
import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Alert } from 'react-native';

import type { CrashAlarmState, CrashAlarmStatus, EmergencyContactsConfig, ObdLiveSnapshot } from '@ride-engine';

import BikeHealthScreen from '@/features/obd/BikeHealthScreen';
import EmergencyScreen from '@/features/crash/EmergencyScreen';
import FlagsSettingsScreen from '@/features/settings/FlagsSettingsScreen';
import { collectText, createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

const RANKING_WORDS = /rank|leaderboard|percentile|fastest|top speed|beat/i;

/** Adds the crash-alarm / OBD-live methods of the real engine to the app's fake engine. */
function withSafety(app: TestApp) {
  const e = app.engine as unknown as Record<string, unknown>;
  const state = { sos: null as EmergencyContactsConfig | null, tests: 0, ok: 0, perms: [] as string[] };
  const setup: CrashAlarmStatus['setup'] = {
    smsPermission: 'undetermined', telephony: true, fullScreenIntent: false, notifications: true, alarmChannelEnabled: true,
    alarmVolume: 4, alarmVolumeMax: 7, sdkInt: 35, contacts: 0, consentGranted: false, crashDetectionFlag: false,
  };
  e.setEmergencyContacts = (c: EmergencyContactsConfig) => {
    state.sos = c;
    setup.contacts = c.contacts.length;
    setup.consentGranted = c.consentGranted;
    return Promise.resolve(c);
  };
  e.getEmergencyContacts = () => Promise.resolve(state.sos);
  e.getCrashAlarmStatus = () => Promise.resolve({ setup: { ...setup }, alarm: null });
  e.testCrashAlarm = () => {
    state.tests++;
    const a: CrashAlarmState = {
      phase: 'COUNTDOWN', cause: 'TEST', remainingS: 30, countdownS: 30, startedAtUtcMs: 1, endedAtUtcMs: null, endReason: null, sentTo: 0,
      failed: 0, recipients: setup.contacts, message: null, armed: false, rideId: null,
    };
    return Promise.resolve(a);
  };
  e.crashAlarmOk = () => {
    state.ok++;
    return Promise.resolve();
  };
  e.openCrashAlarmSettings = () => Promise.resolve(true);
  e.obdGetLive = (): Promise<ObdLiveSnapshot> =>
    Promise.resolve({
      connected: true, supportedSignals: [1, 2, 13, 14], engineRpm: 1726, coolantTempC: 82, intakeAirTempC: null, throttlePct: null, engineLoadPct: null,
      mapPa: null, mafKgps: null, o2Voltage1V: null, stftPct: null, ltftPct: null, batteryV: null, vehicleSpeedMps: null, milOn: true, dtcCount: 1,
      timingAdvanceRad: null, runtimeS: null, adapterVoltageV: 12.7, ageMs: 100,
    });
  const origRequest = app.engine.requestPermission.bind(app.engine);
  e.requestPermission = (k: string) => {
    state.perms.push(k);
    return k === 'sms' || k === 'bluetooth' ? Promise.resolve('granted') : origRequest(k as never);
  };
  return state;
}

function routes(app: TestApp) {
  const { Wrapper } = app;
  return {
    _layout: {
      default: () => (
        <Wrapper>
          <Slot />
        </Wrapper>
      ),
    },
    'settings/emergency': EmergencyScreen,
    'settings/bike-health': BikeHealthScreen,
    'settings/flags': FlagsSettingsScreen,
  };
}

describe('Emergency & crash alarm screen', () => {
  it('adds validated contacts, records consent, syncs the engine and runs a test that sends nothing', async () => {
    const app = await createTestApp();
    const sos = withSafety(app);
    await renderRouter(routes(app), { initialUrl: '/settings/emergency' });
    expect(await screen.findByTestId('emergency-experimental')).toBeTruthy();
    await eventually(() => expect(collectText(screen.toJSON())).toMatch(/Crash detection is off/));

    await fireEvent.changeText(screen.getByTestId('emergency-name'), 'Asha');
    await fireEvent.changeText(screen.getByTestId('emergency-phone'), '123');
    await fireEvent.press(screen.getByTestId('emergency-add'));
    expect(screen.getByTestId('emergency-error')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('emergency-phone'), '+91 98765 43210');
    await fireEvent.press(screen.getByTestId('emergency-add'));
    await eventually(() => expect(sos.sos?.contacts).toEqual([{ name: 'Asha', phone: '+919876543210' }]));
    expect(sos.sos?.consentGranted).toBe(false);

    await fireEvent.press(screen.getByTestId('emergency-consent-toggle'));
    await eventually(() => expect(sos.sos?.consentGranted).toBe(true));
    expect((await app.services.consents.current()).crash_detection?.granted).toBe(true);

    await eventually(() => expect(screen.getByTestId('emergency-allow-sms')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('emergency-allow-sms'));
    await eventually(() => expect(sos.perms).toContain('sms'));
    expect(collectText(screen.toJSON())).toMatch(/Full-screen alarm/);

    await fireEvent.press(screen.getByTestId('emergency-test-button'));
    await eventually(() => expect(collectText(screen.getByTestId('emergency-alarm-state'))).toMatch(/Test running: 30 s left/));
    expect(sos.tests).toBe(1);
    await fireEvent.press(screen.getByTestId('emergency-ok'));
    await eventually(() => expect(sos.ok).toBe(1));
    expect(collectText(screen.toJSON())).not.toMatch(RANKING_WORDS);
    app.db.close();
  });

  it('explains when the build has no crash alarm', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app), { initialUrl: '/settings/emergency' });
    expect(await screen.findByText('Not available in this build')).toBeTruthy();
    app.db.close();
  });
});

describe('Feature flags: experimental toggles', () => {
  it('turns crash detection on only after the warning and tells the engine', async () => {
    const app = await createTestApp();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => {
      buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    });
    await renderRouter(routes(app), { initialUrl: '/settings/flags' });
    await fireEvent.press(await screen.findByTestId('flag-experimental-crash_detection'));
    await eventually(() => expect(app.services.flags.isOn('crash_detection')).toBe(true));
    expect(alert.mock.calls[0]?.[1]).toMatch(/False alarms are possible/);
    await eventually(() => expect(app.engine.calls.some((c) => c.name === 'setFeatureFlags' && (c.args[0] as { crash_detection: boolean }).crash_detection)).toBe(true));
    // off again needs no confirmation
    alert.mockClear();
    await fireEvent.press(screen.getByTestId('flag-experimental-crash_detection'));
    await eventually(() => expect(app.services.flags.isOn('crash_detection')).toBe(false));
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
    app.db.close();
  });
});

describe('Bike Health screen', () => {
  it('says it is off while the flag is off', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app), { initialUrl: '/settings/bike-health' });
    expect(await screen.findByTestId('bike-health-off')).toBeTruthy();
    app.db.close();
  });

  it('scans, connects, shows only supported values and explains fault codes', async () => {
    const app = await createTestApp();
    withSafety(app);
    await app.services.flags.setLocalOverride('obd_bike_health', true);
    const eng = app.engine as unknown as Record<string, unknown>;
    let state: 'IDLE' | 'POLLING' = 'IDLE';
    const status = () => ({ state, adapter: state === 'POLLING' ? { name: 'OBDII', elmVersion: 'ELM327 v1.5', isStn: false } : null, protocol: state === 'POLLING' ? '5' : null, supportedSignals: [1, 2, 13, 14], lastError: null });
    eng.obdGetStatus = () => Promise.resolve(status());
    eng.obdScan = () => Promise.resolve([{ address: 'AA:BB:CC:DD:EE:FF', name: 'OBDII', rssi: -60 }]);
    eng.obdConnect = () => {
      state = 'POLLING';
      return Promise.resolve();
    };
    eng.obdReadDtcs = () => Promise.resolve({ stored: ['P0115', 'P1693'], pending: ['P0130'] });

    await renderRouter(routes(app), { initialUrl: '/settings/bike-health' });
    await fireEvent.press(await screen.findByTestId('bike-health-scan'));
    await fireEvent.press(await screen.findByTestId('bike-health-candidate-AA:BB:CC:DD:EE:FF'));
    await eventually(() => expect(screen.getByTestId('bike-health-live')).toBeTruthy());
    await eventually(() => expect(collectText(screen.getByTestId('bike-health-live'))).toMatch(/1726 rpm/));
    const live = collectText(screen.getByTestId('bike-health-live'));
    expect(live).toMatch(/82 °C/);
    expect(live).toMatch(/12\.7\s+V/);
    expect(live).not.toMatch(/Throttle\s+\d/);
    expect(collectText(screen.getByTestId('bike-health-unsupported'))).toMatch(/Throttle position/);
    expect(collectText(screen.getByTestId('bike-health-gear'))).toMatch(/road speed/);
    expect(collectText(screen.getByTestId('bike-health-adapter'))).toMatch(/K-line/);

    await fireEvent.press(screen.getByTestId('bike-health-read-dtc'));
    await eventually(() => expect(screen.getByTestId('bike-health-code-P0115')).toBeTruthy());
    expect(collectText(screen.getByTestId('bike-health-code-P0115'))).toMatch(/Engine Coolant Temperature Sensor 1 Circuit/);
    expect(collectText(screen.getByTestId('bike-health-code-P1693'))).toMatch(/Manufacturer code/);
    expect(collectText(screen.getByTestId('bike-health-code-P0130'))).toMatch(/Pending/);
    expect(app.engine.calls.some((c) => c.name.toLowerCase().includes('clear'))).toBe(false);
    app.db.close();
  });
});
