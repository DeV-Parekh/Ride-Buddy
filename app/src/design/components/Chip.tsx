import { Pressable, View } from 'react-native';

import { useTheme } from '../theme';
import { radius, space } from '../tokens';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

export type ChipTone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent';

export function Chip({
  label,
  tone = 'neutral',
  icon,
  onPress,
  testID,
}: {
  label: string;
  tone?: ChipTone;
  icon?: IconName;
  onPress?: () => void;
  testID?: string;
}) {
  const { colors } = useTheme();
  const fg = tone === 'neutral' ? 'text2' : tone;
  const body = (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: space.xxs,
        paddingHorizontal: space.sm,
        paddingVertical: space.xxs + 2,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: tone === 'neutral' ? colors.border : colors[tone],
        backgroundColor: colors.surface2,
        alignSelf: 'flex-start',
      }}
    >
      {icon ? <Icon name={icon} size={16} tone={fg} /> : null}
      <Text variant="label" tone={fg}>
        {label}
      </Text>
    </View>
  );
  if (!onPress) return <View testID={testID}>{body}</View>;
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} testID={testID} hitSlop={8} style={{ minHeight: 48, justifyContent: 'center' }}>
      {body}
    </Pressable>
  );
}
