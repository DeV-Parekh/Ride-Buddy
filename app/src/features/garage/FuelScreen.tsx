import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { CALIBRATION_MIN_TOTAL_KM, DISTANCE_SOURCE_LABEL, type MileageSpan } from '@/analysis/fuel';
import { useBike, useBikeGarage, useFlag, useSettings } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { ConfidenceValue } from '@/design/components/ConfidenceValue';
import { Divider, EmptyState, Grid, ListRow, Segmented } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { displayMeasured } from '@/format/confidence';
import {
  formatCostPerKm,
  formatKmPerL,
  formatLocalDay,
  formatOdometerKm,
  formatRupees,
  formatSignedPercent,
  localDateString,
  localDateTimeToIso,
  localTimeString,
  parseNumberInput,
  resolutionOf,
} from '@/format/garage';
import { formatDistance, formatNumber, type Units } from '@/format/units';
import { TextField } from '@/features/bikes/BikePicker';
import { useServices } from '@/services/ServicesProvider';

import { useResyncReminders } from './ReminderHost';

/**
 * A1 Fuel (Garage → bike → Fuel, features §5 A1): tank-to-tank mileage with ±, cost per km, this month's spend and
 * the odometer calibration. Every number shows its confidence; nothing appears before there is enough data.
 */
export default function FuelScreen() {
  const { bikeId } = useLocalSearchParams<{ bikeId: string }>();
  const on = useFlag('fuel_log');
  const bike = useBike(bikeId).data;
  const g = useBikeGarage(on ? bikeId : null);
  const units = useSettings().data?.units ?? 'metric';
  const [adding, setAdding] = useState(false);
  if (!on) {
    return (
      <Screen header>
        <EmptyState icon="gas-station-off" title="Fuel log is off" body="This feature is turned off in this build." />
      </Screen>
    );
  }
  const d = g.data;
  const kmplFmt = (v: number) => formatKmPerL(v, units);
  const costFmt = (v: number) => formatCostPerKm(v, units);
  return (
    <Screen header testID="fuel-screen">
      <Stack.Screen options={{ title: 'Fuel & mileage' }} />
      <Text variant="label" tone="text2">
        {bike ? bikeLabel(bike) : ''}
      </Text>
      {d ? (
        <>
          <Card title="Real-world mileage" testID="fuel-mileage">
            <Grid>
              {[
                <ConfidenceValue
                  key="recent"
                  label={`Recent (${d.report.recent.spanCount} tank${d.report.recent.spanCount === 1 ? '' : 's'})`}
                  display={displayMeasured('Recent mileage', d.report.recent, kmplFmt, { nullReason: 'needs two full tanks', formatSd: kmplFmt })}
                  showSd
                  testID="fuel-recent"
                />,
                <ConfidenceValue
                  key="life"
                  label={`All logged (${d.report.lifetime.spanCount})`}
                  display={displayMeasured('Lifetime mileage', d.report.lifetime, kmplFmt, { nullReason: 'needs two full tanks', formatSd: kmplFmt })}
                  showSd
                />,
                <ConfidenceValue
                  key="cost"
                  label="Fuel cost"
                  display={displayMeasured('Fuel cost', d.report.recent.costPerKm, costFmt, { nullReason: 'add prices to fills', formatSd: costFmt })}
                  showSd
                />,
                <View key="month" accessible accessibilityLabel={`Spent this month ${formatRupees(d.thisMonth.total)}`}>
                  <Text variant="label" tone="text2">
                    This month
                  </Text>
                  <Text variant="title" numeric>
                    {d.thisMonth.fills > 0 ? formatRupees(d.thisMonth.total) : '—'}
                  </Text>
                  <Text variant="caption" tone="text3">
                    {d.thisMonth.fills} fill{d.thisMonth.fills === 1 ? '' : 's'}
                    {d.thisMonth.fillsWithoutPrice > 0 ? ` · ${d.thisMonth.fillsWithoutPrice} without price` : ''}
                  </Text>
                </View>,
              ]}
            </Grid>
            {d.report.open ? (
              <Text variant="label" tone="text2">
                {d.report.open.litresSince > 0
                  ? `${formatNumber(d.report.open.litresSince, 1)} L added since the last full tank (${d.report.open.partialFills} partial). Fill to full to close this tank.`
                  : `Last full tank ${formatLocalDay(d.report.open.sinceAt)}. Fill to full next time to measure this tank.`}
              </Text>
            ) : (
              <Text variant="label" tone="text2">
                Fill the tank to full (pump cut-off), log it, ride, and fill to full again. Mileage needs two full fills.
              </Text>
            )}
            <Text variant="caption" tone="text3">
              ± comes from how exactly a pump fills to “full” (about ±0.25 L each time) and from the distance. It shrinks
              as you log more tanks. One tank is at most medium confidence; high needs 3+ tanks with GPS or a calibrated
              odometer.
            </Text>
          </Card>

          <Button label={adding ? 'Close' : 'Log a fill-up'} icon="gas-station" kind={adding ? 'secondary' : 'primary'} onPress={() => setAdding(!adding)} testID="fuel-add-toggle" />
          {adding ? <FillForm bikeId={bikeId} onDone={() => setAdding(false)} /> : null}

          <Calibration g={d} />

          <Card title="Tanks">
            {d.report.spans.length === 0 ? (
              <Text tone="text2">No full-to-full tank yet.</Text>
            ) : (
              [...d.report.spans].reverse().map((s) => <SpanRow key={s.endFillId} s={s} units={units} />)
            )}
            {d.report.unusedLeadingFills > 0 ? (
              <Text variant="caption" tone="text3">
                {d.report.unusedLeadingFills} fill{d.report.unusedLeadingFills === 1 ? '' : 's'} before the first full tank cannot be used (the starting level is unknown).
              </Text>
            ) : null}
          </Card>

          <FillList g={d} />
        </>
      ) : null}
    </Screen>
  );
}

