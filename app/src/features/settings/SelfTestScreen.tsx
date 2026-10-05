import { useQueryClient } from '@tanstack/react-query';
import { Stack, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { AppState, View } from 'react-native';

import { evaluateSelfTest, SELF_TEST_DURATION_S, type SelfTestCheck } from '@/analysis/selfTest';
import { useSetSetting } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { HoldButton } from '@/design/components/HoldButton';
import { Icon } from '@/design/components/Icon';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { holdMs, space } from '@/design/tokens';
import { useLiveStore, isRecordingState } from '@/engine/liveStore';
import { engineErrorCode } from '@/engine/types';
import { formatClock } from '@/format/time';
import { useServices } from '@/services/ServicesProvider';

type Phase = { kind: 'intro' } | { kind: 'running'; rideId: string; startedAt: number } | { kind: 'checking' } | { kind: 'result'; rideId: string; passed: boolean; checks: SelfTestCheck[] };

/** 3-minute screen-off check (PHASE2_PLAN §2.7): a real recording with the phone locked, then pass/fail per check. */
export default function SelfTestScreen() {
  const { rideService, rides } = useServices();
  const router = useRouter();
  const qc = useQueryClient();
  const set = useSetSetting();
  const engineState = useLiveStore((s) => s.engineState);
  const [phase, setPhase] = useState<Phase>({ kind: 'intro' });
  const [now, setNow] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (phase.kind !== 'running') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    const sub = AppState.addEventListener('change', () => setNow(Date.now()));
    return () => {
      clearInterval(t);
      sub.remove();
    };
  }, [phase.kind]);

  const start = async () => {
    setError(null);
    try {
      const { rideId } = await rideService.startRide({ bikeId: null, selfTest: true });
      const t0 = Date.now();
      setNow(t0);
      setPhase({ kind: 'running', rideId, startedAt: t0 });
    } catch (e) {
      setError(engineErrorCode(e) === 'ALREADY_RECORDING' ? 'A ride is recording. Stop it first.' : `Could not start: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const finish = async () => {
    setPhase({ kind: 'checking' });
    try {
      const { rideId } = await rideService.stopRide();
      const ride = await rides.getRide(rideId);
      if (!ride) throw new Error('The test recording was not saved');
      const res = evaluateSelfTest(ride);
      set.mutate({ key: 'lastSelfTest', value: { at: new Date().toISOString(), passed: res.passed } });
      setPhase({ kind: 'result', rideId, passed: res.passed, checks: res.checks });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase({ kind: 'intro' });
    }
  };

  const discard = async (rideId: string) => {
    await rideService.deleteRide(rideId).catch(() => undefined);
    await qc.invalidateQueries({ queryKey: qk.rides });
    router.back();
  };

  const elapsed = phase.kind === 'running' ? Math.floor((now - phase.startedAt) / 1000) : 0;
  const remaining = Math.max(0, SELF_TEST_DURATION_S - elapsed);

  return (
    <Screen header testID="self-test">
      <Stack.Screen options={{ title: 'Battery self-check', gestureEnabled: phase.kind !== 'running' }} />
      {phase.kind === 'intro' ? (
        <>
          <Card title="How it works">
            <Text tone="text2">1. Start the check. Ride Buddy records exactly like a ride.</Text>
            <Text tone="text2">2. Lock the phone and leave it on a table for 3 minutes. Don’t open other apps.</Text>
            <Text tone="text2">3. Unlock, come back here and see whether the phone kept recording at full rate.</Text>
            <Text variant="label" tone="text3">
              Near a window or outdoors, the check also confirms a GPS fix. The test recording is deleted afterwards unless you keep it.
            </Text>
          </Card>
          {isRecordingState(engineState) ? <Text tone="warn">A ride is recording right now. Finish it before running the check.</Text> : null}
          <HoldButton label="Hold to start the check" icon="timer-play-outline" durationMs={holdMs.start} disabled={isRecordingState(engineState)} onComplete={() => void start()} testID="self-test-start" />
        </>
      ) : null}
      {phase.kind === 'running' ? (
        <Card>
          <View style={{ alignItems: 'center', gap: space.sm }}>
            <Icon name="cellphone-lock" size={48} tone="accent" />
            <Text variant="headline" center>
              {remaining > 0 ? 'Lock the phone now' : 'Time is up — finish the check'}
            </Text>
            <Text variant="liveLarge" numeric>
              {formatClock(remaining)}
            </Text>
          </View>
          <Button label={remaining > 0 ? `Finish early (${formatClock(elapsed)} recorded)` : 'Finish and check'} kind={remaining > 0 ? 'secondary' : 'primary'} onPress={() => void finish()} testID="self-test-finish" />
        </Card>
      ) : null}
      {phase.kind === 'checking' ? <Text tone="text2">Analysing the recording…</Text> : null}
      {phase.kind === 'result' ? (
        <>
          <Card title={phase.passed ? 'Passed' : 'Needs attention'} testID="self-test-result">
            <Text tone="text2">
              {phase.passed ? 'The phone kept recording at full rate with the screen locked. Long rides should record without gaps.' : 'The phone limited the recording. Follow the tips below, then run the check again.'}
            </Text>
            {phase.checks.map((c) => (
              <View key={c.id} style={{ flexDirection: 'row', gap: space.sm, alignItems: 'flex-start' }}>
                <Icon name={c.passed ? 'check-circle' : c.required ? 'close-circle' : 'information'} tone={c.passed ? 'ok' : c.required ? 'danger' : 'text2'} />
                <View style={{ flex: 1 }}>
                  <Text weight="600">
                    {c.label}: {c.value}
                  </Text>
                  {!c.passed ? (
                    <Text variant="label" tone="text2">
                      {c.fix}
                    </Text>
                  ) : null}
                </View>
              </View>
            ))}
          </Card>
          <Button label="Done (delete test recording)" onPress={() => void discard(phase.rideId)} testID="self-test-done" />
          <Button label="Keep the recording" kind="ghost" onPress={() => router.replace({ pathname: '/ride/[rideId]', params: { rideId: phase.rideId } })} />
          {!phase.passed ? <Button label="Open battery guide" kind="secondary" onPress={() => router.replace('/settings/battery')} /> : null}
        </>
      ) : null}
      {error ? <Text tone="danger">{error}</Text> : null}
    </Screen>
  );
}
