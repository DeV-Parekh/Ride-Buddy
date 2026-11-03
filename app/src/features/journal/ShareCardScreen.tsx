import { Stack, useLocalSearchParams } from 'expo-router';
import { useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';

import { shareCardModel } from '@/analysis/journal';
import { rideTitle } from '@/analysis/rideTitle';
import { routePoints } from '@/analysis/route';
import { styleTitle } from '@/analysis/style';
import { useFlag, useRide, useRideProfile, useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { EmptyState, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { formatDurationWords, formatShortDate } from '@/format/time';
import { formatDistance } from '@/format/units';
import { shareViewAsPng } from '@/services/shareImage';

import { ShareCard } from './ShareCard';

/** A9 share card (Summary → Share card): preview = the exact image shared; made on the phone, nothing uploaded. */
export default function ShareCardScreen() {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const on = useFlag('journal_share');
  const ride = useRide(rideId).data;
  const profile = useRideProfile(rideId).data;
  const units = useSettings().data?.units ?? 'metric';
  const [includeRoute, setIncludeRoute] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<View>(null);
  if (!on) {
    return (
      <Screen header>
        <EmptyState icon="share-off" title="Share card is off" body="This feature is turned off in this build." />
      </Screen>
    );
  }
  if (!ride) return <Screen header>{null}</Screen>;
  const s = ride.summary;
  const st = styleTitle(profile);
  const model = shareCardModel({
    summary: s,
    title: rideTitle({ title: ride.title, startedAt: s.startedAt, timezone: s.timezone, distanceM: s.distanceM, isSelfTest: ride.isSelfTest }, units),
    routePoints: routePoints(s, ride.extras),
    includeRoute,
    styleTitle: st.formed ? st.title : null,
    formatDistance: (m) => formatDistance(m, units),
    formatDuration: formatDurationWords,
    dateText: formatShortDate(s.startedAt, s.timezone),
  });
  const share = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await shareViewAsPng(ref, `ride-buddy-${rideId.slice(0, 8)}`);
      if (r === 'unavailable') setMsg('Sharing is not available on this phone.');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen header testID="share-screen">
      <Stack.Screen options={{ title: 'Share card' }} />
      <ScrollView horizontal contentContainerStyle={{ paddingVertical: space.xs }}>
        <ShareCard ref={ref} model={model} />
      </ScrollView>
      <SwitchRow title="Show route" subtitle="The first and last 500 m are always cut off, so home and destination stay private." value={includeRoute} onChange={setIncludeRoute} testID="share-route" />
      <Text variant="caption" tone="text3">
        No speed is ever shown on the card. Values Ride Buddy is unsure of are left off; “≈” and “est. ±” mark estimates.
      </Text>
      {msg ? <Text tone="text2">{msg}</Text> : null}
      <Button label="Share image" icon="share-variant" busy={busy} onPress={() => void share()} testID="share-go" />
    </Screen>
  );
}