function SpanRow({ s, units }: { s: MileageSpan; units: Units }) {
  const k = displayMeasured('Mileage', s.kmPerL, (v) => formatKmPerL(v, units), { nullReason: s.reason ?? 'not enough data', formatSd: (v) => formatKmPerL(v, units) });
  const dist = s.distance ? formatDistance(s.distance.m, units) : null;
  return (
    <View style={{ gap: 2, paddingVertical: space.xxs }} accessible accessibilityLabel={k.a11y}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text weight="600">
          {formatLocalDay(s.startAt)} → {formatLocalDay(s.endAt)}
        </Text>
        <Text tone={k.muted ? 'text3' : 'text'} numeric weight="700">
          {k.text} {k.text === '—' ? '' : k.unit}
        </Text>
      </View>
      <Text variant="caption" tone="text3">
        {formatNumber(s.litres, 2)} L{dist ? ` · ${dist.value} ${dist.unit} from ${DISTANCE_SOURCE_LABEL[s.distance?.source ?? 'GNSS']}` : ''}
        {k.sdText ? ` · ${k.sdText}` : ''}
        {k.confidence ? ` · ${k.chip ?? k.confidence}` : ` · ${k.chip ?? ''}`}
      </Text>
    </View>
  );
}

function Calibration({ g }: { g: NonNullable<ReturnType<typeof useBikeGarage>['data']> }) {
  const c = g.calibration;
  return (
    <Card title="Odometer check" testID="fuel-calibration">
      {c.ok ? (
        <>
          <ConfidenceValue
            label={c.calibration.odometerError.value != null && c.calibration.odometerError.value >= 0 ? 'Your odometer reads high by' : 'Your odometer reads low by'}
            display={displayMeasured('Odometer error', c.calibration.odometerError, (v) => ({ value: formatSignedPercent(Math.abs(v)).replace('+', ''), unit: '' }), {
              formatSd: (v) => ({ value: formatSignedPercent(v).replace('+', ''), unit: '' }),
            })}
            showSd
            testID="fuel-odo-error"
          />
          <Text variant="caption" tone="text3">
            From {c.calibration.spanCount} rides, {formatNumber(c.calibration.totalGnssKm, 0)} km of GPS distance compared with your trip meter. Mileage from
            odometer readings is corrected by it. The speedometer usually over-reads by more than the odometer, so this is not your speedometer error.
          </Text>
        </>
      ) : (
        <>
          <Text tone="text2">Not enough data yet: {c.reason}.</Text>
          <Text variant="caption" tone="text3">
            So far {c.spanCount} ride{c.spanCount === 1 ? '' : 's'}, {formatNumber(c.totalGnssKm, 0)} of {CALIBRATION_MIN_TOTAL_KM} km. Add the trip meter at the start and end of a ride
            on its Journal page (Ride → Journal).
          </Text>
        </>
      )}
      {g.odometer ? (
        <Text variant="label" tone="text2">
          Odometer now: at least {formatOdometerKm(g.odometer.atLeastKm)} (last reading {formatOdometerKm(g.odometer.anchorKm)} on {formatLocalDay(g.odometer.anchorAt)}).
        </Text>
      ) : null}
    </Card>
  );
}

