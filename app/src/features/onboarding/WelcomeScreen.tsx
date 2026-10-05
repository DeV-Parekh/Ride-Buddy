import { Redirect } from 'expo-router';
import { View } from 'react-native';

import { useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Icon, type IconName } from '@/design/components/Icon';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';

import { ONBOARDING_STEPS, StepFrame, type OnboardingStep } from './StepFrame';
import { useAdvance } from './useStep';

const POINTS: { icon: IconName; title: string; body: string }[] = [
  { icon: 'motorbike', title: 'Records with the phone in your pocket', body: 'Start a ride, lock the phone, ride. YouTube or music can keep playing.' },
  { icon: 'chart-timeline-variant', title: 'Analyses your riding style', body: 'Smoothness, braking, corners and progress against your own past rides. No leaderboards.' },
  { icon: 'cellphone-lock', title: 'Everything stays on this phone', body: 'No account and no cloud in this test version. You can export or delete your data any time.' },
];

export default function WelcomeScreen() {
  const settings = useSettings().data;
  const advance = useAdvance('welcome');
  const resume = settings?.onboardingStep;
  if (resume && resume !== 'welcome' && (ONBOARDING_STEPS as readonly string[]).includes(resume)) {
    return <Redirect href={`/${resume as OnboardingStep}`} />;
  }
  return (
    <StepFrame step="welcome" title="Your ride coach in your pocket" subtitle="Ride Buddy turns every ride into an honest picture of how you ride — for any bike." footer={<Button label="Get started" size="large" onPress={() => void advance()} testID="welcome-start" />}>
      <View style={{ gap: space.lg, marginTop: space.md }}>
        {POINTS.map((p) => (
          <View key={p.title} style={{ flexDirection: 'row', gap: space.md }}>
            <Icon name={p.icon} size={32} tone="accent" />
            <View style={{ flex: 1, gap: space.xxs }}>
              <Text variant="headline">{p.title}</Text>
              <Text tone="text2">{p.body}</Text>
            </View>
          </View>
        ))}
      </View>
    </StepFrame>
  );
}
