/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text, View } from 'react-native';

import { useTheme } from '@/design/theme';
import AtlasScreen from '@/features/atlas/AtlasScreen';
import { AppThemeProvider } from '@/features/boot/AppThemeProvider';
import HomeScreen from '@/features/home/HomeScreen';
import ProgressScreen from '@/features/progress/ProgressScreen';
import SummaryScreen from '@/features/summary/SummaryScreen';
import { fixtureRideResult, fixtureRolling } from '@/test/fixtures';
import { collectText, createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

function ThemeProbe() {
  const { scheme } = useTheme();
  return <View testID="probe" accessibilityLabel={scheme} />;
}

function routes(app: TestApp) {
  const { Wrapper } = app;
  return {
    _layout: {
      default: () => (
        <Wrapper>
          <AppThemeProvider>
            <ThemeProbe />
            <Slot />
          </AppThemeProvider>
        </Wrapper>
      ),
    },
    index: HomeScreen,
    atlas: AtlasScreen,
    progress: ProgressScreen,
    settings: () => <Text>settings hub</Text>,
    'ride/start': () => <Text>start sheet</Text>,
    'ride/[rideId]/index': SummaryScreen,
    'ride/[rideId]/analysis': () => <Text>analysis</Text>,
    'ride/[rideId]/map': () => <Text>map</Text>,
  };
}

const RANKING_WORDS = /rank|leaderboard|percentile|fastest|top speed|beat/i;

async function seed(app: TestApp) {
  const pocket = fixtureRideResult('pocket-twisty');
  app.engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: fixtureRolling('ALL_TIME') };
  await app.services.rideService.persistResult(pocket);
  return pocket.summary.rideId;
}

describe('round-5 redesign', () => {
  it('Garage shows the bike stage with the distance ridden on drums', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: '/' });
    expect(await screen.findByTestId('garage-stage')).toBeTruthy();
    await eventually(() => expect(screen.getByTestId('garage-odo').props.accessibilityLabel).toMatch(/^Ridden \d/));
    expect(screen.getByTestId('home-start')).toBeTruthy();
    app.db.close();
  });

  it('Atlas has an honest empty state, then own totals with no rankings', async () => {
    const empty = await createTestApp();
    await renderRouter(routes(empty), { initialUrl: '/atlas' });
    expect(await screen.findByText('Your map is still in the fog')).toBeTruthy();
    empty.db.close();

    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: '/atlas' });
    expect(await screen.findByTestId('atlas')).toBeTruthy();
    await eventually(() => expect(screen.getByTestId('atlas-rides')).toBeTruthy());
    expect(screen.queryByText('Your map is still in the fog')).toBeNull();
    expect(collectText(screen.toJSON())).not.toMatch(RANKING_WORDS);
    app.db.close();
  });

  it('Rider shows the licence and switches theme with one tap', async () => {
    const app = await createTestApp();
    await seed(app);
    await renderRouter(routes(app), { initialUrl: '/progress' });
    expect(await screen.findByTestId('rider-licence')).toBeTruthy();
    expect(screen.getByTestId('rider-theme-ignition').props.accessibilityState).toMatchObject({ checked: true });
    await fireEvent.press(screen.getByTestId('rider-theme-redline'));
    await eventually(() => expect(screen.getByTestId('probe').props.accessibilityLabel).toBe('redline'));
    await eventually(async () => expect(await app.services.settings.get('appTheme')).toBe('redline'));
    await fireEvent.press(screen.getByTestId('rider-settings'));
    expect(await screen.findByText('settings hub')).toBeTruthy();
    app.db.close();
  });

  it('plays the ride-complete reveal only when opened straight after a ride', async () => {
    const app = await createTestApp();
    const id = await seed(app);
    await renderRouter(routes(app), { initialUrl: `/ride/${id}?reveal=1` });
    expect(await screen.findByTestId('summary')).toBeTruthy();
    expect(screen.getByTestId('reveal-flag')).toBeTruthy();
    // Long after the sequence, everything is in place and still usable.
    await act(async () => {
      jest.advanceTimersByTime(4000);
    });
    expect(screen.getByTestId('summary-analysis-cta')).toBeTruthy();
    app.db.close();

    const again = await createTestApp();
    const id2 = await seed(again);
    await renderRouter(routes(again), { initialUrl: `/ride/${id2}` });
    expect(await screen.findByTestId('summary')).toBeTruthy();
    expect(screen.queryByTestId('reveal-flag')).toBeNull();
    again.db.close();
  });
});
