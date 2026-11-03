import { useRouter, type ErrorBoundaryProps } from 'expo-router';
import { useEffect } from 'react';
import { View } from 'react-native';

import { Button } from '@/design/components/Button';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import { reportError } from '@/services/reportError';

/**
 * What a screen shows instead of crashing the app when it throws while rendering (audit R1). Exported as
 * `ErrorBoundary` from every route file (expo-router). Without it a render error (for example a stored ride an older
 * build wrote in an unexpected shape) closes the whole app in a release build. The engine records in its own
 * foreground service, so a ride in progress keeps recording; the rider is told so and can go back to the Garage.
 */
export function RouteErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colors } = useTheme();
  const router = useRouter();
  useEffect(() => reportError(error), [error]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: space.lg, paddingTop: space.xl * 2, gap: space.md }} testID="route-error">
      <Text variant="title" accessibilityRole="header">
        This screen could not be shown
      </Text>
      <Text tone="text2">Your rides are safe. If a ride is recording, it keeps recording — the recording does not depend on this screen.</Text>
      <Text variant="label" tone="text3" numberOfLines={3}>
        {error.message}
      </Text>
      <Button label="Try again" onPress={() => void retry()} testID="route-error-retry" />
      <Button label="Go to the Garage" kind="secondary" onPress={() => router.replace('/')} />
    </View>
  );
}

/** Root fallback: providers above the navigator may be gone, so it uses only the theme default and retry. */
export function RootErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colors } = useTheme();
  useEffect(() => reportError(error), [error]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: space.lg, justifyContent: 'center', gap: space.md }} testID="root-error">
      <Text variant="title">Ride Buddy hit a problem</Text>
      <Text tone="text2">Your rides are safe. If a ride is recording, it keeps recording.</Text>
      <Text variant="label" tone="text3" numberOfLines={3}>
        {error.message}
      </Text>
      <Button label="Try again" onPress={() => void retry()} />
    </View>
  );
}
