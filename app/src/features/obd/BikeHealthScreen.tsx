import { Stack } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';

import type { ObdLiveSnapshot } from '@ride-engine';

import { FLAG_INFO } from '@/data/flags';
import { useBikes } from '@/data/hooks';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Banner, ListRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { useLiveStore } from '@/engine/liveStore';
import { engineErrorCode, type ObdStatus } from '@/engine/types';
import { safetyEngine } from '@/features/crash/emergency';
import { formatRideDateTime } from '@/format/time';
import { useServices } from '@/services/ServicesProvider';

import { DTC_SOURCE_NOTE, explainDtc } from './dtc';
import { GearEstimator, type GearEstimate } from './gear';
import { addDtcRead, loadDtcReads, loadGears, loadObdTrend, OBD_SIGNAL_LABELS, saveGears, trendNotes, type DtcRead, type RideObdPoint } from './health';

type Candidate = { address: string; name: string | null; rssi: number };

const STATE_TEXT: Record<ObdStatus['state'], string> = {
  DISABLED: 'Bike Health is off',
  IDLE: 'Not connected',
  SCANNING: 'Searching for adapters…',
  CONNECTING: 'Connecting…',
  INITIALIZING: 'Talking to the bike’s ECU (up to 40 s on K-line bikes)…',
  POLLING: 'Connected',
  ERROR: 'Connection lost',
};

const PROTOCOLS: Record<string, string> = {
  '1': 'SAE J1850 PWM', '2': 'SAE J1850 VPW', '3': 'ISO 9141-2', '4': 'ISO 14230-4 KWP (slow init)', '5': 'ISO 14230-4 KWP (fast init, K-line)',
  '6': 'ISO 15765-4 CAN 11 bit 500k', '7': 'ISO 15765-4 CAN 29 bit 500k', '8': 'ISO 15765-4 CAN 11 bit 250k', '9': 'ISO 15765-4 CAN 29 bit 250k', A: 'SAE J1939',
};

export function errorText(e: unknown): string {
  switch (engineErrorCode(e)) {
    case 'FEATURE_DISABLED':
      return 'Bike Health is off. Turn it on in Settings → Feature flags.';
    case 'PERMISSION_DENIED':
      return 'Bluetooth permission is needed to find and connect to the adapter.';
    case 'BLUETOOTH_UNAVAILABLE':
      return 'Bluetooth is off or this phone has no Bluetooth LE. Turn Bluetooth on and try again.';
    case 'OBD_TIMEOUT':
      return 'The adapter did not answer in time. Is the ignition on and the adapter powered?';
    case 'OBD_PROTOCOL_ERROR':
      return 'The adapter answered, but the bike’s ECU did not on any OBD protocol. Check the brand cable and that the ignition is on (some bikes need the engine running).';
    case 'OBD_NOT_CONNECTED':
      return 'The adapter is not connected.';
    default:
      return e instanceof Error ? e.message : String(e);
  }
}

/** Live rows: value formatter per ObdLive field, keyed by ObdSignal id (CONTRACTS §6.4). */
const LIVE_ROWS: { id: number; label: string; value: (s: ObdLiveSnapshot) => string | null }[] = [
  { id: 1, label: 'Engine speed', value: (s) => (s.engineRpm === null ? null : `${Math.round(s.engineRpm)} rpm`) },
  { id: 2, label: 'Coolant', value: (s) => (s.coolantTempC === null ? null : `${Math.round(s.coolantTempC)} °C`) },
  { id: 3, label: 'Intake air', value: (s) => (s.intakeAirTempC === null ? null : `${Math.round(s.intakeAirTempC)} °C`) },
  { id: 4, label: 'Throttle', value: (s) => (s.throttlePct === null ? null : `${Math.round(s.throttlePct)} %`) },
  { id: 5, label: 'Engine load', value: (s) => (s.engineLoadPct === null ? null : `${Math.round(s.engineLoadPct)} %`) },
  { id: 6, label: 'Intake pressure', value: (s) => (s.mapPa === null ? null : `${Math.round(s.mapPa / 1000)} kPa`) },
  { id: 11, label: 'ECU voltage', value: (s) => (s.batteryV === null ? null : `${s.batteryV.toFixed(1)} V`) },
  { id: 12, label: 'Bike’s speed', value: (s) => (s.vehicleSpeedMps === null ? null : `${Math.round(s.vehicleSpeedMps * 3.6)} km/h`) },
  { id: 13, label: 'Check-engine light', value: (s) => (s.milOn === null ? null : s.milOn ? 'ON' : 'off') },
  { id: 14, label: 'Stored fault codes', value: (s) => (s.dtcCount === null ? null : String(s.dtcCount)) },
];

