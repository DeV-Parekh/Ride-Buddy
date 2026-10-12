import { Stack } from 'expo-router';
import { Pressable, View } from 'react-native';

import { useSetSetting, useSettings } from '@/data/hooks';
import { Icon } from '@/design/components/Icon';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { haptic } from '@/design/haptics';
import { resolveTheme, useTheme } from '@/design/theme';
import { fonts, palettes, radius, space, THEME_IDS, THEME_INFO, touch, type ThemeId } from '@/design/tokens';

/**
 * A miniature of the Garage in one theme's own colours (not the current theme), so a rider sees what they get before
 * picking it: background, the slanted Start bar, a hero number and a label.
 */
function ThemePreview({ id }: { id: ThemeId }) {
  const p = palettes[id];
  return (
    <View style={{ height: 92, backgroundColor: p.bg, borderRadius: radius.sm, padding: space.sm, overflow: 'hidden', justifyContent: 'space-between' }}>
      <View style={{ position: 'absolute', right: -30, bottom: -50, width: 140, height: 140, borderRadius: 70, backgroundColor: p.glow }} />
      <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
        <Text style={{ color: p.text, fontFamily: fonts.body, fontSize: 30, lineHeight: 32, fontWeight: '700' }}>12,480</Text>
        <Text style={{ color: p.text3, fontFamily: fonts.label, fontSize: 8, letterSpacing: 1.2 }}>KM</Text>
      </View>
      <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
        <View style={{ flex: 1, height: 26, backgroundColor: p.accent, transform: [{ skewX: '-14deg' }], justifyContent: 'center', paddingHorizontal: space.sm }}>
          <Text style={{ color: p.onAccent, fontFamily: fonts.body, fontSize: 13, lineHeight: 16, fontWeight: '700', transform: [{ skewX: '14deg' }] }}>Start ride</Text>
        </View>
        <View style={{ width: 22, height: 26, backgroundColor: p.accent2, transform: [{ skewX: '-14deg' }] }} />
        <View style={{ width: 10, height: 26, backgroundColor: p.surface2, borderColor: p.border, borderWidth: 1, transform: [{ skewX: '-14deg' }] }} />
      </View>
    </View>
  );
}

/** Settings → Theme: every rider picks the app's colours. Applies instantly everywhere (optimistic setting update). */
export default function ThemeSettingsScreen() {
  const { colors } = useTheme();
  const s = useSettings().data;
  const set = useSetSetting();
  const current = resolveTheme(s?.appTheme);
  return (
    <Screen header testID="theme-settings">
      <Stack.Screen options={{ title: 'Theme' }} />
      <Text tone="text2">Pick the colours you like riding with. It changes the whole app straight away and you can switch any time.</Text>
      <View accessibilityRole="radiogroup" style={{ gap: space.sm }}>
        {THEME_IDS.map((id) => {
          const on = id === current;
          const info = THEME_INFO[id];
          return (
            <Pressable
              key={id}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={`${info.name}. ${info.tagline}`}
              testID={`theme-${id}`}
              onPress={() => {
                if (on) return;
                haptic('selection');
                set.mutate({ key: 'appTheme', value: id });
              }}
              style={({ pressed }) => ({
                minHeight: touch.min,
                padding: space.sm,
                gap: space.sm,
                borderRadius: radius.md,
                backgroundColor: colors.surface1,
                borderWidth: on ? 2 : colors.cardBorderWidth,
                borderColor: on ? colors.accent : colors.border,
                transform: [{ scale: pressed ? 0.98 : 1 }],
              })}
            >
              <ThemePreview id={id} />
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
                <View style={{ flex: 1 }}>
                  <Text variant="headline" weight="700">
                    {info.name}
                  </Text>
                  <Text variant="label" tone="text2" weight="400">
                    {info.tagline}
                  </Text>
                </View>
                {/* Fixed-size slot so selecting never shifts the row. */}
                <View style={{ width: 28, alignItems: 'center' }}>{on ? <Icon name="check-circle" size={26} tone="accent" /> : null}</View>
              </View>
            </Pressable>
          );
        })}
      </View>
      <Text variant="caption" tone="text3">
        On the riding screen, Sunlight mode in “Live screen and display” still switches to a high-contrast scheme in bright sun.
      </Text>
    </Screen>
  );
}
