/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Slot } from 'expo-router';
import { Text } from 'react-native';

import LiveRideScreen from '@/features/live/LiveRideScreen';
import StartRideScreen from '@/features/ride/StartRideScreen';
import { useLiveStore } from '@/engine/liveStore';
import { sampleLive } from '@/test/fakeRideEngine';
import { fixtureRideResult, withIdAndStart } from '@/test/fixtures';
import { createTestApp } from '@/test/renderHelpers';

function routes(Wrapper: (p: { children: React.ReactNode }) => React.ReactNode) {
  return {
    _layout: {
      default: () => (
        <Wrapper>
          <Slot />
        </Wrapper>
      ),
    },
    index: () => <Text>home</Text>,
    'ride/start': StartRideScreen,
    'ride/live': LiveRideScreen,
    'ride/[rideId]/index': () => <Text>summary screen</Text>,
    'settings/battery': () => <Text>battery guide</Text>,
  };
}

describe('pre-ride sheet', () => {
  it('starts a ride with a 0.6 s hold and opens the live screen', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/start' });
    expect(await screen.findByText('Hold to start')).toBeTruthy();
    const hold = screen.getByTestId('hold-start');
    await fireEvent(hold, 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(700);
    });
    expect(app.engine.calls.some((c) => c.name === 'startRide')).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect(await screen.findByTestId('live-screen')).toBeTruthy();
    app.db.close();
  });

  it('blocks Start while the battery is "Restricted" (research D-E) and offers the fix', async () => {
    const app = await createTestApp();
    app.engine.power.backgroundRestricted = true;
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/start' });
    expect(await screen.findByText('Fix the checks above')).toBeTruthy();
    expect(await screen.findByTestId('check-restricted')).toBeTruthy();
    await fireEvent(screen.getByTestId('hold-start'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(app.engine.calls.some((c) => c.name === 'startRide')).toBe(false);
    app.db.close();
  });

  it('maps an engine start error to a plain message', async () => {
    const app = await createTestApp();
    app.engine.failNext.startRide = 'FGS_START_NOT_ALLOWED';
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/start' });
    await screen.findByText('Hold to start');
    await fireEvent(screen.getByTestId('hold-start'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(700);
    });
    expect(await screen.findByTestId('start-error')).toHaveTextContent(/only allows starting a ride while Ride Buddy is on screen/);
    app.db.close();
  });
});

describe('live ride screen', () => {
  it('shows glanceable live values with honest confidence and stops with a 1.5 s hold', async () => {
    const app = await createTestApp();
    const { rideId } = await app.services.rideService.startRide({ bikeId: null, selfTest: false });
    useLiveStore.getState().setActiveRide(await app.engine.getActiveRide());
    useLiveStore.getState().setLive(sampleLive(rideId));
    app.engine.nextResult = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');

    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/live' });
    expect(await screen.findByTestId('live-screen')).toBeTruthy();
    expect(screen.getByTestId('live-speed')).toHaveTextContent('64');
    // medium-confidence lean gets the ≈ prefix and the side letter
    expect(screen.getByTestId('live-lean')).toHaveTextContent('L≈23°');
    expect(screen.getByTestId('live-distance')).toHaveTextContent(/64\.2/);
    expect(screen.getByText('effective lean (bike + rider) · medium')).toBeTruthy();
    // no speed maxima on the live screen
    expect(screen.queryByText(/max speed/i)).toBeNull();
    // the live feed is subscribed while focused
    expect(app.engine.listenerCount('onLiveMetrics')).toBe(1);

    await fireEvent(screen.getByTestId('hold-stop'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(app.engine.calls.some((c) => c.name === 'stopRide')).toBe(false);
    await act(async () => {
      jest.advanceTimersByTime(600);
    });
    expect(app.engine.calls.some((c) => c.name === 'stopRide')).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect(await screen.findByText('summary screen')).toBeTruthy();
    expect(await app.services.rides.getRide(rideId)).not.toBeNull();
    app.db.close();
  });

  it('shows the most severe warning in one banner row and updates on new ticks', async () => {
    const app = await createTestApp();
    const { rideId } = await app.services.rideService.startRide({ bikeId: null, selfTest: false });
    useLiveStore.getState().setActiveRide(await app.engine.getActiveRide());
    useLiveStore.getState().setLive(sampleLive(rideId));
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/live' });
    await screen.findByTestId('live-screen');
    await act(async () => {
      useLiveStore.getState().addWarning({ code: 'gnss_lost', severity: 'warn', rideId, atUtcMs: 1, details: {} });
      useLiveStore.getState().addWarning({ code: 'low_battery', severity: 'critical', rideId, atUtcMs: 2, details: { pct: 4 } });
      useLiveStore.getState().setLive(sampleLive(rideId, { speedMps: { value: 25, confidence: 'low', sd: 2 }, leanRad: { value: null, confidence: null, sd: null } }));
    });
    expect(screen.getByText('Battery low (4 %)')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByTestId('live-speed')).toHaveTextContent('90');
    expect(screen.getByTestId('live-lean')).toHaveTextContent('—');
    app.db.close();
  });

  it('pauses with a hold, not a tap (research D-B)', async () => {
    const app = await createTestApp();
    const { rideId } = await app.services.rideService.startRide({ bikeId: null, selfTest: false });
    useLiveStore.getState().setActiveRide(await app.engine.getActiveRide());
    useLiveStore.getState().setLive(sampleLive(rideId));
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/live' });
    const pause = await screen.findByTestId('hold-pause');
    await fireEvent.press(pause);
    expect(app.engine.calls.some((c) => c.name === 'pauseRide')).toBe(false);
    await fireEvent(pause, 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(900);
    });
    expect(app.engine.calls.some((c) => c.name === 'pauseRide')).toBe(true);
    app.db.close();
  });

  it('says so when no ride is recording', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ride/live' });
    expect(await screen.findByText('No ride in progress')).toBeTruthy();
    app.db.close();
  });
});
