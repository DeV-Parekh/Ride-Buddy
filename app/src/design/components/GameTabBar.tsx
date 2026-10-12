import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import type { BottomTabBarProps } from 'expo-router/js-tabs';

import { haptic } from '../haptics';
import { useTheme } from '../theme';
import { slant, touch } from '../tokens';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

export interface TabSpec {
  name: string;
  label: string;
  icon: IconName;
  /** Other routes that belong to this tab (e.g. settings under Rider): the tab stays highlighted on them. */
  also?: readonly string[];
}

/**
 * Bottom bar (design round 5): four equal slots so labels never shift the layout, a slanted accent indicator that
 * slides to the active tab, Michroma labels. Routes not in `tabs` (e.g. settings) get no button.
 */
export function GameTabBar({ state, navigation, insets, tabs }: BottomTabBarProps & { tabs: readonly TabSpec[] }) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const activeName = state.routes[state.index]?.name;
  const activeIdx = Math.max(0, tabs.findIndex((t) => t.name === activeName || (activeName !== undefined && t.also?.includes(activeName) === true)));
  const x = useSharedValue(activeIdx);
  useEffect(() => {
    x.set(withTiming(activeIdx, { duration: 320, easing: Easing.bezier(0.2, 0.8, 0.2, 1) }));
  }, [activeIdx, x]);
  const slot = width / tabs.length;
  const indicator = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() * slot + 18 }, { skewX: `${slant * 2}deg` }] }));

  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{ flexDirection: 'row', backgroundColor: colors.bg, borderTopWidth: 1, borderTopColor: colors.border, paddingBottom: insets.bottom }}
    >
      {width > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[{ position: 'absolute', top: -1, left: 0, height: 3, width: Math.max(0, slot - 36), backgroundColor: colors.accent }, indicator]}
        />
      ) : null}
      {tabs.map((t) => {
        const route = state.routes.find((r) => r.name === t.name);
        if (!route) return null;
        const focused = tabs[activeIdx]?.name === t.name;
        const onRoute = t.name === activeName;
        return (
          <Pressable
            key={t.name}
            accessibilityRole="tab"
            accessibilityState={{ selected: focused }}
            accessibilityLabel={t.label}
            testID={`tab-${t.name}`}
            onPress={() => {
              const event = navigation.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
              if (!onRoute && !event.defaultPrevented) {
                haptic('selection');
                navigation.navigate(route.name, route.params);
              }
            }}
            style={{ flex: 1, minHeight: touch.ride, alignItems: 'center', justifyContent: 'center', gap: 5 }}
          >
            <Icon name={t.icon} size={24} tone={focused ? 'text' : 'text3'} />
            <Text variant="tag" tone={focused ? 'text' : 'text3'} numberOfLines={1} style={{ fontSize: 10, lineHeight: 13, letterSpacing: 1.2 }}>
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
