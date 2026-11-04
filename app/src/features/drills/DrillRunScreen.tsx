import { useQuery } from '@tanstack/react-query';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';

import { useSettings } from '@/data/hooks';
import { haptic } from '@/design/haptics';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { HoldButton } from '@/design/components/HoldButton';
import { Banner } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { useLiveStore } from '@/engine/liveStore';
import { useLiveFeed } from '@/engine/useLiveFeed';
import { formatSpeed } from '@/format/units';

import { drillTick, INITIAL_DRILL_STATE, PHASE_TEXT, type DrillLiveState } from './drillLogic';
import type { DrillOutcome } from './drillService';
import { drillKeys, useDrill } from './hooks';

/** Current speed as drawn text: re-renders only this line, and only when the shown value changes (audit-app P2). */
function SpeedNow({ units }: { units: 'metric' | 'imperial' }) {
  const text = useLiveStore((s) => {
    const f = formatSpeed(s.live?.speedMps.value, units);
    return `${f.value} ${f.unit}`;
  });
  return (
    <Text variant="body" tone="text2" numeric>
      {text}
    </Text>
  );
}

/**
 * The running drill (feature A5): live guidance from the engine's 5 Hz metrics while the screen is open. The engine
 * records everything with the screen off too; the measured stops come from core when the rider finishes.
 */
export default function DrillRunScreen() {
  const router = useRouter();
  const { store, service, invalidate } = useDrill();
  const units = useSettings().data?.units ?? 'metric';
  const pending = useQuery({ queryKey: [...drillKeys.pending, 'run'], queryFn: () => store.getPending() });
  const p = pending.data ?? null;
  const [state, setState] = useState<DrillLiveState>(INITIAL_DRILL_STATE);
  const stateRef = useRef(state);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<DrillOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const aborting = useRef(false);

  useLiveFeed(p !== null && outcome === null);

  useFocusEffect(
    useCallback(() => {
      if (p?.options.phonePosition !== 'MOUNTED') return undefined;
      void activateKeepAwakeAsync('drill').catch(() => undefined);
      return () => void deactivateKeepAwake('drill');
    }, [p?.options.phonePosition]),
  );

  const abort = useCallback(async () => {
    if (aborting.current) return;
    aborting.current = true;
    haptic('warning');
    try {
      setOutcome(await service.abort());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      invalidate();
    }
  }, [service, invalidate]);

  // Every live tick goes through the guidance machine; React re-renders only when the phase, count or text changes.
  useEffect(() => {
    if (!p) return undefined;
    const target = p.options.targetSpeedMps ?? 20 / 3.6;
    return useLiveStore.subscribe((s) => {
      const m = s.live;
      if (!m || m.rideId !== p.rideId) return;
      const prev = stateRef.current;
      const next = drillTick(prev, m, target);
      stateRef.current = next;
      if (next.phase !== prev.phase || next.stops !== prev.stops) {
        setState(next);
        if (next.stops > prev.stops) haptic('confirm');
        if (next.phase === 'aborted') void abort();
      }
    });
  }, [p, abort]);

  const finish = async () => {
    setBusy(true);
    setError(null);
    try {
      const o = await service.finish();
      invalidate();
      if (o.kind === 'saved') router.replace({ pathname: '/drills/[sessionId]', params: { sessionId: o.session.id } });
      else setOutcome(o);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (outcome && outcome.kind !== 'saved') {
    return (
      <Screen header testID="drill-ended">
        <Stack.Screen options={{ title: 'Braking drill' }} />
        <Banner tone="warn" title={PHASE_TEXT.aborted.title} body={PHASE_TEXT.aborted.body} testID="drill-aborted" />
        <Text variant="body" tone="text2">
          Braking practice stays below 40 km/h: the higher the speed, the less room there is for a mistake. Start again at 20 or 30 km/h.
        </Text>
        <Button label="Back to braking practice" kind="secondary" onPress={() => router.replace('/drills')} testID="drill-ended-back" />
      </Screen>
    );
  }

  if (pending.isSuccess && !p) {
    return (
      <Screen header>
        <Stack.Screen options={{ title: 'Braking drill' }} />
        <Text variant="body">No drill is running.</Text>
        <Button label="Braking practice" kind="secondary" onPress={() => router.replace('/drills')} />
      </Screen>
    );
  }

  const text = PHASE_TEXT[state.phase];
  const target = p?.options.targetSpeedMps ?? null;
  const targetF = formatSpeed(target, units);
  return (
    <Screen header testID="drill-run">
      <Stack.Screen options={{ title: 'Braking drill' }} />
      <Card>
        <Text variant="tag" tone="accent">
          {text.title}
        </Text>
        <Text variant="title" testID="drill-phase">
          {text.body}
        </Text>
      </Card>
      <View style={{ flexDirection: 'row', gap: space.md }}>
        <Card style={{ flex: 1 }}>
          <Text variant="label" tone="text2">
            Stops
          </Text>
          <Text variant="liveMedium" numeric testID="drill-stops">
            {state.stops}
          </Text>
        </Card>
        <Card style={{ flex: 1 }}>
          <Text variant="label" tone="text2">
            Target · now
          </Text>
          <Text variant="headline" numeric>
            {targetF.value} {targetF.unit}
          </Text>
          <SpeedNow units={units} />
        </Card>
      </View>
      <Text variant="label" tone="text3">
        Stops are counted live as a guide. They are measured exactly from the recording when you finish. Put the phone away between runs if it is in a
        pocket; recording continues with the screen off.
      </Text>
      {error ? <Banner tone="danger" title="Something went wrong" body={error} /> : null}
      <HoldButton label="Hold to finish the drill" holdingLabel="Keep holding…" durationMs={1200} onComplete={() => void finish()} disabled={busy || !p} testID="drill-finish" />
    </Screen>
  );
}
