/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
/**
 * v1.9 screens (A8 day/night, A7 climbs, A4 corner replay, A3 same road): flags, lazy same-road comparison, honesty
 * wording. The ride is the engine package's v1.9 fixture (core 0.3.0 output).
 */
import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import CornerDetailScreen from '@/features/analysis/CornerDetailScreen';
import SameRoadScreen from '@/features/sameRoad/SameRoadScreen';
import SummaryScreen from '@/features/summary/SummaryScreen';
import type { RideResult } from '@/engine/types';
import { engineFixture, withIdAndStart } from '@/test/fixtures';
import { collectText, createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

const RANKING_WORDS = /rank|leaderboard|percentile|fastest|slowest|beat|personal best/i;
const GRIP_SHARE = /\d+\s*%\s*(of\s*)?(your\s*)?grip|grip\s*(used|share)\s*\d/i;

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
    'ride/[rideId]/index': SummaryScreen,
    'ride/[rideId]/corner/[index]': CornerDetailScreen,
    'ride/[rideId]/same-road': SameRoadScreen,
  };
}

const allText = () => collectText(screen.toJSON());

const CURRENT = '01928f3e-7c1a-7b4e-9a2d-00000000003e';
const EARLIER = '01928f3e-7c1a-7b4e-9a2d-00000000003d';
const SELF_TEST = '01928f3e-7c1a-7b4e-9a2d-00000000003c';

async function seed(app: TestApp, mutate: (r: RideResult) => void = () => undefined): Promise<RideResult> {
  const earlier = withIdAndStart(engineFixture().rideResult, EARLIER, '2025-10-05T01:00:00.003Z');
  await app.services.rides.saveRideResult(earlier, { bikeId: null, isSelfTest: false });
  const selfTest = withIdAndStart(engineFixture().rideResult, SELF_TEST, '2025-10-05T03:00:00.000Z');
  await app.services.rides.saveRideResult(selfTest, { bikeId: null, isSelfTest: true });
  const cur = withIdAndStart(engineFixture().rideResult, CURRENT, '2025-10-06T01:00:00.000Z');
  mutate(cur);
  await app.services.rides.saveRideResult(cur, { bikeId: null, isSelfTest: false });
  return cur;
}

