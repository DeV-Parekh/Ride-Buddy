import { FlashList } from '@shopify/flash-list';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BRAKING_PATTERN_TEXT, cornerMaxLean } from '@/analysis/dataQuality';
import { useCorners } from '@/data/hooks';
import { Card } from '@/design/components/Card';
import { Segmented } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import type { Corner } from '@/engine/types';
import { confidenceGlyph } from '@/format/confidence';
import { formatClock } from '@/format/time';
import { formatLeanMagnitude, toDeg } from '@/format/units';
import { CornerChart } from '@/features/charts/CornerChart';

import { sortCorners, type CornerSort } from './cornerSort';

export default function CornersScreen() {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const corners = useCorners(rideId).data ?? [];
  const [sort, setSort] = useState<CornerSort>('time');
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const data = sortCorners(corners, sort);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }} testID="corners">
      <FlashList
        data={data}
        keyExtractor={(c) => String(c.index)}
        contentContainerStyle={{ padding: space.md, paddingBottom: insets.bottom + space.lg }}
        ItemSeparatorComponent={() => <View style={{ height: space.sm }} />}
        ListHeaderComponent={
          <View style={{ gap: space.md, marginBottom: space.md }}>
            <Card>
              <CornerChart corners={corners} />
            </Card>
            <Segmented
              options={[
                { value: 'time', label: 'In order' },
                { value: 'heading', label: 'Sharpest' },
                { value: 'lean', label: 'Most lean' },
              ]}
              value={sort}
              onChange={setSort}
              testID="corner-sort"
            />
          </View>
        }
        renderItem={({ item }) => <CornerRow corner={item} onPress={() => router.push({ pathname: '/ride/[rideId]/corner/[index]', params: { rideId, index: String(item.index) } })} />}
        ListEmptyComponent={<Text tone="text2">No corners were detected in this ride (a corner needs at least 20° of heading change).</Text>}
      />
    </View>
  );
}

function CornerRow({ corner: c, onPress }: { corner: Corner; onPress: () => void }) {
  const side = c.direction === 'LEFT' ? 'Left' : 'Right';
  const lean = cornerMaxLean(c);
  return (
    <Card onPress={onPress} accessibilityLabel={`Corner ${c.index + 1}, ${side}, ${Math.round(Math.abs(toDeg(c.headingChangeRad)))} degree turn, max ${lean.bike ? 'bike ' : ''}lean ${formatLeanMagnitude(lean.mv.value)}`} testID={`corner-${c.index}`}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
        <Text variant="title" tone={c.direction === 'LEFT' ? 'leanLeft' : 'leanRight'} style={{ width: 28 }}>
          {c.direction === 'LEFT' ? 'L' : 'R'}
        </Text>
        <View style={{ flex: 1, gap: 2 }}>
          <Text weight="700">
            Corner {c.index + 1} · {Math.round(Math.abs(toDeg(c.headingChangeRad)))}° {side.toLowerCase()}
          </Text>
          <Text variant="label" tone="text2" numeric>
            at {formatClock(c.apex.offsetS)} · {BRAKING_PATTERN_TEXT[c.braking.pattern].label}
            {c.smoothness.score != null ? ` · smoothness ${c.smoothness.score}` : ''}
          </Text>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <Text variant="headline" numeric tone={lean.mv.confidence === 'low' ? 'text3' : 'text'}>
            {lean.mv.confidence === 'medium' ? '≈' : ''}
            {formatLeanMagnitude(lean.mv.value)}
          </Text>
          <Text variant="caption" tone="text3">
            {confidenceGlyph(lean.mv.confidence)} {lean.bike ? 'bike lean' : 'lean'}
            {lean.mv.confidence === 'low' ? ' · rough' : ''}
          </Text>
        </View>
      </View>
    </Card>
  );
}
