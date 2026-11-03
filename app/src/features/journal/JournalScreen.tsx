import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Image, TextInput, View } from 'react-native';

import { photoOffsetS, RIDE_TAGS } from '@/analysis/journal';
import { useBikeGarage, useFlag, useJournal, useRide } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { MAX_NOTES, MAX_PHOTOS_PER_RIDE } from '@/data/repositories/journalRepository';
import { newId } from '@/data/ids';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { EmptyState, Row } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { fonts, radius, space } from '@/design/tokens';
import { formatOdometerKm, parseNumberInput, resolutionOf } from '@/format/garage';
import { formatClock } from '@/format/time';
import { TextField } from '@/features/bikes/BikePicker';
import { useResyncReminders } from '@/features/garage/ReminderHost';
import { useServices } from '@/services/ServicesProvider';

/**
 * A9 Journal (Summary → Journal, features §5 A9): notes, tags and photos kept on this phone. Tags are rider input
 * that other features use (a "rain" tag brings the chain lube forward); the analysis itself does not change with them
 * yet. The trip-meter fields feed the odometer calibration (A1).
 */
export default function JournalScreen() {
  const { rideId } = useLocalSearchParams<{ rideId: string }>();
  const on = useFlag('journal_share');
  const ride = useRide(rideId).data;
  const j = useJournal(rideId).data;
  const { journal, photos } = useServices();
  const qc = useQueryClient();
  const router = useRouter();
  const { colors } = useTheme();
  const resync = useResyncReminders();
  const [notes, setNotes] = useState<string | null>(null);
  const [tags, setTags] = useState<string[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!on) {
    return (
      <Screen header>
        <EmptyState icon="notebook-outline" title="Journal is off" body="This feature is turned off in this build." />
      </Screen>
    );
  }
  if (!ride || !j) return <Screen header>{null}</Screen>;
  const curTags = tags ?? j.entry.tags;
  const curNotes = notes ?? j.entry.notes;
  const dirty = curNotes !== j.entry.notes || curTags.join(',') !== j.entry.tags.join(',');

  const save = async () => {
    setBusy(true);
    try {
      await journal.save(rideId, curNotes, curTags);
      await qc.invalidateQueries({ queryKey: qk.journal(rideId) });
      await qc.invalidateQueries({ queryKey: qk.garage });
      resync();
      setMsg('Saved.');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const addPhoto = async (source: 'library' | 'camera') => {
    setMsg(null);
    try {
      const picked = await photos.pick(source);
      if (!picked) return;
      const id = newId();
      const fileName = await photos.keep(rideId, id, picked);
      const s = ride.summary;
      const offset = photoOffsetS(picked.exif, { startedAt: s.startedAt, endedAt: s.endedAt, timezone: s.timezone });
      try {
        await journal.addPhoto({ id, rideId, fileName, width: picked.width, height: picked.height, takenAt: null, offsetS: offset });
      } catch (e) {
        photos.remove(rideId, fileName);
        throw e;
      }
      await qc.invalidateQueries({ queryKey: qk.journal(rideId) });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Screen header testID="journal-screen">
      <Stack.Screen options={{ title: 'Journal' }} />
      <Card title="Notes">
        <TextInput
          value={curNotes}
          onChangeText={setNotes}
          multiline
          maxLength={MAX_NOTES}
          placeholder="Where you went, who you rode with, how it felt…"
          placeholderTextColor={colors.text3}
          accessibilityLabel="Ride notes"
          testID="journal-notes"
          style={{ minHeight: 120, textAlignVertical: 'top', borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.text, padding: space.sm, fontSize: 16, fontFamily: fonts.body }}
        />
        <Text variant="tag" tone="text3">
          Tags
        </Text>
        <Row wrap>
          {RIDE_TAGS.map((t) => {
            const sel = curTags.includes(t.key);
            return (
              <Chip
                key={t.key}
                label={t.label}
                tone={sel ? 'accent' : 'neutral'}
                {...(sel ? { icon: 'check' as const } : {})}
                onPress={() => setTags(sel ? curTags.filter((x) => x !== t.key) : [...curTags, t.key])}
                testID={`journal-tag-${t.key}`}
              />
            );
          })}
        </Row>
        <Text variant="caption" tone="text3">
          “Rode in rain” moves the chain-lube reminder forward. Other tags are for your journal; the analysis does not use them yet.
        </Text>
        {msg ? <Text tone="text2">{msg}</Text> : null}
        <Button label="Save journal" busy={busy} disabled={!dirty} onPress={() => void save()} testID="journal-save" />
      </Card>

      <Card title="Photos">
        {j.photos.length === 0 ? <Text tone="text2">No photos. They stay on this phone and are not added to the share card.</Text> : null}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.xs }}>
          {j.photos.map((p) => (
            <View key={p.id} style={{ width: '48%', gap: 2 }}>
              <Image source={{ uri: photos.uriOf(rideId, p.fileName) }} style={{ width: '100%', aspectRatio: p.width && p.height ? p.width / p.height : 4 / 3, borderRadius: radius.sm }} accessibilityLabel="Ride photo" />
              <Text variant="caption" tone="text3">
                {p.offsetS != null ? `${formatClock(p.offsetS)} into the ride` : 'Time not in the photo'}
              </Text>
              <Button
                label="Remove"
                kind="ghost"
                onPress={() =>
                  void journal.removePhoto(p.id).then(async (r) => {
                    if (r) photos.remove(rideId, r.fileName);
                    await qc.invalidateQueries({ queryKey: qk.journal(rideId) });
                  })
                }
              />
            </View>
          ))}
        </View>
        {j.photos.length < MAX_PHOTOS_PER_RIDE ? (
          <Row>
            <View style={{ flex: 1 }}>
              <Button label="Add photo" kind="secondary" icon="image-plus" onPress={() => void addPhoto('library')} testID="journal-photo-library" />
            </View>
            <View style={{ flex: 1 }}>
              <Button label="Take photo" kind="secondary" icon="camera" onPress={() => void addPhoto('camera')} testID="journal-photo-camera" />
            </View>
          </Row>
        ) : null}
      </Card>

      {ride.bikeId ? <TripMeter rideId={rideId} bikeId={ride.bikeId} startedAt={ride.summary.startedAt} endedAt={ride.summary.endedAt} /> : null}

      <Button label="Make a share card" icon="share-variant" kind="secondary" onPress={() => router.push({ pathname: '/ride/[rideId]/share', params: { rideId } })} testID="journal-share" />
    </Screen>
  );
}

/** Trip meter (or odometer) at the start and end of this ride, for the odometer calibration (A1, features §3.3). */
function TripMeter({ rideId, bikeId, startedAt, endedAt }: { rideId: string; bikeId: string; startedAt: string; endedAt: string }) {
  const on = useFlag('fuel_log');
  const g = useBikeGarage(on ? bikeId : null).data;
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const existing = g?.readings.filter((r) => r.rideId === rideId) ?? [];
  const start = existing.find((r) => r.rideRole === 'RIDE_START');
  const end = existing.find((r) => r.rideRole === 'RIDE_END');
  const [meter, setMeter] = useState<'TRIP' | 'ODOMETER' | null>(null);
  const [a, setA] = useState<string | null>(null);
  const [b, setB] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  if (!on || !g) return null;
  const curMeter = meter ?? start?.meter ?? end?.meter ?? 'TRIP';
  const av = a ?? (start ? String(start.valueKm) : '');
  const bv = b ?? (end ? String(end.valueKm) : '');
  const save = async () => {
    const x = parseNumberInput(av);
    const y = parseNumberInput(bv);
    if ((x != null && Number.isNaN(x)) || (y != null && Number.isNaN(y))) {
      setMsg('Readings must be numbers in km.');
      return;
    }
    if (x != null && y != null && y <= x) {
      setMsg('The end reading must be higher than the start.');
      return;
    }
    try {
      await garage.setRideReading({ rideId, bikeId, role: 'RIDE_START', readAt: startedAt, meter: curMeter, valueKm: x, resolutionKm: resolutionOf(av) });
      await garage.setRideReading({ rideId, bikeId, role: 'RIDE_END', readAt: endedAt, meter: curMeter, valueKm: y, resolutionKm: resolutionOf(bv) });
      await qc.invalidateQueries({ queryKey: qk.garage });
      resync();
      setMsg('Saved. Rides of 5 km or more with both readings calibrate the odometer.');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Card title="Trip meter (optional)" testID="journal-tripmeter">
      <Text variant="label" tone="text2">
        Read the bike’s trip meter (or odometer) when you started and finished. Ride Buddy compares it with GPS to check your odometer.
      </Text>
      <Row>
        <Chip label="Trip meter" tone={curMeter === 'TRIP' ? 'accent' : 'neutral'} onPress={() => setMeter('TRIP')} />
        <Chip label="Odometer" tone={curMeter === 'ODOMETER' ? 'accent' : 'neutral'} onPress={() => setMeter('ODOMETER')} />
      </Row>
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <View style={{ flex: 1 }}>
          <TextField label="At start (km)" value={av} onChangeText={setA} keyboardType="decimal-pad" maxLength={9} testID="trip-start" />
        </View>
        <View style={{ flex: 1 }}>
          <TextField label="At end (km)" value={bv} onChangeText={setB} keyboardType="decimal-pad" maxLength={9} testID="trip-end" />
        </View>
      </View>
      {curMeter === 'ODOMETER' && g.odometer ? (
        <Text variant="caption" tone="text3">
          Current estimate: at least {formatOdometerKm(g.odometer.atLeastKm)}.
        </Text>
      ) : null}
      {msg ? <Text tone="text2">{msg}</Text> : null}
      <Button label="Save readings" kind="secondary" onPress={() => void save()} testID="trip-save" />
    </Card>
  );
}
