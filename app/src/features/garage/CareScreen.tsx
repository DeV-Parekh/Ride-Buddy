import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { GENERIC_MAINTENANCE } from '@/analysis/maintenance';
import { useBike, useBikeGarage, useFlag } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import type { MaintenanceItem } from '@/data/repositories/garageRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Divider, EmptyState, ListRow, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { formatLocalDay, formatOdometerKm, localDateString, localDateTimeToIso, parseNumberInput, resolutionOf } from '@/format/garage';
import { TextField } from '@/features/bikes/BikePicker';
import { useServices } from '@/services/ServicesProvider';

import { DocumentsCard } from './DocumentsScreen';
import { DUE_TONE, DUE_WORD, dueLine } from './dueText';
import { NotificationPermissionRow } from './NotificationPermissionRow';
import { useResyncReminders } from './ReminderHost';

/**
 * A2 Care (Garage → bike → Care, features §5 A2): odometer as a lower bound, the due list sorted by how due, record
 * "done", editable intervals (generic defaults labelled as such) and this bike's documents.
 */
export default function CareScreen() {
  const { bikeId } = useLocalSearchParams<{ bikeId: string }>();
  const on = useFlag('garage_reminders');
  const bike = useBike(bikeId).data;
  const g = useBikeGarage(on ? bikeId : null).data;
  const [open, setOpen] = useState<string | null>(null);
  if (!on) {
    return (
      <Screen header>
        <EmptyState icon="wrench-outline" title="Reminders are off" body="This feature is turned off in this build." />
      </Screen>
    );
  }
  return (
    <Screen header testID="care-screen">
      <Stack.Screen options={{ title: 'Care & documents' }} />
      <Text variant="label" tone="text2">
        {bike ? bikeLabel(bike) : ''}
      </Text>
      {g ? (
        <>
          <OdometerCard bikeId={bikeId} g={g} />
          <Card title="Maintenance" testID="care-items">
            {g.items.map((r, i) => (
              <View key={r.item.id}>
                {i > 0 ? <Divider /> : null}
                <ListRow
                  title={r.item.label}
                  subtitle={`${dueLine(r.status, r.last)}${r.last ? ` · last ${formatLocalDay(r.last.doneAt)}${r.last.odometerKm != null ? ` at ${formatOdometerKm(r.last.odometerKm)}` : ''}` : ''}`}
                  right={<Chip label={r.item.enabled ? DUE_WORD[r.status.state] : 'Off'} tone={r.item.enabled ? DUE_TONE[r.status.state] : 'neutral'} />}
                  onPress={() => setOpen(open === r.item.id ? null : r.item.id)}
                  testID={`care-item-${r.item.kind}`}
                />
                {open === r.item.id ? <ItemPanel item={r.item} bikeId={bikeId} onDone={() => setOpen(null)} /> : null}
              </View>
            ))}
            <Text variant="caption" tone="text3">
              Distances count only rides recorded on this bike, so “in at most N km” can come sooner if you rode without
              recording. Default intervals are generic — check your owner’s manual and edit them.
            </Text>
          </Card>
          <CustomItem bikeId={bikeId} />
          <DocumentsCard bikeId={bikeId} />
          <NotificationPermissionRow />
        </>
      ) : null}
    </Screen>
  );
}