/**
 * Bike Health (flag `obd_bike_health`, experimental; ARCHITECTURE §2.4, PHASE2_PLAN §1.8): pair a BLE ELM327-style
 * adapter, live engine data with only what the bike supports, gear from RPM vs speed with honest confidence, fault
 * codes in plain language (read-only), and trends of this bike's own rides.
 */
export default function BikeHealthScreen() {
  const { engine, flags, meta, db } = useServices();
  const flagOn = flags.isOn('obd_bike_health');
  const bikes = useBikes().data ?? [];
  const bike = bikes.find((b) => b.isDefault) ?? bikes[0] ?? null;
  const bikeId = bike?.id ?? null;
  const live = useLiveStore((s) => s.live);
  const riding = live !== null;
  const gnssSpeed = live?.speedMps.value ?? null;

  const [status, setStatus] = useState<ObdStatus | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [snap, setSnap] = useState<ObdLiveSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [dtcs, setDtcs] = useState<DtcRead[]>([]);
  const [trend, setTrend] = useState<RideObdPoint[]>([]);
  const [gear, setGear] = useState<GearEstimate | null>(null);
  const estimator = useRef<GearEstimator | null>(null);
  const speedRef = useRef<number | null>(null);
  useEffect(() => {
    speedRef.current = gnssSpeed;
  }, [gnssSpeed]);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await engine().obdGetStatus());
    } catch {
      setStatus(null);
    }
  }, [engine]);

  useEffect(() => {
    engine()
      .obdGetStatus()
      .then(setStatus, () => setStatus(null));
    const sub = engine().addListener('onObdStatus', setStatus);
    return () => sub.remove();
  }, [engine]);

  useEffect(() => {
    void loadDtcReads(meta, bikeId).then(setDtcs);
    void loadObdTrend(db, bikeId).then(setTrend);
    void loadGears(meta, bikeId).then((g) => {
      estimator.current = new GearEstimator(g);
    });
  }, [meta, db, bikeId]);

  const connected = status?.state === 'POLLING';
  const safety = safetyEngine(engine());

  // Live values while connected: 2 Hz (gear learning needs paired RPM and speed readings).
  useEffect(() => {
    if (!connected || !safety) return;
    let stopped = false;
    let lastSave = Date.now();
    const timer = setInterval(() => {
      void safety
        .obdGetLive()
        .then((s) => {
          if (stopped) return;
          setSnap(s);
          const est = estimator.current;
          if (!est) return;
          const fromBike = s.vehicleSpeedMps !== null;
          const speed = s.vehicleSpeedMps ?? speedRef.current;
          est.add(Date.now(), s.engineRpm, speed);
          setGear(est.estimate(s.engineRpm, speed, fromBike));
          if (Date.now() - lastSave > 30_000) {
            lastSave = Date.now();
            void saveGears(meta, bikeId, est.learned());
          }
        })
        .catch(() => undefined);
    }, 500);
    return () => {
      stopped = true;
      clearInterval(timer);
      const est = estimator.current;
      if (est && est.learned().ratios.length > 0) void saveGears(meta, bikeId, est.learned());
    };
  }, [connected, safety, meta, bikeId]);

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(null);
      void refreshStatus();
    }
  };

  const scan = () =>
    run('scan', async () => {
      const perm = await engine().requestPermission('bluetooth');
      if (perm !== 'granted') {
        setMsg(perm === 'blocked' ? 'Bluetooth permission is blocked. Allow “Nearby devices” in the app’s settings.' : 'Bluetooth permission is needed to find the adapter.');
        if (perm === 'blocked') await engine().openAppSettings();
        return;
      }
      const found = await engine().obdScan(8_000);
      setCandidates(found);
    });

  const readCodes = () =>
    run('dtc', async () => {
      const r = await engine().obdReadDtcs();
      setDtcs(await addDtcRead(meta, bikeId, { atIso: new Date().toISOString(), stored: r.stored, pending: r.pending }));
    });

  if (!flagOn) {
    return (
      <Screen header testID="bike-health">
        <Stack.Screen options={{ title: 'Bike Health' }} />
        <Banner tone="info" title="Bike Health is off" body={`${FLAG_INFO.obd_bike_health.description} Turn it on in Settings → Feature flags to pair an adapter.`} testID="bike-health-off" />
      </Screen>
    );
  }

  const supported = new Set(snap?.supportedSignals ?? status?.supportedSignals ?? []);
  const lastRead = dtcs[0] ?? null;
  const notes = trendNotes(trend);

  return (
    <Screen header testID="bike-health">
      <Stack.Screen options={{ title: 'Bike Health' }} />
      <Banner tone="warn" title="Experimental" body="Not yet tested on a real bike. Read-only: Ride Buddy never clears codes or changes anything on the bike." />

      <Card title="Adapter" right={<Chip label={status ? STATE_TEXT[status.state] : 'Engine unavailable'} tone={connected ? 'ok' : status?.state === 'ERROR' ? 'danger' : 'neutral'} />} testID="bike-health-adapter">
        <Text tone="text2">
          {bike ? `For ${bikeLabel(bike)}. ` : ''}Plug a Bluetooth LE ELM327-style adapter into the bike’s OBD socket (most Indian bikes need a brand-specific cable), switch the ignition on, then search.
        </Text>
        {status?.adapter ? (
          <Text variant="caption" tone="text3">
            {status.adapter.name ?? 'Adapter'} · {status.adapter.elmVersion ?? 'ELM327'}
            {status.adapter.isStn ? ' (STN)' : ''}
            {status.protocol ? ` · ${PROTOCOLS[status.protocol.replace(/^A/, '')] ?? `protocol ${status.protocol}`}` : ''}
          </Text>
        ) : null}
        {connected ? (
          <Button label="Disconnect" kind="secondary" busy={busy === 'disconnect'} onPress={() => void run('disconnect', () => engine().obdDisconnect())} testID="bike-health-disconnect" />
        ) : (
          <Button label="Search for adapters" icon="bluetooth-connect" busy={busy === 'scan'} onPress={() => void scan()} testID="bike-health-scan" />
        )}
        {!connected && candidates !== null ? (
          candidates.length === 0 ? (
            <Text tone="text2" testID="bike-health-none">
              No OBD adapter found. Is it powered (ignition on) and a Bluetooth LE model? Classic-Bluetooth-only adapters are not supported yet.
            </Text>
          ) : (
            candidates.map((c) => (
              <ListRow
                key={c.address}
                title={c.name ?? 'Unnamed adapter'}
                subtitle={`${c.address} · signal ${c.rssi} dBm`}
                icon="car-connected"
                onPress={() => void run(`connect-${c.address}`, () => engine().obdConnect(c.address))}
                testID={`bike-health-candidate-${c.address}`}
              />
            ))
          )
        ) : null}
        {busy?.startsWith('connect-') ? <Text tone="text2">{STATE_TEXT.INITIALIZING}</Text> : null}
      </Card>

      {connected ? (
        <Card title={riding ? 'Engine now (riding)' : 'Engine now'} testID="bike-health-live">
          {LIVE_ROWS.filter((r) => supported.has(r.id)).map((r) => (
            <View key={r.id} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Text tone="text2">{r.label}</Text>
              <Text weight="700" numeric>
                {(snap && r.value(snap)) ?? '—'}
              </Text>
            </View>
          ))}
          {snap?.adapterVoltageV != null ? (
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Text tone="text2">Battery (adapter reading)</Text>
              <Text weight="700" numeric>
                {snap.adapterVoltageV.toFixed(1)} V
              </Text>
            </View>
          ) : null}
          <GearRow gear={gear} rpmSupported={supported.has(1)} speedSource={snap?.vehicleSpeedMps != null ? 'bike' : riding ? 'gps' : 'none'} />
          <Text variant="caption" tone="text3" testID="bike-health-unsupported">
            Not supported by this bike: {Object.entries(OBD_SIGNAL_LABELS).filter(([id]) => !supported.has(Number(id))).map(([, l]) => l).join(', ') || 'none'}.
          </Text>
          {snap?.ageMs != null && snap.ageMs > 3_000 ? <Text tone="warn">Last reading {Math.round(snap.ageMs / 1000)} s ago.</Text> : null}
        </Card>
      ) : null}

      <Card title="Fault codes" testID="bike-health-dtc">
        <Text tone="text2">Reads stored (Mode 03) and pending (Mode 07) codes. Read-only: codes are never cleared.</Text>
        <Button label="Read fault codes" icon="engine" kind="secondary" disabled={!connected} busy={busy === 'dtc'} onPress={() => void readCodes()} testID="bike-health-read-dtc" />
        {lastRead ? <DtcList read={lastRead} /> : <Text tone="text3">No codes read yet.</Text>}
        <Text variant="caption" tone="text3">
          {DTC_SOURCE_NOTE}
        </Text>
      </Card>

      <Card title="Health trends" testID="bike-health-trends">
        {notes.map((n) => (
          <Text key={n.text} tone={n.tone === 'warn' ? 'warn' : n.tone === 'ok' ? 'text' : 'text2'}>
            • {n.text}
          </Text>
        ))}
        {trend.slice(0, 12).map((p) => (
          <ListRow
            key={p.rideId}
            title={formatRideDateTime(p.startedAt, null)}
            subtitle={[
              p.coolantMaxC !== null ? `coolant max ${Math.round(p.coolantMaxC)} °C` : null,
              p.batteryMinV !== null ? `ECU min ${p.batteryMinV.toFixed(1)} V` : null,
              p.dtcsSeen.length > 0 ? `codes ${p.dtcsSeen.join(', ')}` : 'no codes',
            ]
              .filter(Boolean)
              .join(' · ')}
            icon="chart-line"
          />
        ))}
        {dtcs.length > 1 ? (
          <Text variant="caption" tone="text3">
            {dtcs.length} code reads kept on this phone (latest {formatRideDateTime(dtcs[0]?.atIso ?? '', null)}).
          </Text>
        ) : null}
      </Card>
      {msg ? (
        <Text tone="danger" testID="bike-health-msg">
          {msg}
        </Text>
      ) : null}
    </Screen>
  );
}

