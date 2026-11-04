/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text } from 'react-native';

import AnalysisScreen from '@/features/analysis/AnalysisScreen';
import CornerDetailScreen from '@/features/analysis/CornerDetailScreen';
import CornersScreen from '@/features/analysis/CornersScreen';
import HistoryScreen from '@/features/history/HistoryScreen';
import HomeScreen from '@/features/home/HomeScreen';
import ProgressScreen from '@/features/progress/ProgressScreen';
import PrivacySettingsScreen from '@/features/settings/PrivacySettingsScreen';
import SettingsScreen from '@/features/settings/SettingsScreen';
import SummaryScreen from '@/features/summary/SummaryScreen';
import { useLiveStore } from '@/engine/liveStore';
import { fixtureRideResult, fixtureRolling, withIdAndStart } from '@/test/fixtures';
import { collectText, createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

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
    index: HomeScreen,
    history: HistoryScreen,
    progress: ProgressScreen,
    settings: SettingsScreen,
    'settings/privacy': PrivacySettingsScreen,
    'settings/battery': () => <Text>battery guide</Text>,
    'ride/start': () => <Text>start sheet</Text>,
    'ride/recover': () => <Text>recover screen</Text>,
    'ride/[rideId]/index': SummaryScreen,
    'ride/[rideId]/analysis': AnalysisScreen,
    'ride/[rideId]/corners': CornersScreen,
    'ride/[rideId]/corner/[index]': CornerDetailScreen,
    'ride/[rideId]/map': () => <Text>map</Text>,
  };
}

const RANKING_WORDS = /rank|leaderboard|percentile|fastest|top speed|beat/i;

function allText(): string {
  return collectText(screen.toJSON());
}

async function seed(app: TestApp) {
  const pocket = fixtureRideResult('pocket-twisty');
  app.engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: fixtureRolling('ALL_TIME') };
  await app.services.rideService.persistResult(pocket);
  await app.services.rideService.persistResult(fixtureRideResult('no-gnss'));
  return pocket.summary.rideId;
}

describe('ride summary', () => {
  it('shows key stats with confidence, the data-quality card, and speed only in the collapsed table', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${id}` });
    expect(await screen.findByTestId('summary')).toBeTruthy();
    expect(screen.getByTestId('data-quality')).toBeTruthy();
    expect(screen.getByTestId('stat-distance')).toBeTruthy();
    expect(screen.getByTestId('route-sketch')).toBeTruthy();
    expect(screen.getByText('Map preview unavailable in this build')).toBeTruthy();
    expect(screen.queryByText('Max speed')).toBeNull();
    await fireEvent.press(screen.getByTestId('full-stats-toggle'));
    expect(screen.getByText('Max speed')).toBeTruthy();
    expect(allText()).not.toMatch(RANKING_WORDS);
    app.db.close();
  });

  it('handles a ride without GPS honestly', async () => {
    const app = await createTestApp();
    await seed(app);
    const id = fixtureRideResult('no-gnss').summary.rideId;
    await renderRouter(routes(app), { initialUrl: `/ride/${id}` });
    expect(await screen.findByTestId('route-none')).toBeTruthy();
    expect(screen.getByText('No GPS route recorded')).toBeTruthy();
    expect(screen.getAllByText('no GPS fix').length).toBeGreaterThan(0);
    app.db.close();
  });

  it('deletes a ride after a two-step hold', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${id}` });
    await fireEvent.press(await screen.findByTestId('delete-ride'));
    await fireEvent(screen.getByTestId('delete-confirm'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(1300);
    });
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect(await app.services.rides.getRide(id)).toBeNull();
    expect(app.engine.calls.some((c) => c.name === 'deleteRawRide' && c.args[0] === id)).toBe(true);
    app.db.close();
  });

  it('changing the bike re-analyses with its tyres in one tap; a failure keeps the old bike and says so', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    const passion = await app.services.bikes.upsert({ make: 'Hero', model: 'Passion Pro', variant: null, year: 2024, nickname: null, catalogId: 'hero-passion-pro' });
    app.engine.nextResult = fixtureRideResult('pocket-twisty');
    await renderRouter(routes(app), { initialUrl: `/ride/${id}` });
    await fireEvent.press(await screen.findByText('Change bike'));

    // The raw recording is gone: nothing changes, and the message says why.
    app.engine.failNext.reanalyzeRide = 'NOT_FOUND';
    await fireEvent.press(await screen.findByTestId(`change-bike-${passion}`));
    await eventually(() => expect(allText()).toMatch(/no longer on the phone.*The bike was not changed/s));
    expect((await app.services.rides.getRide(id))?.bikeId).toBeNull();

    await fireEvent.press(screen.getByTestId(`change-bike-${passion}`));
    await eventually(() => expect(allText()).toMatch(/Bike changed to .*Passion Pro.*recomputed for its tyres/s));
    expect((await app.services.rides.getRide(id))?.bikeId).toBe(passion);
    const calls = app.engine.calls.filter((c) => c.name === 'reanalyzeRide');
    expect(calls.at(-1)?.args[2]).toEqual({ bikeId: passion, bike: { tyreFrontWidthMm: 80, tyreRearWidthMm: 80, leanClass: 'COMMUTER' } });
    app.db.close();
  });
});