function FillList({ g }: { g: NonNullable<ReturnType<typeof useBikeGarage>['data']> }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  if (g.fuel.length === 0) return null;
  return (
    <Card title="Fill-ups">
      {[...g.fuel].reverse().map((f, i) => (
        <View key={f.id}>
          {i > 0 ? <Divider /> : null}
          <ListRow
            title={`${formatNumber(f.litres, 2)} L ${f.isFull ? '· full' : '· partial'}${f.priceTotal != null ? ` · ${formatRupees(f.priceTotal)}` : ''}`}
            subtitle={`${formatLocalDay(f.filledAt)}${f.odometerKm != null ? ` · odometer ${formatOdometerKm(f.odometerKm)}` : ''}`}
            right={
              <Button
                label="Delete"
                kind="ghost"
                onPress={() =>
                  void garage.deleteFuel(f.id).then(async () => {
                    await qc.invalidateQueries({ queryKey: qk.garage });
                    resync();
                  })
                }
                testID={`fuel-delete-${f.id}`}
              />
            }
          />
        </View>
      ))}
    </Card>
  );
}

function FillForm({ bikeId, onDone }: { bikeId: string; onDone: () => void }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const now = new Date();
  const [date, setDate] = useState(localDateString(now));
  const [time, setTime] = useState(localTimeString(now));
  const [litres, setLitres] = useState('');
  const [price, setPrice] = useState('');
  const [odo, setOdo] = useState('');
  const [full, setFull] = useState<'full' | 'partial'>('full');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const l = parseNumberInput(litres);
    const p = parseNumberInput(price);
    const o = parseNumberInput(odo);
    const at = localDateTimeToIso(date, time);
    if (l == null || Number.isNaN(l) || l <= 0) {
      setError('Enter the litres added.');
      return;
    }
    if (p != null && Number.isNaN(p)) {
      setError('The price is not a number.');
      return;
    }
    if (o != null && Number.isNaN(o)) {
      setError('The odometer reading is not a number.');
      return;
    }
    if (!at) {
      setError('Date must be YYYY-MM-DD and time HH:MM.');
      return;
    }
    if (new Date(at).getTime() > Date.now() + 5 * 60_000) {
      setError('The fill time cannot be in the future.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await garage.saveFuel({ bikeId, filledAt: at, litres: l, priceTotal: p, isFull: full === 'full', odometerKm: o, odometerResolutionKm: o == null ? null : resolutionOf(odo) });
      await qc.invalidateQueries({ queryKey: qk.garage });
      resync();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="New fill-up" testID="fuel-form">
      <Segmented
        options={[
          { value: 'full', label: 'Filled to full' },
          { value: 'partial', label: 'Partial' },
        ]}
        value={full}
        onChange={setFull}
        testID="fuel-full"
      />
      <TextField label="Litres added" value={litres} onChangeText={setLitres} keyboardType="decimal-pad" placeholder="e.g. 9.42" testID="fuel-litres" maxLength={6} />
      <TextField label="Total paid (₹, optional)" value={price} onChangeText={setPrice} keyboardType="decimal-pad" placeholder="e.g. 975" testID="fuel-price" maxLength={9} />
      <TextField label="Odometer (km, optional but recommended)" value={odo} onChangeText={setOdo} keyboardType="decimal-pad" placeholder="e.g. 4120" testID="fuel-odo" maxLength={9} />
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <TextField label="Date" value={date} onChangeText={setDate} testID="fuel-date" maxLength={10} />
        </View>
        <View style={{ flex: 1 }}>
          <TextField label="Time" value={time} onChangeText={setTime} testID="fuel-time" maxLength={5} />
        </View>
      </View>
      {error ? <Text tone="danger">{error}</Text> : null}
      <Button label="Save fill-up" busy={busy} onPress={() => void save()} testID="fuel-save" />
    </Card>
  );
}
