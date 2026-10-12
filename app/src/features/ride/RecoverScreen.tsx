import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { unfinishedReasonText } from '@/analysis/dataQuality';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { HoldButton } from '@/design/components/HoldButton';
import { EmptyState } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { holdMs, space } from '@/design/tokens';
import { useLiveStore } from '@/engine/liveStore';
import type { UnfinishedRide } from '@/engine/types';
import { formatBytes } from '@/format/units';
import { formatDurationWords, formatRideDateTime } from '@/format/time';
import { useServices } from '@/services/ServicesProvider';

/** Unfinished ride (research §7.5): Resume (when possible), Finish & analyse, or Discard (two-step). */
export default function RecoverScreen() {
  const unfinished = useLiveStore((s) => s.unfinished);
  const router = useRouter();
  if (unfinished.length === 0) {
    return (
      <Screen header>
        <EmptyState icon="check-circle-outline" title="Nothing to recover" body="There is no unfinished ride." action={<Button label="Go to Garage" onPress={() => router.replace('/')} />} />
      </Screen>
    );
  }
  return (
    <Screen header testID="recover">
      {unfinished.map((u) => (
        <UnfinishedCard key={u.rideId} ride={u} />
      ))}
    </Screen>
  );
}

function UnfinishedCard({ ride }: { ride: UnfinishedRide }) {
  const { engine, rideService, bridge } = useServices();
  const router = useRouter();
  const [busy, setBusy] = useState<'resume' | 'finish' | 'discard' | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (kind: 'resume' | 'finish' | 'discard') => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'resume') {
        await engine().resumeUnfinishedRide(ride.rideId);
        await bridge.sync();
        router.replace('/ride/live');
      } else if (kind === 'finish') {
        const rideId = await rideService.finalizeUnfinished(ride.rideId);
        await bridge.refreshUnfinished();
        router.replace({ pathname: '/ride/[rideId]', params: { rideId } });
      } else {
        await rideService.discardUnfinished(ride.rideId);
        await bridge.refreshUnfinished();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title={`Ride started ${formatRideDateTime(new Date(ride.startedAtUtcMs).toISOString(), null)}`}>
      <Text tone="text2">{unfinishedReasonText(ride)}</Text>
      <Text numeric>
        Recorded {formatDurationWords(ride.recordedS)} · {ride.segmentCount} file{ride.segmentCount === 1 ? '' : 's'} · {formatBytes(ride.totalBytes)}
      </Text>
      {error ? <Text tone="danger">{error}</Text> : null}
      <View style={{ gap: space.sm }}>
        {ride.canResume ? (
          <HoldButton label="Hold to resume recording" icon="play" durationMs={holdMs.start} onComplete={() => void run('resume')} disabled={busy !== null} testID="recover-resume" />
        ) : null}
        <Button label="Finish & analyse" kind={ride.canResume ? 'secondary' : 'primary'} icon="chart-box" busy={busy === 'finish'} onPress={() => void run('finish')} testID="recover-finish" />
        {confirmDiscard ? (
          <View style={{ gap: space.xs }}>
            <Text tone="warn">This deletes the recorded data of this ride. It cannot be undone.</Text>
            <HoldButton label="Hold to discard" kind="danger" icon="delete" durationMs={holdMs.destructive} onComplete={() => void run('discard')} disabled={busy !== null} testID="recover-discard-confirm" />
            <Button label="Keep it" kind="ghost" onPress={() => setConfirmDiscard(false)} />
          </View>
        ) : (
          <Button label="Discard" kind="ghost" icon="delete-outline" onPress={() => setConfirmDiscard(true)} testID="recover-discard" />
        )}
      </View>
    </Card>
  );
}