describe('ride summary: day/night and climbs', () => {
  it('shows both sections with confidence; GPS-only climbs say there is no barometer', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}` });
    expect(await screen.findByTestId('light-card')).toBeTruthy();
    expect(screen.getByTestId('light-day')).toBeTruthy();
    expect(collectText(screen.getByTestId('light-card'))).toMatch(/Daylight.*Civil twilight.*Night/s);
    expect(collectText(screen.getByTestId('light-card'))).toMatch(/Sun’s position only/);
    expect(collectText(screen.getByTestId('climbs-card'))).toMatch(/No sustained climbs/);
    expect(collectText(screen.getByTestId('climbs-source'))).toMatch(/no barometer/);
    // matched_runs is off by default: no card, and the comparison never runs.
    expect(screen.queryByTestId('same-road-card')).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    expect(app.engine.calls.some((c) => c.name === 'compareSameRoad')).toBe(false);
    app.db.close();
  });

  it('flags off hide the sections; a failed analysis says so instead of an empty section', async () => {
    const app = await createTestApp();
    await seed(app, (r) => {
      r.extras.analysisNotes = ['LIGHT_FAILED', 'CLIMBS_FAILED'];
    });
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}` });
    expect(collectText(await screen.findByTestId('light-unavailable'))).toMatch(/wasn’t available/);
    expect(collectText(screen.getByTestId('climbs-unavailable'))).toMatch(/wasn’t available/);
    await screen.unmount();

    await app.services.flags.setLocalOverride('daylight_stats', false);
    await app.services.flags.setLocalOverride('climbs', false);
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}` });
    expect(await screen.findByTestId('summary')).toBeTruthy();
    expect(screen.queryByTestId('light-card')).toBeNull();
    expect(screen.queryByTestId('climbs-card')).toBeNull();
    app.db.close();
  });
});

describe('same road (flag matched_runs)', () => {
  it('compares lazily with stored JSON text, excluding self-checks, and lists changes honestly', async () => {
    const app = await createTestApp();
    await app.services.flags.setLocalOverride('matched_runs', true);
    await seed(app);
    const reply = engineFixture().sameRoad;
    const c0 = reply.runs[0]!.corners[0]!;
    c0.apexSpeedMps = { ...c0.apexSpeedMps, previous: { value: null, confidence: null, sd: null }, delta: null, deltaSd: null, change: 'NOT_COMPARABLE' };
    const c3 = reply.runs[0]!.corners.find((c) => c.cornerIndex === 3)!;
    c3.apexSpeedMps = { ...c3.apexSpeedMps, delta: -2.03, deltaSd: 0.38, change: 'LOWER' };
    app.engine.sameRoad = reply;

    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}` });
    expect(await screen.findByTestId('summary')).toBeTruthy();
    await eventually(() => expect(collectText(screen.getByTestId('same-road-headline'))).toBe('Same road as 1 earlier ride'));
    const call = app.engine.calls.find((c) => c.name === 'compareSameRoad');
    const [current, previous] = call?.args as [unknown, unknown[]];
    expect(typeof current).toBe('string');
    expect(previous).toHaveLength(1);
    expect(previous.every((p) => typeof p === 'string')).toBe(true);
    expect(JSON.parse(previous[0] as string)).toMatchObject({ summary: { rideId: EARLIER } });
    expect(collectText(screen.getByTestId('same-road-card'))).toMatch(/your own runs only/);
    expect(allText()).not.toMatch(RANKING_WORDS);

    await fireEvent.press(screen.getByTestId('same-road-card'));
    expect(await screen.findByTestId('same-road')).toBeTruthy();
    expect(collectText(screen.getByTestId(`same-road-run-${EARLIER}`))).toMatch(/Earlier run · 5 Oct 2025/);
    expect(collectText(screen.getByTestId('same-road-corner-3'))).toMatch(/Lowest speed in the corner\s*:\s*lower\s+by \d+ km\/h \(± \d+ km\/h\)/);
    await fireEvent.press(screen.getByTestId('same-road-details-0'));
    const apex0 = collectText(screen.getByTestId('same-road-corner-0'));
    expect(apex0).toMatch(/Lowest speed in the corner\s+can’t compare/);
    expect(apex0).toMatch(/a value or its ± is missing/);
    expect(allText()).not.toMatch(/no change(?! *[a-z])/i);
    expect(allText()).not.toMatch(RANKING_WORDS);
    expect(allText()).not.toMatch(/\b\d+:\d\d\b/); // no times
    app.db.close();
  });

  it('the same-road screen explains that the flag is off', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}/same-road` });
    expect(await screen.findByText('Same-road comparison is off')).toBeTruthy();
    expect(app.engine.calls.some((c) => c.name === 'compareSameRoad')).toBe(false);
    app.db.close();
  });
});

describe('corner replay (flag corner_replay)', () => {
  it('draws the replay and g-g view with "acceleration used", never a grip percentage', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}/corner/0` });
    expect(await screen.findByTestId('corner-detail')).toBeTruthy();
    await eventually(() => expect(screen.getByTestId('corner-replay')).toBeTruthy());
    await fireEvent(screen.getByTestId('replay-layout'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 340, height: 400 } } });
    expect(screen.getByTestId('replay-chart-speed')).toBeTruthy();
    expect(screen.getByTestId('replay-chart-lean')).toBeTruthy();
    expect(screen.getByTestId('replay-gg')).toBeTruthy();
    const peak = collectText(screen.getByTestId('replay-peak'));
    expect(peak).toMatch(/Acceleration used \(peak/);
    expect(peak).toMatch(/≈0\.32\s+g\s+± 0\.02 g\s+◐/);
    const text = allText();
    expect(text).toMatch(/≈ bike lean \(est\.\) ± 2°/);
    expect(text).toMatch(/not a grip limit/);
    expect(text).not.toMatch(GRIP_SHARE);
    expect(collectText(screen.getByTestId('replay-readout'))).toMatch(/from entry/);
    app.db.close();
  });

  it('a pruned replay says it is no longer kept; flag off hides the card', async () => {
    const app = await createTestApp();
    await seed(app);
    await app.db.run("UPDATE ride_corner_traces SET trace = NULL, pruned_at = 'x' WHERE ride_id = ?", [CURRENT]);
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}/corner/1` });
    await eventually(() => expect(collectText(screen.getByTestId('corner-replay-unavailable'))).toMatch(/no longer kept.*Re-analyse/s));
    await screen.unmount();

    await app.services.flags.setLocalOverride('corner_replay', false);
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}/corner/1` });
    expect(await screen.findByTestId('corner-detail')).toBeTruthy();
    expect(screen.queryByTestId('corner-replay-card')).toBeNull();
    app.db.close();
  });

  it('a failed trace analysis says the replay was not available', async () => {
    const app = await createTestApp();
    await seed(app, (r) => {
      r.extras.cornerTraces = [];
      r.extras.analysisNotes = ['CORNER_TRACES_FAILED'];
    });
    await renderRouter(routes(app), { initialUrl: `/ride/${CURRENT}/corner/0` });
    expect(collectText(await screen.findByTestId('corner-replay-unavailable'))).toMatch(/wasn’t available/);
    app.db.close();
  });
});
