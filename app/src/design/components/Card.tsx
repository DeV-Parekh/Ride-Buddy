import type { ReactNode } from 'react';
import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '../theme';
import { radius, slant, space } from '../tokens';
import { Text } from './Text';

export function Card({
  children,
  title,
  right,
  onPress,
  accessibilityLabel,
  style,
  testID,
  tone = 'surface1',
}: {
  children?: ReactNode;
  title?: string;
  right?: ReactNode;
  onPress?: () => void;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  tone?: 'surface1' | 'surface2';
}) {
  const { colors } = useTheme();
  const base: ViewStyle = {
    backgroundColor: colors[tone],
    borderRadius: radius.md,
    borderWidth: colors.cardBorderWidth,
    borderColor: colors.border,
    padding: space.md,
    gap: space.sm,
  };
  const header =
    title !== undefined || right !== undefined ? (
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm }}>
        {title !== undefined ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs, flexShrink: 1 }}>
            <View style={{ width: 4, height: 16, backgroundColor: colors.accent, transform: [{ skewX: `${slant}deg` }] }} />
            <Text variant="headline" style={{ flexShrink: 1 }} accessibilityRole="header">
              {title}
            </Text>
          </View>
        ) : (
          <View />
        )}
        {right}
      </View>
    ) : null;
  if (onPress) {
    return (
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        style={({ pressed }) => [base, pressed ? { opacity: 0.85 } : null, style]}
      >
        {header}
        {children}
      </Pressable>
    );
  }
  return (
    <View style={[base, style]} testID={testID}>
      {header}
      {children}
    </View>
  );
}
