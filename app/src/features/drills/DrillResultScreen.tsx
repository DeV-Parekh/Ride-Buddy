import type { BrakingDrillRep, MeasuredValue } from '@ride-engine';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { catalogBike } from '@/data/bikeCatalog';
import { useBikes, useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Banner, EmptyState } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { displayMeasured } from '@/format/confidence';
import { formatDistance, formatSpeed, type Units } from '@/format/units';

import {
  brakingContext,
  coachingCue,
  compareWithOwnSessions,
  EXCLUSION_TEXT,
  POSITION_LABEL,
  spreadText,
  TIMING_HIDDEN_TEXT,
  toG,
} from './drillLogic';
import { useDrill, useDrillSession, useDrillSessions } from './hooks';

const gText = (v: number) => ({ value: toG(v).toFixed(2), unit: 'g' });
const sText = (v: number) => ({ value: v.toFixed(2), unit: 's' });

function Decel({ label, m }: { label: string; m: MeasuredValue }) {
  const d = displayMeasured(label, m, gText);
  const ms2 = m.value != null ? `${m.value.toFixed(1)} m/s²` : '';
  return (
    <View style={{ flex: 1, gap: 2 }} accessible accessibilityLabel={d.a11y}>
      <Text variant="label" tone="text2">
        {label}
      </Text>
      <Text variant="headline" numeric tone={d.muted ? 'text3' : 'text'}>
        {d.text} {d.unit}
      </Text>
      <Text variant="label" tone="text3" numeric>
        {[ms2, d.sdText, d.chip].filter(Boolean).join(' · ')}
      </Text>
    </View>
  );
}

function RepCard({ rep, units }: { rep: BrakingDrillRep; units: Units }) {
  const dist = displayMeasured('Stopping distance', rep.stoppingDistanceM, (v) => formatDistance(v, units), {
    formatSd: (v) => formatDistance(v, units),
  });
  const v0 = displayMeasured('From', rep.startSpeedMps, (v) => formatSpeed(v, units));
  const build = rep.buildUpS.value != null ? displayMeasured('Build-up', rep.buildUpS, sText) : null;
  return (
    <Card title={`Stop ${rep.index + 1}`} testID={`drill-rep-${rep.index}`}>
      <View style={{ flexDirection: 'row', gap: space.md }}>
        <Decel label="Peak" m={rep.peakDecelMps2} />
        <Decel label="Average" m={rep.meanDecelMps2} />
      </View>
      <Text variant="body" numeric>
        {`Stopping distance ${dist.text} ${dist.unit}${dist.sdText ? ` (${dist.sdText})` : ''} from ${v0.text} ${v0.unit} · ${rep.stoppingTimeS.toFixed(1)} s`}
      </Text>
      {build ? (
        <Text variant="body" numeric testID={`drill-build-${rep.index}`}>
          {rep.buildUpBelowResolution
            ? 'Brakes on very quickly: under 0.2 s to full braking (faster than the phone can time).'
            : `Brake build-up ${build.text} s (onset to 90 % of full braking)${build.sdText ? `, ${build.sdText}` : ''}`}
        </Text>
      ) : rep.timingHidden ? (
        <Text variant="label" tone="text3">
          {TIMING_HIDDEN_TEXT[rep.timingHidden]}
        </Text>
      ) : null}
    </Card>
  );
}