describe('Bike Riding Analysis', () => {
  it('shows the style card, corners, events and insights without rankings', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${id}/analysis` });
    expect(await screen.findByTestId('style-card')).toBeTruthy();
    expect(screen.getByTestId('trait-overallSmoothness')).toBeTruthy();
    expect(screen.getByTestId('braking-timing')).toBeTruthy();
    expect(screen.getByTestId('corner-chart')).toBeTruthy();
    expect(screen.getByTestId('lean-histogram')).toBeTruthy();
    expect(screen.getByTestId('events-timeline')).toBeTruthy();
    expect(screen.getByTestId('insights')).toBeTruthy();
    const insights = fixtureRideResult('pocket-twisty').style.insights;
    for (const i of insights) expect(screen.getByTestId(`insight-${i.key}`)).toBeTruthy();
    expect(allText()).not.toMatch(RANKING_WORDS);
    app.db.close();
  });

  it('lists corners chronologically and sorts by lean, never by speed', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${id}/corners` });
    expect(await screen.findByTestId('corners')).toBeTruthy();
    expect(screen.queryByText(/fastest|speed/i)).toBeNull();
    await fireEvent.press(screen.getByTestId('corner-sort-lean'));
    expect(screen.getByTestId('corner-sort-lean').props.accessibilityState).toMatchObject({ selected: true });
    app.db.close();
  });

  it('explains a corner in plain words', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    const c = fixtureRideResult('pocket-twisty').corners[0]!;
    await renderRouter(routes(app), { initialUrl: `/ride/${id}/corner/${c.index}` });
    expect(await screen.findByTestId('corner-detail')).toBeTruthy();
    expect(screen.getByTestId('corner-braking')).toBeTruthy();
    app.db.close();
  });
});

describe('Home, History, Progress', () => {
  it('Home shows Start, readiness chips, the last ride and the unfinished-ride card', async () => {
    const app = await createTestApp();
    await seed(app);
    useLiveStore.getState().setUnfinished([{ rideId: 'u', startedAtUtcMs: 1, lastSampleUtcMs: 2, recordedS: 1500, segmentCount: 1, totalBytes: 10, canResume: true, reason: 'PROCESS_DIED' }]);
    await renderRouter(routes(app), { initialUrl: '/' });
    expect(await screen.findByTestId('home-start')).toBeTruthy();
    expect(await screen.findByTestId('home-last-ride')).toBeTruthy();
    expect(screen.getByText('Unfinished ride')).toBeTruthy();
    expect(await screen.findByText('GPS ready')).toBeTruthy();
    app.db.close();
  });

  it('Home disables Start when recording consent was withdrawn', async () => {
    const app = await createTestApp();
    await app.services.consents.record('ride_recording', false, { version: 't', sha256: 'x' });
    await renderRouter(routes(app), { initialUrl: '/' });
    expect(await screen.findByText(/Recording consent was withdrawn/)).toBeTruthy();
    expect(screen.getByTestId('home-start').props.accessibilityState).toMatchObject({ disabled: true });
    app.db.close();
  });

  it('History groups rides by month and has an empty state', async () => {
    const empty = await createTestApp();
    await renderRouter(routes(empty), { initialUrl: '/history' });
    expect(await screen.findByText('No rides yet')).toBeTruthy();
    empty.db.close();

    const app = await createTestApp();
    const base = fixtureRideResult('pocket-twisty');
    await app.services.rideService.persistResult(withIdAndStart(base, '0192dddd-0000-7000-8000-000000000001', '2026-09-10T03:00:00.000Z'));
    await app.services.rideService.persistResult(withIdAndStart(base, '0192dddd-0000-7000-8000-000000000002', '2026-10-02T03:00:00.000Z'));
    await renderRouter(routes(app), { initialUrl: '/history' });
    expect(await screen.findByText('OCTOBER 2026')).toBeTruthy();
    expect(screen.getByText('SEPTEMBER 2026')).toBeTruthy();
    app.db.close();
  });

  it('Progress shows own totals and trends with no speed aggregates', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: '/progress' });
    expect(await screen.findByTestId('progress')).toBeTruthy();
    expect(screen.getByText('Totals')).toBeTruthy();
    expect(allText()).not.toMatch(/speed|km\/h/i);
    expect(allText()).not.toMatch(RANKING_WORDS);
    app.db.close();
  });
});

describe('Privacy', () => {
  it('deletes all data only after typing DELETE and holding', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: '/settings/privacy' });
    const hold = await screen.findByTestId('delete-all');
    expect(hold.props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.changeText(screen.getByTestId('delete-all-text'), 'delete');
    await fireEvent(screen.getByTestId('delete-all'), 'pressIn');
    await act(async () => {
      jest.advanceTimersByTime(1300);
    });
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect((await app.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM rides'))?.n).toBe(0);
    expect((await app.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM settings'))?.n).toBe(0);
    expect(app.engine.calls.filter((c) => c.name === 'deleteRawRide').length).toBeGreaterThanOrEqual(2);
    app.db.close();
  });

  it('withdrawing recording consent is one tap and recorded append-only', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app), { initialUrl: '/settings/privacy' });
    await fireEvent.press(await screen.findByTestId('consent-recording-toggle'));
    await eventually(async () => {
      expect((await app.services.consents.current()).ride_recording?.granted).toBe(false);
    });
    expect((await app.services.consents.history()).length).toBe(2);
    app.db.close();
  });
});
