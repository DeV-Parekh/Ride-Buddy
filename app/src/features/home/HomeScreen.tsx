import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { useShallow } from 'zustand/react/shallow';

import { shouldResurfaceGuide } from '@/analysis/batteryGuide';
import { styleTitle } from '@/analysis/style';
import { useBikes, useConsents, useLastRide, useRideProfile, useSettings, useStats } from '@/data/hooks';
import { Banner, Grid, Row } from '@/design/components/Layout';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { ConfidenceValue } from '@/design/components/ConfidenceValue';
import { MeasuredOdometer, Odometer } from '@/design/components/Odometer';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { fonts, space, touch } from '@/design/tokens';
import { useCapabilities, usePermissions, usePowerStatus, useStorageUsage } from '@/engine/hooks';
import { isRecordingState, useLiveStore } from '@/engine/liveStore';
import { useLiveFeed } from '@/engine/useLiveFeed';
import { WARN_FREE_BYTES } from '@/analysis/readiness';
import { displayMeasured } from '@/format/confidence';
import { formatClock, formatDurationWords } from '@/format/time';
import { formatDistance, formatNumber, type Units } from '@/format/units';
import { RideCard } from '@/features/history/RideCard';
import { BikeArt } from '@/features/garage/BikeArt';
import { GarageBikeCards } from '@/features/garage/GarageBikeCards';

function startOfWeekIso(): string {
  const d = new Date();
  const day = (d.getDay() + 6) % 7;
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - day);
  return d.toISOString();
}

/**
 * The ride-in-progress card. It is the only part of the Garage that reads live metrics, and it selects the drawn text,
 * so a 5 Hz tick re-renders this card at most once a second (the clock) and never the rest of the Garage, which stays
 * mounted under the live screen (audit P1).
 */
function RecordingBanner({ paused, units, onOpen }: { paused: boolean; units: Units; onOpen: () => void }) {
  const { colors } = useTheme();
  const [clock, dist] = useLiveStore(
    useShallow((s) => {
      const m = s.live;
      const d = m?.distanceM;
      const fd = d?.value != null && d.confidence !== null ? formatDistance(d.value, units) : null;
      const distText = fd && d ? `${d.confidence === 'medium' ? '≈' : ''}${fd.value} ${fd.unit}${d.confidence === 'low' ? ' (rough)' : ''} · ` : '';
      return [formatClock(m?.elapsedS ?? null), distText] as const;
    }),
  );
  return (
    <Card onPress={onOpen} accessibilityLabel="Ride in progress, open live screen" testID="home-live-banner" style={{ borderColor: colors.danger, borderWidth: 2 }}>
      <Row>
        <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: paused ? colors.warn : colors.danger }} />
        <Text variant="title" numeric>
          {paused ? 'Paused' : 'Recording'} · {clock}
        </Text>
      </Row>
      <Text tone="text2" numeric>
        {dist}
        Tap to open the live screen
      </Text>
    </Card>
  );
}

/** Small Michroma kicker above a section. */
function Kicker({ children }: { children: string }) {
  return (
    <Text variant="tag" tone="text3">
      {children}
    </Text>
  );
}

/**
 * Garage (design round 5, research §7.2): the rider's bike as the hero with the distance ridden on rolling drums,
 * then Start (or the ride-in-progress banner), readiness chips, last ride and this week.
 */