function GearRow({ gear, rpmSupported, speedSource }: { gear: GearEstimate | null; rpmSupported: boolean; speedSource: 'bike' | 'gps' | 'none' }) {
  let value = '—';
  let note: string;
  if (!rpmSupported) note = 'Needs engine speed (RPM), which this bike does not report.';
  else if (speedSource === 'none') note = 'Needs road speed: the bike does not report it, so the gear shows during a ride (GPS speed).';
  else if (gear === null) note = 'No gear: stopped, clutch in, shifting, or the gears are still being learned from your riding.';
  else {
    value = String(gear.gear);
    note = `Position among the ${gear.gearsSeen} gear${gear.gearsSeen === 1 ? '' : 's'} learned so far (may be low until every gear has been used) · ${gear.confidence} confidence${speedSource === 'gps' ? ' (GPS speed)' : ''}`;
  }
  return (
    <View style={{ gap: 2 }} testID="bike-health-gear">
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text tone="text2">Gear (computed)</Text>
        <Text weight="700" numeric>
          {value}
        </Text>
      </View>
      <Text variant="caption" tone="text3">
        {note}
      </Text>
    </View>
  );
}

function DtcList({ read }: { read: DtcRead }) {
  const all = [...read.stored.map((c) => ({ c, pending: false })), ...read.pending.filter((c) => !read.stored.includes(c)).map((c) => ({ c, pending: true }))];
  if (all.length === 0) {
    return (
      <Text tone="ok" testID="bike-health-no-codes">
        No fault codes ({formatRideDateTime(read.atIso, null)}).
      </Text>
    );
  }
  return (
    <View style={{ gap: space.sm }} testID="bike-health-codes">
      <Text variant="caption" tone="text3">
        Read {formatRideDateTime(read.atIso, null)}
      </Text>
      {all.map(({ c, pending }) => {
        const x = explainDtc(c);
        return (
          <View key={`${c}-${pending}`} style={{ gap: 2 }} testID={`bike-health-code-${c}`}>
            <View style={{ flexDirection: 'row', gap: space.xs, alignItems: 'center', flexWrap: 'wrap' }}>
              <Text weight="700">{c}</Text>
              <Chip label={pending ? 'Pending' : 'Stored'} tone={pending ? 'neutral' : 'warn'} />
              {x.kind === 'manufacturer' ? <Chip label="Manufacturer code" tone="neutral" /> : null}
            </View>
            <Text>{x.headline}</Text>
            {x.summary ? (
              <Text variant="label" tone="text2">
                {x.summary}
              </Text>
            ) : null}
            {x.causes.length > 0 ? (
              <Text variant="caption" tone="text3">
                Common causes: {x.causes.join('; ')}.
              </Text>
            ) : null}
            {x.limpModePossible ? (
              <Text variant="caption" tone="warn">
                The ECU may limit power with this code.
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
