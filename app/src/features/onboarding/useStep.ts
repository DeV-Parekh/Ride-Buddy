import { useRouter } from 'expo-router';

import { useSetSetting } from '@/data/hooks';

import { nextStep, type OnboardingStep } from './StepFrame';

/** Persists progress (onboarding resumes where it stopped) and moves to the next step. */
export function useAdvance(step: OnboardingStep): () => Promise<void> {
  const router = useRouter();
  const setSetting = useSetSetting();
  return async () => {
    const next = nextStep(step);
    if (!next) return;
    await setSetting.mutateAsync({ key: 'onboardingStep', value: next });
    router.push(`/${next}`);
  };
}
