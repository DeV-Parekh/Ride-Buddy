import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { CRASH_REPORTING_TEXT, NOTICE_SECTIONS, NOTICE_TEXT, NOTICE_VERSION } from '@/data/consentNotice';
import { sha256Hex } from '@/data/hash';
import { useSetSetting } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Icon } from '@/design/components/Icon';
import { SwitchRow } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space, touch } from '@/design/tokens';
import { sentryDsn, startCrashReporting } from '@/services/sentry';
import { useServices } from '@/services/ServicesProvider';

import { StepFrame } from './StepFrame';
import { useAdvance } from './useStep';

export function CheckRow({ checked, onToggle, label, testID }: { checked: boolean; onToggle: () => void; label: string; testID?: string }) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      testID={testID}
      style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: touch.min, paddingVertical: space.xs }}
    >
      <View style={{ width: 28, height: 28, borderRadius: 6, borderWidth: 2, borderColor: checked ? colors.accent : colors.text3, backgroundColor: checked ? colors.accent : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
        {checked ? <Icon name="check" tone="onAccent" size={20} /> : null}
      </View>
      <Text style={{ flex: 1 }} weight="600">
        {label}
      </Text>
    </Pressable>
  );
}

/** DPDP-style local consent (PHASE2_PLAN §2.4): versioned notice, hashed text, required purpose + 18+ declaration. */
export default function ConsentScreen() {
  const { consents, flags, appVersion } = useServices();
  const qc = useQueryClient();
  const setSetting = useSetSetting();
  const advance = useAdvance('consent');
  const [recording, setRecording] = useState(false);
  const [adult, setAdult] = useState(false);
  const [crash, setCrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const hasDsn = sentryDsn() !== null;

  const accept = async () => {
    setBusy(true);
    try {
      const notice = { version: NOTICE_VERSION, sha256: await sha256Hex(NOTICE_TEXT) };
      await consents.record('ride_recording', true, notice);
      if (hasDsn) {
        await consents.record('crash_reporting', crash, notice);
        startCrashReporting({ consent: crash, flagOn: flags.isOn('sentry'), release: appVersion });
      }
      await setSetting.mutateAsync({ key: 'adultConfirmed', value: true });
      await qc.invalidateQueries({ queryKey: qk.consents });
      await advance();
    } finally {
      setBusy(false);
    }
  };

  return (
    <StepFrame
      step="consent"
      title="Your data, your choice"
      subtitle={`Privacy notice · version ${NOTICE_VERSION}`}
      footer={<Button label="Agree and continue" size="large" disabled={!recording || !adult} busy={busy} onPress={() => void accept()} testID="consent-accept" />}
    >
      <Card>
        {NOTICE_SECTIONS.map((s) => (
          <View key={s.title} style={{ gap: space.xxs, marginBottom: space.xs }}>
            <Text variant="body" weight="700">
              {s.title}
            </Text>
            <Text tone="text2">{s.body}</Text>
          </View>
        ))}
      </Card>
      <CheckRow checked={recording} onToggle={() => setRecording(!recording)} label="Record the rides I start and store them on this phone (required)" testID="consent-recording" />
      <CheckRow checked={adult} onToggle={() => setAdult(!adult)} label="I am 18 years or older" testID="consent-adult" />
      {hasDsn ? <SwitchRow title="Send anonymous crash reports (optional)" subtitle={CRASH_REPORTING_TEXT} value={crash} onChange={setCrash} testID="consent-crash" /> : null}
    </StepFrame>
  );
}
