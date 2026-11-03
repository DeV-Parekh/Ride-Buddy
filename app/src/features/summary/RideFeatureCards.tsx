import { useRouter } from 'expo-router';
import { View } from 'react-native';

import { climbsView } from '@/analysis/climbs';
import { lightView } from '@/analysis/light';
import { sameRoadHeadline } from '@/analysis/sameRoad';
import { useFlag, useSameRoad } from '@/data/hooks';
import type { RideRecord } from '@/data/repositories/rideRepository';
import { Card } from '@/design/components/Card';
import { ConfidenceBadge, ConfidenceValue } from '@/design/components/ConfidenceValue';
import { Icon } from '@/design/components/Icon';
import { Bar, Divider, Grid } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import { confidenceGlyph, type MeasuredDisplay } from '@/format/confidence';
import type { Units } from '@/format/units';

/** A measured value on one line: "≈ 12 min (± 1 min) ◐" — muted with "rough estimate" when low, "—" + reason when null. */
export function InlineMeasured({ d, showSd = true, testID }: { d: MeasuredDisplay; showSd?: boolean; testID?: string }) {
  const tail = d.confidence === null ? ` (${d.chip ?? 'not available'})` : d.chip ? ` (${d.chip})` : '';
  return (
    <Text tone={d.muted ? 'text3' : 'text'} numeric accessibilityLabel={d.a11y} testID={testID}>
      {d.text}
      {d.text === '—' || d.unit === '' ? '' : ` ${d.unit}`}
      {showSd && d.sdText ? ` ${d.sdText}` : ''}
      {d.confidence !== null ? ` ${confidenceGlyph(d.confidence)}` : ''}
      {tail}
    </Text>
  );
}

/** A8: daylight / civil twilight / night split (flag `daylight_stats`). */
export function LightCard({ ride, units }: { ride: RideRecord; units: Units }) {
  const on = useFlag('daylight_stats');
  const { colors } = useTheme();
  if (!on) return null;
  const v = lightView(ride.summary, ride.extras, units);
  const tint = { day: colors.warn, civilTwilight: colors.leanRight, night: colors.leanLeft } as const;
  return (
    <Card title="Day & night" right={v.kind === 'ok' ? <ConfidenceBadge confidence={v.confidence} /> : undefined} testID="light-card">
      {v.kind !== 'ok' ? (
        <Text tone="text2" testID="light-unavailable">
          {v.text}
        </Text>
      ) : (
        <>
          {v.rows.map((r) => (
            <View key={r.key} style={{ gap: 2 }} testID={`light-${r.key}`}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
                <Text weight="600">{r.label}</Text>
                <InlineMeasured d={r.time} />
              </View>
              <Bar ratio={r.share ?? 0} color={tint[r.key]} height={6} label={`${r.label} share of moving time`} />
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
                <InlineMeasured d={r.distance} />
              </View>
            </View>
          ))}
          {v.notes.map((n) => (
            <Text key={n} variant="caption" tone="text3">
              {n}
            </Text>
          ))}
        </>
      )}
    </Card>
  );
}

/** A7: sustained climbs and descents (flag `climbs`). */
export function ClimbsCard({ ride, units }: { ride: RideRecord; units: Units }) {
  const on = useFlag('climbs');
  if (!on) return null;
  const v = climbsView(ride.summary, ride.extras, units);
  return (
    <Card title="Climbs" testID="climbs-card">
      {v.kind !== 'ok' ? (
        <Text tone="text2" testID="climbs-unavailable">
          {v.text}
        </Text>
      ) : (
        <>
          {v.emptyText ? <Text tone="text2">{v.emptyText}</Text> : null}
          {v.items.map((c, i) => (
            <View key={c.key} style={{ gap: space.xs }} testID={`climb-${i}`}>
              {i > 0 ? <Divider /> : null}
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space.sm }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs }}>
                  <Icon name={c.kind === 'CLIMB' ? 'trending-up' : 'trending-down'} tone="text2" />
                  <Text weight="700">{c.title}</Text>
                </View>
                <ConfidenceBadge confidence={c.confidence} />
              </View>
              <Text variant="caption" tone="text3">
                {c.when}
              </Text>
              <Grid>
                {[
                  <ConfidenceValue key="l" label="Length" variant="headline" display={c.length} showSd />,
                  <ConfidenceValue key="h" label="Height" variant="headline" display={c.height} showSd />,
                  <ConfidenceValue key="g" label="Average grade" variant="headline" display={c.meanGrade} showSd />,
                  <ConfidenceValue key="m" label={c.maxGradeLabel} variant="headline" display={c.maxGrade} showSd />,
                ]}
              </Grid>
            </View>
          ))}
          {v.truncatedNote ? (
            <Text variant="caption" tone="text3">
              {v.truncatedNote}
            </Text>
          ) : null}
          <Text variant="caption" tone="text3" testID="climbs-source">
            {v.sourceNote}
          </Text>
        </>
      )}
    </Card>
  );
}

/**
 * A3 entry point (flag `matched_runs`): "Same road as N earlier rides". The comparison runs lazily after the summary
 * has rendered (react-query starts it after mount, on the engine's background thread), never on the stop path.
 */
export function SameRoadCard({ ride }: { ride: RideRecord }) {
  const on = useFlag('matched_runs');
  const router = useRouter();
  const enabled = on && !ride.isSelfTest && ride.summary.route != null;
  const q = useSameRoad(ride.id, enabled);
  if (!enabled) return null;
  if (q.isPending) {
    return (
      <Card title="Same road" testID="same-road-card">
        <Text tone="text2">Looking for your earlier rides on this road…</Text>
      </Card>
    );
  }
  if (q.isError) {
    return (
      <Card title="Same road" testID="same-road-card">
        <Text tone="text2">The comparison with your earlier rides wasn’t available this time.</Text>
      </Card>
    );
  }
  const headline = sameRoadHeadline(q.data);
  if (!headline || !q.data) return null;
  const corners = q.data.runs.reduce((a, r) => a + r.corners.length, 0);
  const changed = q.data.runs.reduce((a, r) => a + r.changedCornerCount, 0);
  return (
    <Card
      title="Same road"
      onPress={() => router.push({ pathname: '/ride/[rideId]/same-road', params: { rideId: ride.id } })}
      accessibilityLabel={`${headline}. Open the comparison`}
      testID="same-road-card"
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
        <Icon name="road-variant" tone="accent" />
        <View style={{ flex: 1 }}>
          <Text weight="700" testID="same-road-headline">
            {headline}
          </Text>
          <Text variant="label" tone="text2">
            {corners} matched corner{corners === 1 ? '' : 's'} · {changed === 0 ? 'no clear changes' : `${changed} clear change${changed === 1 ? '' : 's'}`} · your own runs only
          </Text>
        </View>
        <Icon name="chevron-right" tone="text3" />
      </View>
    </Card>
  );
}

