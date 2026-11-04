import type { VoiceTestOutcome } from '@ride-engine';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { useState } from 'react';

import { useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Banner, Segmented, SwitchRow } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { drillVoiceApi } from '@/features/drills/drillStore';
import { useServices } from '@/services/ServicesProvider';

import { BREAK_INTERVALS, effectiveVoiceSettings, intervalLabel, loadVoicePrefs, saveVoicePrefs, SUMMARY_CHOICES, type VoicePrefs } from './voicePrefs';
import { VOICE_SYNC_KEY } from './VoiceSyncHost';

const PREFS_KEY = ['voicePrefs'] as const;

export const TEST_OUTCOME_TEXT: Record<VoiceTestOutcome, string> = {
  SPOKEN: 'Played. If your music or video paused instead of getting quieter, choose “Notification sound only”.',
  NOTIFIED: 'A break-reminder notification was posted with your phone’s notification sound.',
  SILENT_MODE: 'Not spoken: the phone is on silent or vibrate. Ride Buddy never speaks then; you get the notification instead.',
  DO_NOT_DISTURB: 'Not spoken: Do Not Disturb is on. You get the notification instead, as your Do Not Disturb settings allow.',
  IN_CALL: 'Not spoken during a call.',
  FOCUS_DENIED: 'Not spoken: another app holds the audio right now. You would get the notification instead.',
  TTS_UNAVAILABLE: 'Not spoken: no text-to-speech voice is ready on this phone (Settings → Accessibility → Text-to-speech output).',
};

/** Settings → Breaks & voice prompts (feature A6). */
export default function BreaksVoiceSettingsScreen() {
  const s = useServices();
  const qc = useQueryClient();
  const units = useSettings().data?.units ?? 'metric';
  const prefs = useQuery({ queryKey: PREFS_KEY, queryFn: () => loadVoicePrefs(s.db) }).data;
  const [test, setTest] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  if (!prefs) return null;
  const breakFlag = s.flags.isOn('break_reminder');
  const voiceFlag = s.flags.isOn('voice_prompts');

  const update = (patch: Partial<VoicePrefs>) => {
    const next = { ...prefs, ...patch };
    qc.setQueryData(PREFS_KEY, next);
    void saveVoicePrefs(s.db, next).then(() => qc.invalidateQueries({ queryKey: VOICE_SYNC_KEY }));
  };

  const runTest = async () => {
    setTesting(true);
    try {
      const eff = effectiveVoiceSettings(prefs, { isOn: (k) => (k === 'voice_prompts' ? true : s.flags.isOn(k)) }, units);
      const r = await drillVoiceApi(s.engine()).testVoicePrompt({ ...eff, voiceEnabled: true });
      setTest(TEST_OUTCOME_TEXT[r.outcome]);
    } catch (e) {
      setTest(`The test could not run: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Screen header testID="breaks-settings">
      <Stack.Screen options={{ title: 'Breaks & voice prompts' }} />
      <Card title="Break reminder">
        <SwitchRow
          title="Remind me to take a break"
          subtitle={breakFlag ? 'A notification while you ride, also with the screen off' : 'Off in Settings → Feature flags'}
          value={prefs.breakReminder && breakFlag}
          disabled={!breakFlag}
          onChange={(v) => update({ breakReminder: v })}
          testID="break-reminder"
        />
        <Text variant="label" tone="text2">
          After
        </Text>
        <Segmented
          options={BREAK_INTERVALS.map((m) => ({ value: String(m), label: m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)}½ h` }))}
          value={String(prefs.breakIntervalMin)}
          onChange={(v) => update({ breakIntervalMin: Number(v) })}
          testID="break-interval"
        />
        <Text variant="label" tone="text2">
          {`This is a time rule: ${intervalLabel(prefs.breakIntervalMin)} of riding since your last stop of 10 minutes or more. It does not measure tiredness — riders often feel fine before their riding gets worse, so take the break anyway. It repeats every 20 minutes of riding until you stop for 10 minutes.`}
        </Text>
      </Card>

      <Card title="Voice prompts">
        {!voiceFlag ? (
          <Banner tone="info" title="Voice prompts are off" body="Switch “Voice prompts” on in Settings → Feature flags to have the break reminder spoken while the phone is in your pocket." />
        ) : null}
        <SwitchRow
          title="Speak the break reminder"
          subtitle="Through your earphones or helmet set, with the screen off. Never speed."
          value={prefs.voice && voiceFlag}
          disabled={!voiceFlag}
          onChange={(v) => update({ voice: v })}
          testID="voice-on"
        />
        <Segmented
          options={[
            { value: 'SPEECH', label: 'Spoken' },
            { value: 'SOUND_ONLY', label: 'Notification sound only' },
          ]}
          value={prefs.voiceMode}
          onChange={(v) => update({ voiceMode: v })}
          testID="voice-mode"
        />
        <Text variant="label" tone="text2">
          Music apps usually just get quieter while Ride Buddy speaks. Some video and podcast apps (YouTube on some phones) pause instead and may not
          resume by themselves. If that happens, choose “Notification sound only”.
        </Text>
        <Text variant="label" tone="text2">
          Ride summary (spoken)
        </Text>
        <Segmented
          options={SUMMARY_CHOICES.map((m) => ({ value: String(m), label: m === 0 ? 'Off' : `${m} min` }))}
          value={String(prefs.summaryEveryMin)}
          onChange={(v) => update({ summaryEveryMin: Number(v) as VoicePrefs['summaryEveryMin'] })}
          testID="voice-summary"
        />
        <Text variant="label" tone="text2">
          Riding time and distance only — never speed. Nothing is spoken while you brake hard or ride through a corner; a prompt waits for a calm
          moment (up to 2 minutes, then a silent notification). Silent or vibrate mode, Do Not Disturb and calls are respected.
        </Text>
        <Button label="Play a test prompt" kind="secondary" icon="volume-high" busy={testing} onPress={() => void runTest()} testID="voice-test" />
        {test ? (
          <Text variant="body" testID="voice-test-result">
            {test}
          </Text>
        ) : null}
        <Text variant="label" tone="text3">
          Tip: start a video or music, then play the test to see how your phone mixes them.
        </Text>
      </Card>
    </Screen>
  );
}
