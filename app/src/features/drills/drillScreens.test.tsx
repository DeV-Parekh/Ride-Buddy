/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
import { sampleBrakingDrillResult, type VoiceSettings } from '@ride-engine';
import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text } from 'react-native';

import { useLiveStore } from '@/engine/liveStore';
import BreaksVoiceSettingsScreen from '@/features/voice/BreaksVoiceSettingsScreen';
import { sampleLive } from '@/test/fakeRideEngine';
import { fixtureRideResult, withIdAndStart } from '@/test/fixtures';
import { collectText, createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

import DrillHomeScreen from './DrillHomeScreen';
import DrillResultScreen from './DrillResultScreen';
import DrillRunScreen from './DrillRunScreen';
import { createDrillStore } from './drillStore';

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
    'drills/index': DrillHomeScreen,
    'drills/braking': DrillRunScreen,
    'drills/[sessionId]': DrillResultScreen,
    'settings/breaks': BreaksVoiceSettingsScreen,
    index: () => <Text>home</Text>,
  };
}

async function drillApp() {
  const app = await createTestApp();
  const tested: VoiceSettings[] = [];
  Object.assign(app.engine, {
    analyzeBrakingDrill: (rideId: string) => Promise.resolve(sampleBrakingDrillResult(rideId)),
    setVoiceSettings: (s: VoiceSettings) => Promise.resolve(s),
    testVoicePrompt: (s: VoiceSettings) => {
      tested.push(s);
      return Promise.resolve({ outcome: 'SILENT_MODE' });
    },
  });
  return { app, tested };
}

const allText = () => collectText(screen.toJSON());

describe('A5 braking drill screens', () => {
  it('safety first: Start stays disabled until the rider confirms a safe place, then records a self-check drill', async () => {
    const { app } = await drillApp();
    await renderRouter(routes(app), { initialUrl: '/drills' });
    expect(await screen.findByTestId('drill-safety')).toBeTruthy();
    expect(allText()).toMatch(/Never on a public road or in traffic/);
    expect(screen.getByTestId('drill-start').props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(screen.getByTestId('drill-target-30'));
    await fireEvent.press(screen.getByTestId('drill-safe'));
    await fireEvent.press(screen.getByTestId('drill-start'));
    expect(await screen.findByTestId('drill-run')).toBeTruthy();
    expect(app.engine.active?.options.selfTest).toBe(true);
    expect(allText()).not.toMatch(/reaction/i);
    app.db.close();
  });

  it('guides live, counts stops, and ends the drill (keeping nothing) above 40 km/h', async () => {
    const { app } = await drillApp();
    const store = createDrillStore(app.db);
    const { rideId } = await app.services.rideService.startRide({ bikeId: null, selfTest: true });
    await store.setPending({ rideId, bikeId: null, targetKmh: 30, options: { targetSpeedMps: 30 / 3.6, phonePosition: 'TROUSER_POCKET' }, startedAt: '2026-11-04T06:00:00Z' });
    app.engine.nextResult = withIdAndStart(fixtureRideResult('short-no-corners'), rideId, '2026-11-04T06:00:00Z');
    const active = await app.engine.getActiveRide();
    await renderRouter(routes(app), { initialUrl: '/drills/braking' });
    expect(await screen.findByTestId('drill-run')).toBeTruthy();
    const feed = async (speed: number, over: Parameters<typeof sampleLive>[1] = {}): Promise<void> => {
      await act(async () => {
        useLiveStore.getState().setActiveRide(active);
        useLiveStore.getState().setLive(sampleLive(rideId, { movingTimeS: 120, speedMps: { value: speed, confidence: 'high', sd: 0.1 }, braking: { active: false, inCorner: false }, longAccelMps2: { value: 0, confidence: 'high', sd: 0.1 }, ...over }));
        await Promise.resolve();
      });
    };
    await eventually(async () => {
      await feed(0); // the screen subscribes once the pending drill is loaded
      expect(screen.getByTestId('drill-phase').props.children).toMatch(/Look ahead/);
    });
    await feed(8.4);
    await feed(5, { braking: { active: true, inCorner: false } });
    await feed(0.2);
    await eventually(() => expect(screen.getByTestId('drill-stops').props.children).toBe(1));
    await feed(11.7);
    await feed(11.8);
    expect(await screen.findByTestId('drill-aborted')).toBeTruthy();
    await eventually(async () => expect(await store.getPending()).toBeNull());
    expect(app.engine.calls.some((c) => c.name === 'deleteRawRide' && c.args[0] === rideId)).toBe(true);
    app.db.close();
  });

  it('shows measured stops with g and m/s², the cue, the own-history comparison and sourced context; jacket hides timing', async () => {
    const { app } = await drillApp();
    const store = createDrillStore(app.db);
    const s = await store.save({ rideId: 'r1', bikeId: null, targetKmh: 30, phonePosition: 'JACKET_POCKET', result: sampleBrakingDrillResult('r1', [3, 3.2, 3.1], 'JACKET_POCKET') });
    await renderRouter(routes(app), { initialUrl: `/drills/${s.id}` });
    expect(await screen.findByTestId('drill-result')).toBeTruthy();
    const t = allText();
    expect(t).toMatch(/3 measured stops/);
    expect(t).toMatch(/m\/s²/);
    expect(t).toMatch(/first drill from this speed/);
    expect(t).toMatch(/Sources:/);
    expect(t).toMatch(/not shown for a jacket pocket/);
    expect(t).not.toMatch(/reaction time [0-9]/i);
    expect(screen.queryByTestId('drill-build-0')).toBeNull();
    app.db.close();
  });
});

describe('A6 breaks & voice settings', () => {
  it('labels the reminder a time rule, gates voice by its flag, and explains a test that was not spoken', async () => {
    const { app, tested } = await drillApp();
    await renderRouter(routes(app), { initialUrl: '/settings/breaks' });
    expect(await screen.findByTestId('breaks-settings')).toBeTruthy();
    expect(allText()).toMatch(/This is a time rule/);
    expect(allText()).toMatch(/does not measure tiredness/);
    expect(screen.getByTestId('voice-on').props.accessibilityState).toMatchObject({ disabled: true }); // voice_prompts off by default
    await fireEvent.press(screen.getByTestId('break-interval-90'));
    await eventually(() => expect(screen.getByTestId('break-interval-90').props.accessibilityState).toMatchObject({ selected: true }));
    await fireEvent.press(screen.getByTestId('voice-test'));
    expect(await screen.findByTestId('voice-test-result')).toBeTruthy();
    expect(allText()).toMatch(/silent or vibrate/);
    expect(tested.at(-1)).toMatchObject({ breakIntervalMin: 90, voiceEnabled: true });
    app.db.close();
  });
});
