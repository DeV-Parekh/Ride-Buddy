import { useQueryClient } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { AppState, View } from 'react-native';

import type { CrashAlarmState, CrashAlarmStatus } from '@ride-engine';

import { FLAG_INFO } from '@/data/flags';
import { useConsents } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Banner, ListRow, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import type { PermissionKind } from '@/engine/types';
import { TextField } from '@/features/bikes/BikePicker';
import { useServices } from '@/services/ServicesProvider';

import {
  contactError,
  loadEmergency,
  MAX_CONTACTS,
  normalizePhone,
  recordSosConsent,
  safetyEngine,
  saveEmergency,
  SOS_NOTICE_TEXT,
  SOS_NOTICE_VERSION,
  syncEmergencyToEngine,
  whatHappens,
  type EmergencyData,
} from './emergency';

const ERROR_TEXT = {
  name: 'Enter a name (up to 40 characters).',
  phone: 'Enter a phone number: digits, optionally starting with + (7–15 digits).',
  duplicate: 'That number is already in the list.',
  too_many: `At most ${MAX_CONTACTS} contacts.`,
} as const;

/**
 * Settings → Emergency & crash alarm (flag `crash_detection`, experimental; ARCHITECTURE §2.3/§6 (d)). Contacts on this
 * phone only, explicit consent, an honest checklist of what happens on this phone, and "Test the alarm" (the full
 * 30 s flow without sending). No group SOS yet (Phase 3).
 */
