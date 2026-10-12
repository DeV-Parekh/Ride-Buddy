import { useEffect, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import { Text } from '@/design/components/Text';
import { useReduceMotion } from '@/design/motion';
import { haptic } from '@/design/haptics';
import { useTheme } from '@/design/theme';
import { slant, space } from '@/design/tokens';

/**
 * Ride-complete reveal (design round 4/5), played once when the summary opens straight after a ride:
 * the "Ride complete" flag slides in, the title types itself, then the style card flips over (with a haptic).
 * Everything is instant with reduced motion, and the screen is fully usable while it plays.
 */
const FLAG_AT = 250;
const TYPE_AT = 500;
const TYPE_MS = 28;
export const FLIP_AT = 1500;

export function RevealFlag({ enabled }: { enabled: boolean }) {
  const { colors } = useTheme();
  const reduced = useReduceMotion();
  const x = useSharedValue(enabled && !reduced ? -260 : 0);
  useEffect(() => {
    if (!enabled) return;
    x.set(reduced ? 0 : withDelay(FLAG_AT, withTiming(0, { duration: 450, easing: Easing.bezier(0.2, 0.8, 0.2, 1) })));
  }, [enabled, reduced, x]);
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }, { skewX: `${slant}deg` }] }));
  if (!enabled) return null;
  return (
    <Animated.View style={[{ alignSelf: 'flex-start', backgroundColor: colors.accent, paddingHorizontal: space.sm, paddingVertical: 4, marginLeft: 4 }, style]} testID="reveal-flag">
      <Text variant="tag" tone="onAccent" style={{ transform: [{ skewX: `${-slant}deg` }] }}>
        Ride complete
      </Text>
    </Animated.View>
  );
}

/** The ride title, typed out letter by letter on reveal. Screen readers always get the full title. */
export function RevealTitle({ title, enabled }: { title: string; enabled: boolean }) {
  const reduced = useReduceMotion();
  const animate = enabled && !reduced;
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!animate) return;
    let i = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = setTimeout(() => {
      timer = setInterval(() => {
        i += 1;
        setN(i);
        if (i >= title.length && timer) clearInterval(timer);
      }, TYPE_MS);
    }, TYPE_AT);
    return () => {
      clearTimeout(start);
      if (timer) clearInterval(timer);
    };
  }, [animate, title]);
  const shown = animate ? title.slice(0, n) : title;
  return (
    <View accessible accessibilityRole="header" accessibilityLabel={title}>
      {/* The full title reserves the space (invisible), so typing never reflows the screen. */}
      <Text variant="display" style={{ opacity: 0 }} importantForAccessibility="no" accessibilityElementsHidden>
        {title}
      </Text>
      <Text variant="display" style={{ position: 'absolute', top: 0, left: 0, right: 0 }} importantForAccessibility="no" accessibilityElementsHidden>
        {shown}
      </Text>
    </View>
  );
}

/** Flips its child in like a card being turned over. */
export function FlipIn({ enabled, delayMs = FLIP_AT, children }: { enabled: boolean; delayMs?: number; children: ReactNode }) {
  const reduced = useReduceMotion();
  const animate = enabled && !reduced;
  const t = useSharedValue(animate ? 0 : 1);
  useEffect(() => {
    if (!animate) {
      t.set(1);
      return;
    }
    t.set(withDelay(delayMs, withTiming(1, { duration: 700, easing: Easing.bezier(0.2, 0.8, 0.2, 1) })));
    const h = setTimeout(() => haptic('confirm'), delayMs + 350);
    return () => clearTimeout(h);
  }, [animate, delayMs, t]);
  const style = useAnimatedStyle(() => ({
    opacity: t.get() < 0.02 ? 0 : 1,
    transform: [{ perspective: 900 }, { rotateY: `${(1 - t.get()) * 90}deg` }, { scale: 0.92 + 0.08 * t.get() }],
  }));
  return <Animated.View style={style}>{children}</Animated.View>;
}
