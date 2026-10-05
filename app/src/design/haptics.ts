import * as Haptics from 'expo-haptics';

/**
 * Haptics for at-screen confirmation only (research §6.5): a phone in a pocket on a running engine will not convey
 * them. Gated by the `haptics` setting, which the root layout keeps in sync via `setHapticsEnabled`.
 */
let enabled = true;

export function setHapticsEnabled(on: boolean): void {
  enabled = on;
}

type Kind = 'confirm' | 'reject' | 'tick' | 'heavy' | 'warning' | 'selection';

const ANDROID: Record<Kind, Haptics.AndroidHaptics> = {
  confirm: Haptics.AndroidHaptics.Confirm,
  reject: Haptics.AndroidHaptics.Reject,
  tick: Haptics.AndroidHaptics.Segment_Tick,
  heavy: Haptics.AndroidHaptics.Long_Press,
  warning: Haptics.AndroidHaptics.Reject,
  selection: Haptics.AndroidHaptics.Segment_Tick,
};

export function haptic(kind: Kind): void {
  if (!enabled) return;
  Haptics.performAndroidHapticsAsync(ANDROID[kind]).catch(() => {
    const fallback =
      kind === 'heavy' ? Haptics.ImpactFeedbackStyle.Heavy : kind === 'tick' ? Haptics.ImpactFeedbackStyle.Light : Haptics.ImpactFeedbackStyle.Medium;
    Haptics.impactAsync(fallback).catch(() => undefined);
  });
}
