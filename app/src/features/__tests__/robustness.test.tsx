/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
/** Crash paths and engine-side endings (app audit R1–R3, docs/research/audit-app.md). */
import fs from 'node:fs';
import path from 'node:path';

import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text } from 'react-native';

import * as LiveRoute from '@/app/ride/live';
import * as SummaryRoute from '@/app/ride/[rideId]/index';
import { warningText } from '@/analysis/dataQuality';
import { useLiveStore } from '@/engine/liveStore';
import type { WarningEvent } from '@/engine/types';
import { fixtureRideResult } from '@/test/fixtures';
import { createTestApp, type TestApp } from '@/test/renderHelpers';

function routes(app: TestApp) {
  return {
    _layout: {
      default: () => (
        <app.Wrapper>
          <Slot />
        </app.Wrapper>
      ),
    },
    index: () => <Text>garage</Text>,
    history: () => <Text>journal</Text>,
    'ride/live': LiveRoute,
    'ride/[rideId]/index': SummaryRoute,
  };
}

describe('error boundaries (audit R1)', () => {
  it('a stored ride in an unexpected shape shows a recoverable error screen instead of closing the app', async () => {
    const app = await createTestApp();
    const r = fixtureRideResult('pocket-twisty');
    await app.services.rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    // An older or damaged row: the data-quality block is missing.
    await app.db.run("UPDATE rides SET summary = json_remove(summary, '$.dataQuality') WHERE id = ?", [r.summary.rideId]);
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await renderRouter(routes(app), { initialUrl: `/ride/${r.summary.rideId}` });
    expect(await screen.findByTestId('route-error')).toBeTruthy();
    expect(screen.getByText('This screen could not be shown')).toBeTruthy();
    quiet.mockRestore();
    app.db.close();
  });

  it('every route file exports an ErrorBoundary', () => {
    const dir = path.resolve(__dirname, '../../app');
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx') && (!f.endsWith('_layout.tsx') || f === '_layout.tsx'));
    expect(files.length).toBeGreaterThan(30);
    const missing = files.filter((f) => !/export \{ \w+ as ErrorBoundary \}/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(missing).toEqual([]);
    expect(typeof (LiveRoute as { ErrorBoundary?: unknown }).ErrorBoundary).toBe('function');
  });
});

describe('the engine ends a ride on its own (audit R2)', () => {
  it('the live screen says the ride ended and opens its summary, instead of "No ride in progress"', async () => {
    const app = await createTestApp();
    const r = fixtureRideResult('pocket-twisty');
    await app.services.rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    useLiveStore.getState().setLastFinished(r.summary.rideId);
    await renderRouter(routes(app), { initialUrl: '/ride/live' });
    expect(await screen.findByText('The ride has ended')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('live-open-summary'));
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect(await screen.findByTestId('summary')).toBeTruthy();
    app.db.close();
  });

  it('a new ride clears the old "ride has ended" notice', async () => {
    useLiveStore.getState().reset();
    useLiveStore.getState().setLastFinished('old');
    useLiveStore.getState().setActiveRide({ rideId: 'new', state: 'RECORDING', startedAtUtcMs: 1, lastLive: null } as never);
    expect(useLiveStore.getState().lastFinishedRideId).toBeNull();
  });
});

describe('warnings from a newer engine (audit R3)', () => {
  it('an unknown warning code still shows a readable banner text', () => {
    const w = { code: 'brand_new_code', severity: 'warn', rideId: 'x', atUtcMs: 1, details: {} } as unknown as WarningEvent;
    expect(warningText(w)).toBe('Recording warning: brand new code');
  });
});
