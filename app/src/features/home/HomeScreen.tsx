import { useRouter } from 'expo-router';
import { View } from 'react-native';

import { shouldResurfaceGuide } from '@/analysis/batteryGuide';
import { styleTitle } from '@/analysis/style';
import { useConsents, useLastRide, useRideProfile, useSettings, useStats } from '@/data/hooks';
import { Banner, Grid, Row } from '@/design/components/Layout';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { ConfidenceValue } from '@/design/components/ConfidenceValue';
import { Icon } from '@/design/components/Icon';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { radius, space, touch } from '@/design/tokens';
import { useCapabilities, usePermissions, usePowerStatus, useStorageUsage } from '@/engine/hooks';
import { isRecordingState, useLiveStore } from '@/engine/liveStore';
import { displayMeasured } from '@/format/confidence';
import { formatClock, formatDurationWords } from '@/format/time';
import { formatDistance } from '@/format/units';
import { RideCard } from '@/features/history/RideCard';

function startOfWeekIso(): string {
  const d = new Date();
  const day = (d.getDay() + 6) % 7;
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - day);
  return d.toISOString();
}

/** Home (research §7.2): Start (or the ride-in-progress banner), readiness chips, last ride and this week. */
export default function HomeScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const settings = useSettings().data;
  const units = settings?.units ?? 'metric';
  const engineState = useLiveStore((s) => s.engineState);
  const live = useLiveStore((s) => s.live);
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
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text variant="display">Ride Buddy</Text>
        <Icon name="motorbike" size={32} tone="accent" />
      </View>

      {recording ? (
        <Card onPress={() => router.push('/ride/live')} accessibilityLabel="Ride in progress, open live screen" testID="home-live-banner" style={{ borderColor: colors.danger, borderWidth: 2 }}>
          <Row>
            <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: engineState === 'PAUSED' ? colors.warn : colors.danger }} />
            <Text variant="title" numeric>
              {engineState === 'PAUSED' ? 'Paused' : 'Recording'} · {formatClock(live?.elapsedS ?? null)}
            </Text>
          </Row>
          <Text tone="text2" numeric>
            {live?.distanceM.value != null ? `${formatDistance(live.distanceM.value, units).value} ${formatDistance(live.distanceM.value, units).unit} · ` : ''}Tap to open the live screen
          </Text>
        </Card>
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
        {storage ? <Chip label={storage.freeBytes < 300e6 ? 'Storage low' : 'Storage OK'} tone={storage.freeBytes < 300e6 ? 'warn' : 'ok'} icon="database" /> : null}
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

      {lastRide ? (
        <View style={{ gap: space.xs }}>
          <Text variant="headline">Last ride</Text>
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
                <Text variant="title" numeric>
                  {week.rideCount}
                </Text>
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
                <Text variant="title" numeric>
                  {week.cornerCount}
                </Text>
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
      <View style={{ height: touch.min, borderRadius: radius.md }} />
    </Screen>
  );
}