/** One drill session (feature A5): measured stops, consistency, own-progress comparison, one cue, context. */
export default function DrillResultScreen() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>();
  const router = useRouter();
  const units = useSettings().data?.units ?? 'metric';
  const session = useDrillSession(sessionId).data;
  const all = useDrillSessions().data ?? [];
  const bikes = useBikes().data ?? [];
  const { service, invalidate } = useDrill();
  const [deleting, setDeleting] = useState(false);
  if (session === undefined) return null;
  if (session === null) {
    return (
      <Screen header>
        <EmptyState icon="car-brake-alert" title="Drill not found" body="It may have been deleted." />
      </Screen>
    );
  }
  const r = session.result;
  const bike = bikes.find((b) => b.id === session.bikeId) ?? null;
  const ctx = brakingContext(catalogBike(bike?.catalogId)?.leanClass ?? null);
  const cmp = compareWithOwnSessions(session, all);
  const g2 = (v: number) => `${toG(v).toFixed(2)} g`;
  const consistency = r.consistency;
  return (
    <Screen header testID="drill-result">
      <Stack.Screen options={{ title: 'Drill result' }} />
      <Text variant="tag" tone="accent">
        Braking drill
      </Text>
      <Text variant="title" accessibilityRole="header">
        {`${r.reps.length} measured ${r.reps.length === 1 ? 'stop' : 'stops'} from ${formatSpeed(session.targetKmh / 3.6, units).value} ${formatSpeed(session.targetKmh / 3.6, units).unit}`}
      </Text>
      <Text variant="label" tone="text2">
        {new Date(session.createdAt).toLocaleString()} · {POSITION_LABEL[session.phonePosition]}
      </Text>

      <Card title="Next time" testID="drill-cue">
        <Text variant="body">{coachingCue(r)}</Text>
      </Card>

      {consistency ? (
        <Card title="Consistency" testID="drill-consistency">
          {consistency.peakDecelMps2 ? <Text variant="body">Peak: {spreadText(consistency.peakDecelMps2, g2)}</Text> : null}
          {consistency.meanDecelMps2 ? <Text variant="body">Average: {spreadText(consistency.meanDecelMps2, g2)}</Text> : null}
          {consistency.buildUpS ? <Text variant="body">Build-up: {spreadText(consistency.buildUpS, (v) => `${v.toFixed(2)} s`)}</Text> : null}
          <Text variant="label" tone="text3">
            {`Based on ${consistency.peakDecelMps2?.repCount ?? r.reps.length} stops (${consistency.peakDecelMps2?.confidence ?? 'low'} confidence; 8 or more stops make it high).`}
          </Text>
        </Card>
      ) : (
        <Text variant="label" tone="text3">
          Consistency is shown from 3 measured stops.
        </Text>
      )}

      <Card title="Compared with your earlier drills" testID="drill-compare">
        <Text variant="body">
          {cmp.kind === 'none'
            ? 'This is your first drill from this speed: it becomes the reference for the next ones.'
            : cmp.kind === 'clear'
              ? `Your average deceleration was ${cmp.direction === 'firmer' ? 'firmer' : 'gentler'} than in your last ${cmp.previousCount} ${cmp.previousCount === 1 ? 'session' : 'sessions'} from a similar speed (${g2(cmp.previousMps2)} → ${g2(cmp.previousMps2 + cmp.deltaMps2)}).`
              : `No clear change from your last ${cmp.previousCount} ${cmp.previousCount === 1 ? 'session' : 'sessions'} (${g2(cmp.previousMps2)} before): the difference is within what the phone can measure.`}
        </Text>
      </Card>

      {r.reps.map((rep) => (
        <RepCard key={rep.index} rep={rep} units={units} />
      ))}

      {r.excluded.length > 0 ? (
        <Card title="Not counted">
          {r.excluded.map((x, i) => (
            <Text key={i} variant="label" tone="text2">
              {`At ${Math.round(x.stopOffsetS)} s: ${EXCLUSION_TEXT[x.reason]}`}
            </Text>
          ))}
        </Card>
      ) : null}

      <Card title="What the numbers mean">
        <Text variant="body">
          Peak is the firmest 0.2 s; average is the mean fully developed deceleration (from 80 % to 10 % of the starting speed, the way brake tests
          measure it). Stopping distance runs from when the brakes came on, not from when you saw a reason to stop — the phone cannot know that, so
          there is no reaction time here.
        </Text>
        {ctx.lines.map((l) => (
          <Text key={l} variant="label" tone="text2">
            {l}
          </Text>
        ))}
        <Text variant="label" tone="text2">
          {ctx.bikeLine}
        </Text>
        <Text variant="caption" tone="text3">
          Sources: {ctx.sources.join('; ')}.
        </Text>
      </Card>

      <Banner tone="info" title="Measured with your phone" body={`Values carry their confidence (≈ = medium; muted = rough estimate). Core ${r.coreVersion}.`} />
      <Button
        label="Delete this drill"
        kind="secondary"
        icon="delete-outline"
        busy={deleting}
        onPress={() => {
          setDeleting(true);
          void service.deleteSession(session).finally(() => {
            invalidate();
            router.replace('/drills');
          });
        }}
        testID="drill-delete"
      />
    </Screen>
  );
}
