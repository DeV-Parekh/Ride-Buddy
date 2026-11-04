import { useQueryClient } from '@tanstack/react-query';
import { File, Paths } from 'expo-file-system';
import { Stack } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { View } from 'react-native';

import { CRASH_REPORTING_TEXT, NOTICE_TEXT, NOTICE_VERSION } from '@/data/consentNotice';
import { sha256Hex } from '@/data/hash';
import { useConsents } from '@/data/hooks';
import { exportAllData, wipeAllData } from '@/data/privacy';
import { clearEngineEmergency } from '@/features/crash/emergency';
import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { HoldButton } from '@/design/components/HoldButton';
import { SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { holdMs, space } from '@/design/tokens';
import { useLiveStore } from '@/engine/liveStore';
import { TextField } from '@/features/bikes/BikePicker';
import { formatRideDateTime } from '@/format/time';
import { sentryDsn, startCrashReporting, stopCrashReporting } from '@/services/sentry';
import { useServices } from '@/services/ServicesProvider';

/** Privacy (PHASE2_PLAN §2.4): consents with withdrawal, export my data, delete all data. */
export default function PrivacySettingsScreen() {
  const services = useServices();
  const { consents, flags, appVersion, db, engine, rides, photos, notifier } = services;
  const current = useConsents().data;
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const recording = current?.ride_recording?.granted === true;
  const crash = current?.crash_reporting?.granted === true;

  const record = async (purpose: 'ride_recording' | 'crash_reporting', granted: boolean) => {
    const notice = { version: NOTICE_VERSION, sha256: await sha256Hex(NOTICE_TEXT) };
    await consents.record(purpose, granted, notice);
    if (purpose === 'crash_reporting') {
      if (granted) startCrashReporting({ consent: true, flagOn: flags.isOn('sentry'), release: appVersion });
      else await stopCrashReporting();
    }
    await qc.invalidateQueries({ queryKey: qk.consents });
  };

  const exportData = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const dump = await exportAllData(db, { appVersion, exportedAt: new Date().toISOString() });
      const file = new File(Paths.cache, `ride-buddy-export-${new Date().toISOString().slice(0, 10)}.json`);
      if (file.exists) file.delete();
      file.write(JSON.stringify(dump, null, 2));
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(file.uri, { mimeType: 'application/json', dialogTitle: 'Export Ride Buddy data' });
      } else {
        setMsg(`Saved to ${file.uri}`);
      }
    } catch (e) {
      setMsg(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const deleteAll = async () => {
    setBusy(true);
    try {
      const ids = new Set(await rides.listAllIds());
      try {
        for (const r of await engine().listRawRides()) ids.add(r.rideId);
      } catch {
        // engine unavailable: nothing raw to delete
      }
      for (const id of ids) await engine().deleteRawRide(id).catch(() => undefined);
      await clearEngineEmergency(engine()); // the engine's copy of the emergency contacts (crash SOS)
      await wipeAllData(db);
      try {
        photos.purgeOrphans(new Set());
      } catch {
        // no journal photos folder
      }
      await notifier.sync([]).catch(() => undefined);
      await stopCrashReporting();
      useLiveStore.getState().reset();
      // With the settings gone, the onboarding guard applies again.
      qc.clear();
      await qc.invalidateQueries();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen header testID="privacy">
      <Stack.Screen options={{ title: 'Privacy & data' }} />
      <Card title="Consents">
        {current ? (
          <SwitchRow
          title="Record and store my rides"
          subtitle={recording ? 'Required to record. Withdrawing stops new rides; existing rides stay until you delete them.' : 'Withdrawn — rides cannot be recorded.'}
          value={recording}
          onChange={(v) => void record('ride_recording', v)}
          testID="consent-recording-toggle"
          />
        ) : null}
        {current && sentryDsn() !== null ? <SwitchRow title="Anonymous crash reports" subtitle={CRASH_REPORTING_TEXT} value={crash} onChange={(v) => void record('crash_reporting', v)} /> : null}
        {current?.ride_recording ? (
          <Text variant="caption" tone="text3">
            Notice {current.ride_recording.noticeVersion} · last change {formatRideDateTime(current.ride_recording.createdAt, null)}
          </Text>
        ) : null}
        <Text variant="caption" tone="text3">
          Live location sharing and raw-data upload come with group rides (Phase 3) and will ask separately.
        </Text>
      </Card>
      <Card title="Export my data">
        <Text tone="text2">A JSON file with all your rides, analysis, bikes, consents and settings. Raw sensor files are exported per ride (Debug recordings). Corner replay traces are left out (re-analysing a ride recreates them).</Text>
        <Button label="Export and share" icon="export-variant" busy={busy} onPress={() => void exportData()} testID="export-data" />
      </Card>
      <Card title="Delete all data">
        <Text tone="text2">Deletes every ride, raw recording, bike, consent and setting from this phone. The app starts fresh. This cannot be undone.</Text>
        <TextField label='Type "DELETE" to confirm' value={confirmText} onChangeText={setConfirmText} testID="delete-all-text" maxLength={10} />
        <View style={{ gap: space.xs }}>
          <HoldButton
            label="Hold to delete everything"
            kind="danger"
            icon="delete-forever"
            durationMs={holdMs.destructive}
            disabled={confirmText.trim().toUpperCase() !== 'DELETE' || busy}
            onComplete={() => void deleteAll()}
            testID="delete-all"
          />
        </View>
      </Card>
      {msg ? <Text tone="text2">{msg}</Text> : null}
    </Screen>
  );
}