export default function HomeScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const settings = useSettings().data;
  const units = settings?.units ?? 'metric';
  const engineState = useLiveStore((s) => s.engineState);
  const unfinished = useLiveStore((s) => s.unfinished);
  const persistError = useLiveStore((s) => s.lastPersistError);
  const recording = isRecordingState(engineState);
  const perms = usePermissions().data;
  const power = usePowerStatus().data;
  const caps = useCapabilities().data;
  const storage = useStorageUsage().data;
  const consents = useConsents().data;
  const lastRide = useLastRide().data;
  const lastProfile = useRideProfile(lastRide?.id).data;
  const week = useStats({ from: startOfWeekIso() }).data;
  const bikes = useBikes().data ?? [];
  const bike = bikes.find((b) => b.isDefault) ?? bikes[0];
  // The hero sits under one bike's name, so it is that bike's own distance (all rides when no bike is set up).
  const ridden = useStats(bike ? { bikeId: bike.id } : {}).data;
  const riddenD = ridden ? displayMeasured('Ridden', ridden.distanceM, (v) => formatDistance(v, units), { nullReason: 'no GPS distance yet' }) : null;
  // Live metrics keep flowing while the Garage shows the recording banner (otherwise the time would freeze).
  useLiveFeed(recording);
  const consentOk = consents?.ride_recording?.granted === true;

  const resurface = shouldResurfaceGuide({
    guideCompletedAt: settings?.batteryGuideCompletedAt ?? null,
    guideRomVersion: settings?.batteryGuideRomVersion ?? null,
    currentRomVersion: power?.rom.version ?? caps?.rom.version ?? null,
    lastSelfTestPassed: settings?.lastSelfTest?.passed ?? null,
    lastRideServiceRestarts: lastRide?.serviceRestarts ?? null,
  });

  return (
    <Screen testID="home">
      <View style={{ marginHorizontal: -space.md, marginTop: -space.md, paddingTop: space.md, paddingHorizontal: space.md, overflow: 'hidden' }} testID="garage-stage">
        {/* Huge faded distance behind the bike: texture, not information (the real value is below). */}
        <Text
          numberOfLines={1}
          ellipsizeMode="clip"
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={{ position: 'absolute', top: 64, left: 0, right: 0, textAlign: 'center', fontFamily: fonts.body, fontWeight: '700', fontSize: 120, lineHeight: 124, color: colors.text, opacity: 0.05 }}
        >
          {riddenD && riddenD.confidence !== null ? riddenD.text.replace('≈', '') : ''}
        </Text>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <View style={{ flex: 1 }}>
            <Text variant="display" numberOfLines={1} accessibilityRole="header">
              {bike ? (bike.nickname ?? bike.model) : 'Your garage'}
            </Text>
            <Text variant="label" tone="text2" weight="400" numberOfLines={1}>
              {bike ? `${bike.make} ${bike.model}${bike.variant ? ` ${bike.variant}` : ''}` : 'Add your bike in Rider → Settings → Bikes'}
            </Text>
          </View>
          <Kicker>Garage</Kicker>
        </View>
        <BikeArt height={176} />
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: space.xs, paddingBottom: space.xs, minHeight: 40 }}>
          <Kicker>{bike ? 'Ridden on this bike' : 'Ridden'}</Kicker>
          {riddenD ? <MeasuredOdometer display={riddenD} size={20} testID="garage-odo" /> : null}
        </View>
        {ridden && ridden.ridesWithUnknownDistance > 0 ? (
          <Text variant="caption" tone="text3" style={{ paddingBottom: space.xs }}>
            {ridden.ridesWithUnknownDistance} ride{ridden.ridesWithUnknownDistance === 1 ? '' : 's'} without GPS not included
          </Text>
        ) : null}
      </View>

      {recording ? (
        <RecordingBanner paused={engineState === 'PAUSED'} units={units} onOpen={() => router.push('/ride/live')} />
      ) : (
        <View style={{ gap: space.xs }}>
          <Button
            label="Start ride"
            icon="play-circle"
            size="large"
            onPress={() => router.push('/ride/start')}
            disabled={!consentOk}
            testID="home-start"
            accessibilityHint="Opens the pre-ride checks"
          />
          {!consentOk ? (
            <Text variant="label" tone="warn">
              Recording consent was withdrawn. Give it again in Settings → Privacy to record rides.
            </Text>
          ) : null}
        </View>
      )}

      <Row wrap>
        <Chip
          label={perms ? (perms.location === 'granted' && perms.gpsProviderEnabled ? 'GPS ready' : 'GPS needs attention') : 'GPS …'}
          tone={perms ? (perms.location === 'granted' && perms.gpsProviderEnabled ? 'ok' : 'danger') : 'neutral'}
          icon="crosshairs-gps"
          onPress={() => router.push('/ride/start')}
        />
        <Chip
          label={power ? (power.backgroundRestricted ? 'Battery: Restricted' : power.ignoringBatteryOptimizations && !resurface ? 'Battery OK' : 'Battery: check settings') : 'Battery …'}
          tone={power ? (power.backgroundRestricted ? 'danger' : power.ignoringBatteryOptimizations && !resurface ? 'ok' : 'warn') : 'neutral'}
          icon="battery-heart-variant"
          onPress={() => router.push('/settings/battery')}
        />
        {storage ? <Chip label={storage.freeBytes < WARN_FREE_BYTES ? 'Storage low' : 'Storage OK'} tone={storage.freeBytes < WARN_FREE_BYTES ? 'warn' : 'ok'} icon="database" /> : null}
      </Row>

      {unfinished.map((u) => (
        <Banner
          key={u.rideId}
          tone="warn"
          title="Unfinished ride"
          body={`Recorded ${formatDurationWords(u.recordedS)} before it stopped. Resume it or analyse what was recorded.`}
          action={<Button label="Open" kind="secondary" onPress={() => router.push('/ride/recover')} />}
        />
      ))}
      {persistError ? <Banner tone="danger" title="A finished ride could not be saved yet" body={`It is kept safely and will be saved on the next start. (${persistError})`} /> : null}
      {resurface && !recording ? (
        <Banner
          tone="warn"
          title="Recording reliability: check battery settings"
          body={
            (lastRide?.serviceRestarts ?? 0) > 0
              ? 'Your last ride was interrupted by the phone. Re-check the battery steps so long rides keep recording.'
              : 'Phones stop background apps to save battery. A 2-minute guide keeps long rides recording.'
          }
          action={<Button label="Open battery guide" kind="secondary" onPress={() => router.push('/settings/battery')} />}
        />
      ) : null}

      {bike && !recording ? <GarageBikeCards bikeId={bike.id} /> : null}

      {lastRide ? (
        <View style={{ gap: space.xs }}>
          <Kicker>Last ride</Kicker>
          <RideCard ride={lastRide} units={units} styleTitle={lastProfile ? styleTitle(lastProfile).title : null} testID="home-last-ride" />
        </View>
      ) : (
        <Card>
          <Text variant="headline">No rides yet</Text>
          <Text tone="text2">Start your first ride, put the phone in your pocket and ride. Your summary and Bike Riding Analysis appear here.</Text>
        </Card>
      )}

      <Card title="This week">
        {week ? (
          <Grid>
            {[
              <View key="rides">
                <Text variant="label" tone="text2">
                  Rides
                </Text>
                <Odometer value={formatNumber(week.rideCount)} size={24} />
              </View>,
              <ConfidenceValue key="dist" label="Distance" display={displayMeasured('Distance this week', week.distanceM, (v) => formatDistance(v, units))} />,
              <View key="time">
                <Text variant="label" tone="text2">
                  Moving time
                </Text>
                <Text variant="title" numeric>
                  {formatDurationWords(week.movingTimeS)}
                </Text>
              </View>,
              <View key="corners">
                <Text variant="label" tone="text2">
                  Corners
                </Text>
                <Odometer value={formatNumber(week.cornerCount)} size={24} />
              </View>,
            ]}
          </Grid>
        ) : null}
        {week && week.ridesWithUnknownDistance > 0 ? (
          <Text variant="label" tone="text3">
            {week.ridesWithUnknownDistance} ride{week.ridesWithUnknownDistance === 1 ? '' : 's'} without GPS distance not included.
          </Text>
        ) : null}
      </Card>
      <View style={{ height: touch.min }} />
    </Screen>
  );
}
