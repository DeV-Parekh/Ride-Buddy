import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import { styleTitle } from '@/analysis/style';
import { useSetSetting } from '@/data/hooks';
import { Odometer } from '@/design/components/Odometer';
import { Text } from '@/design/components/Text';
import { haptic } from '@/design/haptics';
import { useReduceMotion } from '@/design/motion';
import { useTheme } from '@/design/theme';
import { palettes, slant, space, THEME_IDS, THEME_INFO, touch } from '@/design/tokens';
import { atLeast } from '@/format/confidence';
import type { RidingStyleProfile, Trait } from '@/engine/types';

/** Medium+ scores only; medium carries "≈" like every other medium value (audit L15). */
function score(t: Trait | undefined): string {
  if (!t || t.score == null || !atLeast(t.confidence, 'medium')) return '--';
  return `${t.confidence === 'medium' ? '≈' : ''}${String(t.score).padStart(2, '0')}`;
}

/**
 * The rider licence (design round 4/5): the rolling 30-day style title and three of the rider's own trait scores on
 * drums, with a one-off sheen sweep. Scores show "--" until they are at least medium confidence (honest display).
 */
export function RiderLicence({ rolling }: { rolling: RidingStyleProfile | null | undefined }) {
  const { colors } = useTheme();
  const t = styleTitle(rolling);
  const [w, setW] = useState(0);
  const reduced = useReduceMotion();
  const sheen = useSharedValue(-1);
  useEffect(() => {
    if (w > 0 && !reduced) sheen.set(withDelay(500, withTiming(1, { duration: 1100, easing: Easing.out(Easing.cubic) })));
  }, [w, sheen, reduced]);
  const sheenStyle = useAnimatedStyle(() => ({ transform: [{ translateX: sheen.get() * w }, { skewX: '-20deg' }] }));
  const traits = rolling?.traits;
  return (
    <View
      onLayout={(e) => setW(e.nativeEvent.layout.width)}
      testID="rider-licence"
      accessible
      accessibilityLabel={`Rider licence. ${t.title}. ${t.subtitle}`}
      style={{ backgroundColor: colors.surface2, borderWidth: colors.cardBorderWidth, borderColor: colors.border, borderLeftWidth: 4, borderLeftColor: colors.accent, padding: space.md, gap: space.sm, overflow: 'hidden' }}
    >
      <View pointerEvents="none" style={{ position: 'absolute', top: -40, left: -30, width: 220, height: 140, backgroundColor: colors.glow, opacity: 0.55, transform: [{ skewX: '-24deg' }] }} />
      <Animated.View pointerEvents="none" style={[{ position: 'absolute', top: 0, bottom: 0, left: -60, width: 60, backgroundColor: '#FFFFFF', opacity: 0.08 }, sheenStyle]} />
      <Text variant="tag" tone="accent">
        Rider licence · last 30 days
      </Text>
      <Text variant="title" numberOfLines={2} style={{ fontSize: 26, lineHeight: 30 }}>
        {t.title}
      </Text>
      <View style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: colors.border, paddingTop: space.sm }}>
        {[
          { k: 'Braking', v: score(traits?.brakingSmoothness) },
          { k: 'Smooth', v: score(traits?.overallSmoothness) },
          { k: 'Steady', v: score(traits?.cornerConsistency) },
        ].map((c) => (
          <View key={c.k} style={{ flex: 1, gap: 2 }}>
            <Text variant="tag" tone="text3">
              {c.k}
            </Text>
            {c.v === '--' ? (
              <Text variant="title" tone="text3" numeric>
                --
              </Text>
            ) : (
              <Odometer value={c.v} size={24} delayMs={400} />
            )}
          </View>
        ))}
      </View>
      <Text variant="label" tone="text2" weight="400">
        {rolling ? `${t.subtitle} · ${rolling.basis.rideCount} ride${rolling.basis.rideCount === 1 ? '' : 's'}` : 'Your licence fills in after your first ride.'}
      </Text>
    </View>
  );
}

/** One-tap theme switcher (founder: every rider picks their own colours). Same setting as Settings → Theme. */
export function ThemeSwatches() {
  const { colors, appTheme } = useTheme();
  const set = useSetSetting();
  return (
    <View style={{ gap: space.xs }} testID="rider-themes">
      <Text variant="tag" tone="text3">
        Your theme · tap to switch
      </Text>
      <View style={{ flexDirection: 'row', gap: space.sm, paddingHorizontal: 4 }} accessibilityRole="radiogroup">
        {THEME_IDS.map((id) => {
          const p = palettes[id];
          const on = id === appTheme;
          return (
            <Pressable
              key={id}
              testID={`rider-theme-${id}`}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={`${THEME_INFO[id].name} theme`}
              onPress={() => {
                if (on) return;
                haptic('selection');
                set.mutate({ key: 'appTheme', value: id });
              }}
              style={{ flex: 1, minHeight: touch.min, transform: [{ skewX: `${slant}deg` }, { translateY: on ? -3 : 0 }], borderWidth: on ? 2 : 1, borderColor: on ? colors.text : colors.border, overflow: 'hidden' }}
            >
              <View style={{ flex: 1, backgroundColor: p.bg }} />
              <View style={{ height: 10, backgroundColor: p.accent }} />
            </Pressable>
          );
        })}
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
        <Text variant="body" weight="700">
          {THEME_INFO[appTheme].name}
        </Text>
        <Text variant="label" tone="text2" weight="400" numberOfLines={1} style={{ flexShrink: 1 }}>
          {THEME_INFO[appTheme].tagline}
        </Text>
      </View>
    </View>
  );
}
