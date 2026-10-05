import type { ReactNode } from 'react';
import { View } from 'react-native';

import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';

export const ONBOARDING_STEPS = ['welcome', 'consent', 'bike', 'placement', 'permissions', 'battery', 'ready'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export function nextStep(step: OnboardingStep): OnboardingStep | null {
  const i = ONBOARDING_STEPS.indexOf(step);
  return ONBOARDING_STEPS[i + 1] ?? null;
}

/** Common layout for onboarding steps: progress, title, body and a fixed footer with the primary action. */
export function StepFrame({ step, title, subtitle, children, footer }: { step: OnboardingStep; title: string; subtitle?: string; children?: ReactNode; footer: ReactNode }) {
  const { colors } = useTheme();
  const index = ONBOARDING_STEPS.indexOf(step);
  return (
    <Screen footer={footer} testID={`onboarding-${step}`}>
      <View
        style={{ flexDirection: 'row', gap: 6 }}
        accessible
        accessibilityLabel={`Step ${index + 1} of ${ONBOARDING_STEPS.length}`}
      >
        {ONBOARDING_STEPS.map((s, i) => (
          <View key={s} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= index ? colors.accent : colors.surface2 }} />
        ))}
      </View>
      <View style={{ gap: space.xs, marginTop: space.sm }}>
        <Text variant="display" accessibilityRole="header">
          {title}
        </Text>
        {subtitle ? (
          <Text variant="body" tone="text2">
            {subtitle}
          </Text>
        ) : null}
      </View>
      {children}
    </Screen>
  );
}