function OdometerCard({ bikeId, g }: { bikeId: string; g: NonNullable<ReturnType<typeof useBikeGarage>['data']> }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const o = g.odometer;
  const save = async () => {
    const v = parseNumberInput(value);
    if (v == null || Number.isNaN(v)) {
      setError('Enter the odometer reading in km.');
      return;
    }
    if (o && v < o.anchorKm) { setError(`That is lower than your last reading (${formatOdometerKm(o.anchorKm)}).`); return; }
    setError(null);
    try {
      await garage.addReading({ bikeId, readAt: new Date().toISOString(), meter: 'ODOMETER', valueKm: v, resolutionKm: resolutionOf(value), rideId: null, rideRole: null });
      setValue('');
      await qc.invalidateQueries({ queryKey: qk.garage });
      resync();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Card title="Odometer" testID="care-odometer">
      {o ? (
        <>
          <Text variant="title" numeric testID="care-odo-value">
            at least {formatOdometerKm(o.atLeastKm)}
          </Text>
          <Text variant="caption" tone="text3">
            Your reading {formatOdometerKm(o.anchorKm)} on {formatLocalDay(o.anchorAt)} + {o.ridesSince} recorded ride{o.ridesSince === 1 ? '' : 's'} since
            {o.ridesWithoutDistance > 0 ? ` (${o.ridesWithoutDistance} without GPS distance not counted)` : ''}. Riding you did not record is missing, so the real value can
            only be higher.
          </Text>
        </>
      ) : (
        <Text tone="text2">Enter the odometer once; after that, recorded rides keep it up to date (as a lower bound).</Text>
      )}
      <TextField label="Odometer now (km)" value={value} onChangeText={setValue} keyboardType="decimal-pad" testID="care-odo-input" maxLength={9} />
      {error ? <Text tone="danger">{error}</Text> : null}
      <Button label="Save reading" kind="secondary" onPress={() => void save()} testID="care-odo-save" />
    </Card>
  );
}

function ItemPanel({ item, bikeId, onDone }: { item: MaintenanceItem; bikeId: string; onDone: () => void }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const [date, setDate] = useState(localDateString(new Date()));
  const [odo, setOdo] = useState('');
  const [km, setKm] = useState(item.intervalKm != null ? String(item.intervalKm) : '');
  const [days, setDays] = useState(item.intervalDays != null ? String(item.intervalDays) : '');
  const [enabled, setEnabled] = useState(item.enabled);
  const [error, setError] = useState<string | null>(null);
  const basis = GENERIC_MAINTENANCE.find((d) => d.kind === item.kind)?.basis;

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: qk.garage });
    resync();
  };
  const done = async () => {
    const at = localDateTimeToIso(date, '12:00');
    const o = parseNumberInput(odo);
    if (!at) {
      setError('Date must be YYYY-MM-DD.');
      return;
    }
    if (o != null && Number.isNaN(o)) {
      setError('The odometer reading is not a number.');
      return;
    }
    try {
      // Today: use the current time, so rides earlier today are not counted as "since".
      const isToday = date === localDateString(new Date());
      await garage.recordDone({ itemId: item.id, bikeId, doneAt: isToday ? new Date().toISOString() : at, odometerKm: o });
      await refresh();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const saveInterval = async () => {
    const k = parseNumberInput(km);
    const d = parseNumberInput(days);
    if ((k != null && Number.isNaN(k)) || (d != null && (Number.isNaN(d) || !Number.isInteger(d)))) {
      setError('Intervals must be whole numbers.');
      return;
    }
    try {
      await garage.updateItem(item.id, { intervalKm: k, intervalDays: d, enabled });
      await refresh();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <View style={{ gap: space.xs, paddingBottom: space.sm }} testID={`care-panel-${item.kind}`}>
      <Text variant="tag" tone="text3">
        Record done
      </Text>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <TextField label="Date" value={date} onChangeText={setDate} maxLength={10} testID="care-done-date" />
        </View>
        <View style={{ flex: 1 }}>
          <TextField label="Odometer (km, optional)" value={odo} onChangeText={setOdo} keyboardType="decimal-pad" maxLength={9} testID="care-done-odo" />
        </View>
      </View>
      <Button label="Mark done" icon="check" onPress={() => void done()} testID="care-done" />
      <Divider />
      <Text variant="tag" tone="text3">
        Interval
      </Text>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <TextField label="Every (km)" value={km} onChangeText={setKm} keyboardType="number-pad" maxLength={6} testID="care-int-km" />
        </View>
        <View style={{ flex: 1 }}>
          <TextField label="Every (days)" value={days} onChangeText={setDays} keyboardType="number-pad" maxLength={4} testID="care-int-days" />
        </View>
      </View>
      <SwitchRow title="Remind me" value={enabled} onChange={setEnabled} />
      <Text variant="caption" tone="text3">
        {item.intervalSource === 'RIDER' ? 'Interval set by you.' : `Generic default — check your owner’s manual. ${basis ?? ''}`}
      </Text>
      {error ? <Text tone="danger">{error}</Text> : null}
      <Button label="Save interval" kind="secondary" onPress={() => void saveInterval()} testID="care-int-save" />
      {item.kind === 'CUSTOM' ? (
        <Button
          label="Delete item"
          kind="ghost"
          onPress={() =>
            void garage.deleteItem(item.id).then(async () => {
              await refresh();
              onDone();
            })
          }
        />
      ) : null}
    </View>
  );
}

function CustomItem({ bikeId }: { bikeId: string }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [km, setKm] = useState('');
  const [days, setDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (!open) return <Button label="Add your own item" kind="ghost" icon="plus" onPress={() => setOpen(true)} />;
  return (
    <Card title="Your own item">
      <TextField label="Name" value={label} onChangeText={setLabel} maxLength={40} />
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <TextField label="Every (km)" value={km} onChangeText={setKm} keyboardType="number-pad" maxLength={6} />
        </View>
        <View style={{ flex: 1 }}>
          <TextField label="Every (days)" value={days} onChangeText={setDays} keyboardType="number-pad" maxLength={4} />
        </View>
      </View>
      {error ? <Text tone="danger">{error}</Text> : null}
      <Button
        label="Add"
        onPress={() => {
          const k = parseNumberInput(km);
          const d = parseNumberInput(days);
          garage
            .addCustomItem(bikeId, label, k != null && Number.isNaN(k) ? -1 : k, d != null && Number.isNaN(d) ? -1 : d)
            .then(async () => {
              await qc.invalidateQueries({ queryKey: qk.garage });
              setOpen(false);
              setLabel('');
            })
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
        }}
      />
    </Card>
  );
}