export default function EmergencyScreen() {
  const { meta, consents, flags, engine } = useServices();
  const qc = useQueryClient();
  const consentRow = useConsents().data?.crash_detection ?? null;
  const consent = consentRow?.granted === true && consentRow.noticeVersion === SOS_NOTICE_VERSION;
  const flagOn = flags.isOn('crash_detection');
  const safety = safetyEngine(engine());

  const [data, setData] = useState<EmergencyData>({ contacts: [], riderName: null });
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [riderName, setRiderName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [status, setStatus] = useState<CrashAlarmStatus | null>(null);
  const [alarm, setAlarm] = useState<CrashAlarmState | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (!safety) return;
    try {
      const s = await safety.getCrashAlarmStatus();
      setStatus(s);
      if (s.alarm) setAlarm(s.alarm);
    } catch {
      setStatus(null);
    }
  }, [safety]);

  useEffect(() => {
    void loadEmergency(meta).then((d) => {
      setData(d);
      setRiderName(d.riderName ?? '');
    });
  }, [meta]);

  useEffect(() => {
    const first = setTimeout(() => void refreshStatus(), 0);
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void refreshStatus(); // back from a system settings page
    });
    const alarmSub = safety?.addListener('onCrashAlarm', setAlarm);
    return () => {
      clearTimeout(first);
      sub.remove();
      alarmSub?.remove();
    };
  }, [refreshStatus, safety]);

  const persist = async (next: EmergencyData) => {
    setBusy(true);
    try {
      await saveEmergency(meta, next);
      setData(next);
      const synced = await syncEmergencyToEngine(engine(), meta, consents);
      setMsg(synced ? null : 'Saved on this phone. This build’s engine has no SOS support, so nothing would be sent.');
      await refreshStatus();
    } catch (e) {
      setMsg(`Could not save: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const addContact = () => {
    const c = { name: name.trim(), phone };
    const err = contactError(c, data.contacts);
    if (err) {
      setError(ERROR_TEXT[err]);
      return;
    }
    setError(null);
    setName('');
    setPhone('');
    void persist({ ...data, contacts: [...data.contacts, { name: c.name, phone: normalizePhone(c.phone) ?? c.phone }] });
  };

  const setConsent = async (granted: boolean) => {
    setBusy(true);
    try {
      await recordSosConsent(consents, granted);
      await qc.invalidateQueries({ queryKey: qk.consents });
      await syncEmergencyToEngine(engine(), meta, consents);
      await refreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const askSms = async () => {
    try {
      const r = await engine().requestPermission('sms' as PermissionKind);
      if (r === 'blocked' || r === 'denied') {
        setMsg(
          'SMS permission not given. If Android showed no prompt or says “Restricted setting”, open App info → ⋮ → “Allow restricted settings”, then allow SMS under Permissions (Android 13+ restricts this for apps installed from a file).',
        );
        if (r === 'blocked') await engine().openAppSettings();
      }
    } catch (e) {
      setMsg(`Could not ask: ${e instanceof Error ? e.message : String(e)}`);
    }
    await refreshStatus();
  };

  const test = async () => {
    if (!safety) return;
    setMsg(null);
    try {
      setAlarm(await safety.testCrashAlarm());
    } catch (e) {
      setMsg(`Test could not start: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const plan = whatHappens(status, data.contacts.length, consent, flagOn);
  const s = status?.setup;

  return (
    <Screen header testID="emergency">
      <Stack.Screen options={{ title: 'Emergency & crash alarm' }} />
      <Banner
        tone="warn"
        title="Experimental"
        body={`${FLAG_INFO.crash_detection.description} Solo rides only: group SOS comes with group rides.`}
        testID="emergency-experimental"
      />
      {!safety ? <Banner tone="danger" title="Not available in this build" body="The installed engine has no crash alarm. Install the latest APK." /> : null}

      <Card title="What happens on this phone" right={<Chip label={plan.ok ? 'Ready' : 'Not ready'} tone={plan.ok ? 'ok' : 'warn'} />} testID="emergency-plan">
        {plan.lines.map((l) => (
          <Text key={l} tone="text2">
            • {l}
          </Text>
        ))}
        {flagOn ? null : (
          <Text variant="caption" tone="text3">
            Turn it on in Settings → Feature flags (applies from the next ride you start).
          </Text>
        )}
      </Card>

      <Card title="Emergency contacts" testID="emergency-contacts">
        <Text variant="caption" tone="text3">
          Stored on this phone only. Up to {MAX_CONTACTS}. They receive an SMS only after an unanswered alarm.
        </Text>
        {data.contacts.length === 0 ? <Text tone="text2">No contacts yet.</Text> : null}
        {data.contacts.map((c, i) => (
          <ListRow
            key={c.phone}
            title={c.name}
            subtitle={c.phone}
            icon="account-alert"
            right={
              <Button
                label="Remove"
                kind="ghost"
                onPress={() => void persist({ ...data, contacts: data.contacts.filter((_, j) => j !== i) })}
                testID={`emergency-remove-${i}`}
              />
            }
          />
        ))}
        {data.contacts.length < MAX_CONTACTS ? (
          <View style={{ gap: space.sm }}>
            <TextField label="Name" value={name} onChangeText={setName} maxLength={40} testID="emergency-name" />
            <TextField label="Phone number" value={phone} onChangeText={setPhone} keyboardType="number-pad" maxLength={20} placeholder="+91 98765 43210" testID="emergency-phone" />
            {error ? (
              <Text tone="danger" testID="emergency-error">
                {error}
              </Text>
            ) : null}
            <Button label="Add contact" icon="account-plus" kind="secondary" busy={busy} onPress={addContact} testID="emergency-add" />
          </View>
        ) : null}
        <TextField label="Your name in the SMS (optional)" value={riderName} onChangeText={setRiderName} maxLength={40} testID="emergency-rider-name" />
        <Button
          label="Save name"
          kind="ghost"
          onPress={() => void persist({ ...data, riderName: riderName.trim() === '' ? null : riderName.trim() })}
          testID="emergency-save-name"
        />
      </Card>

      <Card title="Consent" testID="emergency-consent">
        <Text tone="text2">{SOS_NOTICE_TEXT}</Text>
        <SwitchRow
          title="I agree: watch my rides for a crash and text my emergency contacts"
          subtitle={consent ? 'Given. Switch off to withdraw; nothing is armed or sent then.' : 'Not given.'}
          value={consent}
          disabled={busy}
          onChange={(v) => void setConsent(v)}
          testID="emergency-consent-toggle"
        />
        <Text variant="caption" tone="text3">
          Notice {SOS_NOTICE_VERSION}
        </Text>
      </Card>

      {s ? (
        <Card title="Phone permissions" testID="emergency-permissions">
          <ListRow
            title="Send SMS"
            subtitle={s.smsPermission === 'granted' ? 'Allowed: the SOS is sent automatically.' : 'Not allowed: the SMS app opens with the SOS ready instead.'}
            icon="message-alert"
            right={s.smsPermission === 'granted' ? <Chip label="OK" tone="ok" /> : <Button label="Allow" kind="secondary" onPress={() => void askSms()} testID="emergency-allow-sms" />}
          />
          {s.sdkInt >= 34 ? (
            <ListRow
              title="Full-screen alarm"
              subtitle={s.fullScreenIntent ? 'Allowed: the alarm takes over the lock screen.' : 'Not allowed: a banner instead of a full-screen alarm.'}
              icon="cellphone-lock"
              right={
                s.fullScreenIntent ? (
                  <Chip label="OK" tone="ok" />
                ) : (
                  <Button label="Allow" kind="secondary" onPress={() => void safety?.openCrashAlarmSettings('FULL_SCREEN_INTENT')} testID="emergency-allow-fsi" />
                )
              }
            />
          ) : null}
          <ListRow
            title="Crash alarm notifications"
            subtitle={s.notifications && s.alarmChannelEnabled ? 'On.' : 'Off: no lock-screen alarm or “I’m OK” button outside the app.'}
            icon="bell-ring"
            right={
              s.notifications && s.alarmChannelEnabled ? (
                <Chip label="OK" tone="ok" />
              ) : (
                <Button label="Open" kind="secondary" onPress={() => void safety?.openCrashAlarmSettings('ALARM_CHANNEL')} />
              )
            }
          />
          <ListRow
            title="Alarm volume"
            subtitle={s.alarmVolume === null ? 'Unknown.' : s.alarmVolume === 0 ? 'Silent: raise the phone’s alarm volume.' : `${s.alarmVolume} of ${s.alarmVolumeMax ?? '?'}. The alarm uses the alarm volume, also in silent mode.`}
            icon="volume-high"
          />
        </Card>
      ) : null}

      <Card title="Test the alarm" testID="emergency-test">
        <Text tone="text2">
          Runs the full 30-second alarm with sound, vibration and the alarm screen, then shows the SMS that would be sent. Nothing is sent. Lock the phone during the test to check the lock-screen alarm.
        </Text>
        <Button label="Test the alarm" icon="alarm-light" kind="danger" disabled={!safety || alarm?.phase === 'COUNTDOWN'} onPress={() => void test()} testID="emergency-test-button" />
        {alarm ? <AlarmLine a={alarm} /> : null}
        {alarm?.phase === 'COUNTDOWN' ? <Button label="I'm OK (stop)" kind="secondary" onPress={() => void safety?.crashAlarmOk()} testID="emergency-ok" /> : null}
      </Card>
      {msg ? (
        <Text tone="text2" testID="emergency-msg">
          {msg}
        </Text>
      ) : null}
    </Screen>
  );
}

function AlarmLine({ a }: { a: CrashAlarmState }) {
  const label =
    a.phase === 'COUNTDOWN'
      ? `${a.cause === 'TEST' ? 'Test' : 'Alarm'} running: ${a.remainingS ?? 0} s left`
      : a.phase === 'TEST_DONE'
        ? `Test finished. Nothing was sent. It would have texted ${a.recipients} contact${a.recipients === 1 ? '' : 's'}.`
        : a.phase === 'SENT'
          ? `SOS sent to ${a.sentTo} contact${a.sentTo === 1 ? '' : 's'}${a.failed > 0 ? `, ${a.failed} failed` : ''}.`
          : a.phase === 'COMPOSER'
            ? 'SOS not sent automatically: the SMS app was offered.'
            : a.phase === 'CANCELLED'
              ? `Stopped (${a.endReason === 'RIDING_RESUMED' ? 'riding resumed' : a.endReason === 'USER_OK' ? 'I’m OK' : 'ended'}).`
              : 'No alarm.';
  return (
    <View style={{ gap: space.xs }} testID="emergency-alarm-state">
      <Text weight="700">{label}</Text>
      {a.phase === 'TEST_DONE' && a.message ? (
        <Text variant="caption" tone="text2">
          {a.message}
        </Text>
      ) : null}
    </View>
  );
}
