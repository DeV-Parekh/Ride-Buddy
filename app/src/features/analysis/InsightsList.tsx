import { View } from 'react-native';

import { insightViews } from '@/analysis/insights';
import { Card } from '@/design/components/Card';
import { ConfidenceBadge } from '@/design/components/ConfidenceValue';
import { Icon } from '@/design/components/Icon';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import type { Insight } from '@/engine/types';

/** Personal insights (plan §3.4 rule 7): supportive, about the rider's own riding, each with its confidence. */
export function InsightsList({ insights }: { insights: readonly Insight[] }) {
  const views = insightViews(insights);
  return (
    <Card title="Insights" testID="insights">
      {views.length === 0 ? (
        <Text tone="text2">No specific insights for this ride. Longer rides with more corners give more to say.</Text>
      ) : (
        views.map((v) => (
          <View key={v.key} style={{ flexDirection: 'row', gap: space.sm }} testID={`insight-${v.key}`}>
            <Icon name="lightbulb-on-outline" tone="accent" />
            <View style={{ flex: 1, gap: 2 }}>
              <Text weight="700">{v.title}</Text>
              <Text tone="text2">{v.body}</Text>
              <ConfidenceBadge confidence={v.confidence} />
            </View>
          </View>
        ))
      )}
    </Card>
  );
}
