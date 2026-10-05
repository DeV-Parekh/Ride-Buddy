import { ActivityIndicator, Pressable, View, type ViewStyle } from 'react-native';

import { useTheme } from '../theme';
import { radius, space, touch } from '../tokens';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

export type ButtonKind = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({
  label,
  onPress,
  kind = 'primary',
  icon,
  disabled,
  busy,
  size = 'normal',
  accessibilityHint,
  testID,
}: {
  label: string;
  onPress: () => void;
  kind?: ButtonKind;
  icon?: IconName;
  disabled?: boolean;
  busy?: boolean;
  size?: 'normal' | 'large';
  accessibilityHint?: string;
  testID?: string;
}) {
  const { colors } = useTheme();
  const bg = kind === 'primary' ? colors.accent : kind === 'danger' ? colors.danger : kind === 'secondary' ? colors.surface2 : 'transparent';
  const fg = kind === 'primary' ? 'onAccent' : kind === 'danger' ? 'onAccent' : kind === 'ghost' ? 'accent' : 'text';
  const inactive = disabled === true || busy === true;
  const style: ViewStyle = {
    minHeight: size === 'large' ? touch.start : touch.min,
    borderRadius: radius.md,
    backgroundColor: bg,
    borderWidth: kind === 'secondary' ? colors.cardBorderWidth : 0,
    borderColor: colors.border,
    paddingHorizontal: space.lg,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: inactive ? 0.45 : 1,
  };
  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: inactive, busy: busy === true }}
      testID={testID}
      style={({ pressed }) => [style, pressed && !inactive ? { opacity: 0.8 } : null]}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs }}>
        {busy ? <ActivityIndicator color={colors[fg]} /> : icon ? <Icon name={icon} tone={fg} size={size === 'large' ? 28 : 22} /> : null}
        <Text variant={size === 'large' ? 'title' : 'label'} tone={fg} weight="700">
          {label}
        </Text>
      </View>
    </Pressable>
  );
}
