import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import type { ComponentProps } from 'react';

import { useTheme } from '../theme';
import type { Palette } from '../tokens';

export type IconName = ComponentProps<typeof MaterialCommunityIcons>['name'];

export function Icon({ name, size = 24, tone = 'text' }: { name: IconName; size?: number; tone?: keyof Palette }) {
  const { colors } = useTheme();
  const color = colors[tone];
  return <MaterialCommunityIcons name={name} size={size} color={typeof color === 'string' ? color : colors.text} accessibilityElementsHidden importantForAccessibility="no" />;
}
