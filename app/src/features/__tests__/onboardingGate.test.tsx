import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Slot } from 'expo-router';
import { Text } from 'react-native';

import { RootNavigator } from '@/features/boot/RootNavigator';
import * as OnboardingLayout from '@/app/(onboarding)/_layout';
import WelcomeScreen from '@/features/onboarding/WelcomeScreen';
import ReadyScreen from '@/features/onboarding/ReadyScreen';
import { createTestApp } from '@/test/renderHelpers';

const OTHER_ROUTES = [
  'ride/start',
  'ride/live',
  'ride/recover',
  'ride/[rideId]/index',
  'ride/[rideId]/analysis',
  'ride/[rideId]/corners',
  'ride/[rideId]/corner/[index]',
  'ride/[rideId]/map',
  'ride/[rideId]/journal',
  'ride/[rideId]/share',
  'garage/[bikeId]/fuel',
  'garage/[bikeId]/care',
  'garage/documents',
  'self-test',
  ...['units', 'display', 'placement', 'bikes', 'bike/[id]', 'battery', 'reliability', 'privacy', 'debug', 'flags', 'about'].map((s) => `settings/${s}`),
];

function routes(Wrapper: (p: { children: React.ReactNode }) => React.ReactNode) {
  return {
    _layout: () => (
      <Wrapper>
        <RootNavigator />
      </Wrapper>
    ),
    '(onboarding)/_layout': OnboardingLayout,
    '(onboarding)/welcome': WelcomeScreen,
    '(onboarding)/consent': () => <Text>consent step</Text>,
    '(onboarding)/ready': ReadyScreen,
    '(tabs)/_layout': { default: () => <OnbLayout /> },
    '(tabs)/index': () => <Text>home screen</Text>,
    ...Object.fromEntries(OTHER_ROUTES.map((r) => [r, () => null])),
  };
}

const OnbLayout = () => <Slot />;

describe('onboarding gate (Stack.Protected)', () => {
  it('shows onboarding until it is completed, then Home', async () => {
    const app = await createTestApp({ onboarded: false });
    await renderRouter(routes(app.Wrapper), { initialUrl: '/' });
    expect(await screen.findByText('Your ride coach in your pocket')).toBeTruthy();
    expect(screen.queryByText('home screen')).toBeNull();
    app.db.close();
  });

  it('resumes onboarding at the step where it stopped', async () => {
    const app = await createTestApp({ onboarded: false });
    await app.services.settings.set('onboardingStep', 'consent');
    await renderRouter(routes(app.Wrapper), { initialUrl: '/welcome' });
    expect(await screen.findByText('consent step')).toBeTruthy();
    app.db.close();
  });

  it('finishing the last step lifts the guard and lands on Home', async () => {
    const app = await createTestApp({ onboarded: false });
    await renderRouter(routes(app.Wrapper), { initialUrl: '/ready' });
    const finish = await screen.findByTestId('ready-finish');
    await fireEvent.press(finish);
    expect(await screen.findByText('home screen')).toBeTruthy();
    expect(await app.services.settings.get('onboardingCompletedVersion')).toBe(1);
    app.db.close();
  });

  it('goes straight to Home when onboarded', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app.Wrapper), { initialUrl: '/' });
    expect(await screen.findByText('home screen')).toBeTruthy();
    app.db.close();
  });
});
