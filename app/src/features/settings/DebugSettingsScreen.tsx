import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { useSetSetting, useSettings } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { ListRow, Segmented, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { useStorageUsage } from '@/engine/hooks';
import { formatBytes } from '@/format/units';
import { formatRideDateTime } from '@/format/time';
import { useServices } from '@/services/ServicesProvider';

const GIB = 1024 ** 3;

/** Debug recordings (PHASE2_PLAN §5.3): raw files per ride, export bundle, engine diagnostics, storage cap. */
export default function DebugSettingsScreen() {
  const { engine } = useServices();
  const router = useRouter();
  const qc = useQueryClient();
  const s = useSettings().data;
  const set = useSetSetting();
  const storage = useStorageUsage().data;
  const raw = useQuery({ queryKey: [...qk.engine, 'raw'], queryFn: () => engine().listRawRides() });
  const [showLog, setShowLog] = useState(false);
  const log = useQuery({ queryKey: [...qk.engine, 'diagnostics'], queryFn: () => engine().getDiagnostics(), enabled: showLog });
  const [msg, setMsg] = useState<string | null>(null);

  const setCap = (bytes: number) => {
    set.mutate({ key: 'rawRetentionMaxBytes', value: bytes });
    engine()
      .setRawRetention(bytes)
      .then(() => qc.invalidateQueries({ queryKey: qk.engine }))
      .catch((e: unknown) => setMsg(e instanceof Error ? e.message : String(e)));
  };

  return (
    <Screen header testID="debug">
      <Stack.Screen options={{ title: 'Debug recordings' }} />
      <Card title="Storage">
        <Text tone="text2" numeric>
          Raw recordings: {formatBytes(storage?.rawBytes)} · free on phone: {formatBytes(storage?.freeBytes)}
        </Text>
        <Text variant="label" tone="text2">
          Keep raw recordings up to
        </Text>
        <Segmented
          options={[
            { value: '1', label: '1 GB' },
            { value: '2', label: '2 GB' },
            { value: '5', label: '5 GB' },
          ]}
          value={String(Math.round((s?.rawRetentionMaxBytes ?? 2 * GIB) / GIB)) as '1' | '2' | '5'}
          onChange={(v) => setCap(Number(v) * GIB)}
        />
        <Text variant="caption" tone="text3">
          The oldest finished rides lose their raw files first; their summaries and analysis stay. Raw files allow re-analysis with future
          versions and debug exports. A 3-hour ride is about 25–35 MB.
        </Text>
      </Card>
      <Card title="Raw recordings">
        <Text variant="label" tone="warn">
          Exports contain your precise route and times. Share them only with the Ride Buddy developer.
        </Text>
        {raw.data && raw.data.length === 0 ? <Text tone="text2">No raw recordings on this phone.</Text> : null}
        {raw.error ? <Text tone="text3">The recording engine is not available on this device.</Text> : null}
        {raw.data?.map((r) => (
          <ListRow
            key={r.rideId}
            title={formatRideDateTime(new Date(r.startedAtUtcMs).toISOString(), null)}
            subtitle={`${r.segments.length} file${r.segments.length === 1 ? '' : 's'} · ${formatBytes(r.totalBytes)}${r.finalized ? '' : ' · not finished'}`}
            icon="file-chart-outline"
            onPress={() => router.push({ pathname: '/ride/[rideId]', params: { rideId: r.rideId } })}
          />
        ))}
        <Text variant="caption" tone="text3">
          Open a ride and choose “Export debug recording” to share its raw files, the engine log and your notes.
        </Text>
      </Card>
      <Card title="Engine log">
        <SwitchRow title="Show recent engine events" value={showLog} onChange={setShowLog} />
        {showLog ? (
          <View style={{ gap: 2 }}>
            {(log.data?.lines ?? []).slice(-80).map((l, i) => (
              <Text key={i} variant="caption" tone="text2" selectable>
                {l}
              </Text>
            ))}
            {log.error ? <Text tone="text3">Diagnostics are not available.</Text> : null}
          </View>
        ) : null}
        <Button label="Refresh" kind="ghost" onPress={() => void qc.invalidateQueries({ queryKey: qk.engine })} />
      </Card>
      <Card>
        <SwitchRow title="Show battery self-check rides in History" value={s?.showSelfTestRides ?? false} onChange={(v) => set.mutate({ key: 'showSelfTestRides', value: v })} />
      </Card>
      {msg ? <Text tone="danger">{msg}</Text> : null}
      <View style={{ height: space.md }} />
    </Screen>
  );
}
