import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useBikes, useRidesInfinite, useSettings } from '@/data/hooks';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import type { RideListItem } from '@/data/repositories/rideRepository';
import { Button } from '@/design/components/Button';
import { Chip } from '@/design/components/Chip';
import { EmptyState } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { slant, space } from '@/design/tokens';
import { formatMonthHeader } from '@/format/time';

import { RideCard } from './RideCard';

type Row = { kind: 'header'; title: string } | { kind: 'ride'; ride: RideListItem };

/** Rows grouped by month (newest first); exported for tests. */
export function groupByMonth(rides: readonly RideListItem[]): Row[] {
  const rows: Row[] = [];
  let current = '';
  for (const r of rides) {
    const m = formatMonthHeader(r.startedAt, r.timezone);
    if (m !== current) {
      rows.push({ kind: 'header', title: m });
      current = m;
    }
    rows.push({ kind: 'ride', ride: r });
  }
  return rows;
}

/** Journal (design round 5; research §7.9): newest first, grouped by month, keyset-paginated, filter by bike, test rides hidden. */
export default function HistoryScreen() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const settings = useSettings().data;
  const bikes = useBikes().data ?? [];
  const [bikeId, setBikeId] = useState<string | undefined>(undefined);
  const query = useRidesInfinite({ bikeId, includeSelfTests: settings?.showSelfTestRides === true });
  const rides = query.data?.pages.flatMap((p) => p.items) ?? [];
  const rows = groupByMonth(rides);
  const units = settings?.units ?? 'metric';

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, paddingTop: insets.top }} testID="history">
      <FlashList
        data={rows}
        keyExtractor={(r) => (r.kind === 'header' ? `h-${r.title}` : r.ride.id)}
        getItemType={(r) => r.kind}
        contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xl }}
        onEndReached={() => {
          if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
        }}
        onEndReachedThreshold={0.5}
        ListHeaderComponent={
          <View style={{ gap: space.sm, paddingVertical: space.md }}>
            <View style={{ gap: 2 }}>
              <Text variant="tag" tone="text3">
                Journal
              </Text>
              <Text variant="display" accessibilityRole="header">
                Your rides
              </Text>
            </View>
            {bikes.length > 1 ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.xs }}>
                <Chip label="All bikes" tone={bikeId === undefined ? 'accent' : 'neutral'} onPress={() => setBikeId(undefined)} />
                {bikes.map((b) => (
                  <Chip key={b.id} label={bikeLabel(b)} tone={bikeId === b.id ? 'accent' : 'neutral'} onPress={() => setBikeId(b.id)} />
                ))}
              </View>
            ) : null}
          </View>
        }
        renderItem={({ item }) =>
          item.kind === 'header' ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingTop: space.md, paddingBottom: space.xs }}>
              <View style={{ width: 4, height: 14, backgroundColor: colors.accent, transform: [{ skewX: `${slant}deg` }] }} />
              <Text variant="tag" tone="text2" style={{ textTransform: 'none' }}>
                {item.title.toUpperCase()}
              </Text>
            </View>
          ) : (
            <View style={{ paddingBottom: space.sm }}>
              <RideCard ride={item.ride} units={units} />
            </View>
          )
        }
        ListEmptyComponent={
          query.isLoading ? (
            <ActivityIndicator />
          ) : (
            <EmptyState
              icon="road-variant"
              title="No rides yet"
              body="Your rides will appear here — start your first ride from the Garage."
              action={<Button label="Go to Garage" onPress={() => router.push('/')} />}
            />
          )
        }
        ListFooterComponent={query.isFetchingNextPage ? <ActivityIndicator /> : null}
      />
    </View>
  );
}
