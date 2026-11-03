/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
/**
 * Render counts of the corner replay (A4) with the React Compiler on, as in the APK (`perf` Jest project,
 * docs/research/audit-app.md). Scrubbing moves a shared value on the UI thread: 60 scrub frames must not re-render
 * React (only the release updates the readout) and must never rebuild a path.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Profiler } from 'react';
import { State } from 'react-native-gesture-handler';
import { fireGestureHandler, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';

import { formatRelTime } from '@/analysis/cornerTrace';
import { CornerReplay } from '@/features/analysis/CornerReplay';
import { collectText } from '@/test/renderHelpers';
import { engineFixture } from '@/test/fixtures';
import { createTestApp } from '@/test/renderHelpers';

const counts = new Map<string, number>();
const bump = (k: string) => {
  counts.set(k, (counts.get(k) ?? 0) + 1);
};

jest.mock('@/analysis/cornerTrace', () => {
  const actual = jest.requireActual<typeof import('@/analysis/cornerTrace')>('@/analysis/cornerTrace');
  return {
    ...actual,
    replayModel: (...a: Parameters<typeof actual.replayModel>) => {
      bump('replayModel');
      return actual.replayModel(...a);
    },
    seriesPaths: (...a: Parameters<typeof actual.seriesPaths>) => {
      bump('seriesPaths');
      return actual.seriesPaths(...a);
    },
    ggPaths: (...a: Parameters<typeof actual.ggPaths>) => {
      bump('ggPaths');
      return actual.ggPaths(...a);
    },
    readoutAt: (...a: Parameters<typeof actual.readoutAt>) => {
      bump('readoutAt');
      return actual.readoutAt(...a);
    },
  };
});

describe('corner replay render counts (React Compiler on)', () => {
  it('runs with the React Compiler applied to app code', () => {
    const src = String(jest.requireActual<{ CornerReplay: () => unknown }>('@/features/analysis/CornerReplay').CornerReplay);
    expect(src).toMatch(/compilerRuntime|_c\(/);
  });

  it('60 scrub frames and a replay re-render nothing per frame and never rebuild a path', async () => {
    const app = await createTestApp();
    const r = engineFixture().rideResult;
    const corner = r.corners[2]!;
    const trace = r.extras.cornerTraces[2]!;
    await render(
      <app.Wrapper>
        <Profiler id="replay" onRender={() => bump('commit')}>
          <CornerReplay trace={trace} corner={corner} units="metric" leanMethod="KINEMATIC" bikeLeanMethod="ESTIMATED" />
        </Profiler>
      </app.Wrapper>,
    );
    await fireEvent(screen.getByTestId('replay-layout'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 400 } } });
    expect(screen.getByTestId('replay-chart-g')).toBeTruthy();
    const afterMount = Object.fromEntries(counts);
    // Built once: 4 time-chart lines (speed, bike lean, effective lean, long g, lat g = 5) and the g-g trajectory.
    expect(afterMount.seriesPaths).toBe(5);
    expect(afterMount.ggPaths).toBe(1);
    counts.clear();

    const frames = Array.from({ length: 60 }, (_, i) => ({ state: State.ACTIVE, x: 6 * i, y: 40 }));
    fireGestureHandler(getByGestureTestId('replay-scrub'), [{ state: State.BEGAN, x: 0, y: 40 }, ...frames, { state: State.END, x: 360, y: 40 }]);
    await fireEvent(screen.getByTestId('replay-layout'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 400 } } }); // flush
    const scrub = Object.fromEntries(counts);
    console.log(`[perf] 60 scrub frames → ${JSON.stringify(scrub)}`);
    // The release updates the readout once (one commit); no frame re-renders and no path is rebuilt.
    expect(scrub.commit ?? 0).toBeLessThanOrEqual(1);
    expect(scrub.seriesPaths ?? 0).toBe(0);
    expect(scrub.ggPaths ?? 0).toBe(0);
    expect(scrub.replayModel ?? 0).toBe(0);
    expect(scrub.readoutAt ?? 0).toBeLessThanOrEqual(1);
    // The gesture really moved the cursor: released at x = 354 of 360, the readout shows that sample.
    const at = Math.round((354 / 360) * (trace.confidence.length - 1));
    const lastRel = trace.startOffsetS - corner.entry.offsetS + at * trace.sampleIntervalS;
    expect(collectText(screen.getByTestId('replay-readout'))).toContain(`${formatRelTime(lastRel)} from entry`);
    counts.clear();

    await fireEvent.press(screen.getByTestId('replay-play'));
    const play = Object.fromEntries(counts);
    console.log(`[perf] replay → ${JSON.stringify(play)}`);
    expect(play.commit ?? 0).toBeLessThanOrEqual(1);
    expect(play.seriesPaths ?? 0).toBe(0);
    app.db.close();
  });
});
