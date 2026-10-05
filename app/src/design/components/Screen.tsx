import type { ReactNode } from 'react';
import { ScrollView, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { space } from '../tokens';

/**
 * Screen container. Edge-to-edge is enforced at targetSdk 36 (research P12), so every screen pads by the insets.
 * `header` screens (inside a Stack with a visible header) skip the top inset.
 */
export function Screen({
  children,
  scroll = true,
  header = false,
  padded = true,
  footer,
  testID,
}: {
  children: ReactNode;
  scroll?: boolean;
  header?: boolean;
  padded?: boolean;
  footer?: ReactNode;
  testID?: string;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const content: ViewStyle = {
    paddingTop: header ? space.md : insets.top + space.md,
    paddingBottom: footer ? space.md : insets.bottom + space.lg,
    paddingHorizontal: padded ? space.md : 0,
    gap: space.md,
  };
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }} testID={testID}>
      {scroll ? (
        <ScrollView contentContainerStyle={content} keyboardShouldPersistTaps="handled">
          {children}
        </ScrollView>
      ) : (
        <View style={[{ flex: 1 }, content]}>{children}</View>
      )}
      {footer ? (
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: insets.bottom + space.md, backgroundColor: colors.bg }}>
          {footer}
        </View>
      ) : null}
    </View>
  );
}
