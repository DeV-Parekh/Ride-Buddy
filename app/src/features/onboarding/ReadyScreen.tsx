import { View } from 'react-native';

import { useConsents, useSetSetting, useSettings } from '@/data/hooks';
import { ONBOARDING_VERSION } from '@/data/settings';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Icon } from '@/design/components/Icon';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { usePermissions, usePowerStatus } from '@/engine/hooks';
import { ThemeSwatches } from '@/features/progress/RiderLicence';

import { StepFrame } from './StepFrame';

function Item({ ok, title, detail }: { ok: boolean | 'warn'; title: string; detail: string }) {
  return (
    <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center', minHeight: 48 }}>
      <Icon name={ok === true ? 'check-circle' : 'alert-circle'} tone={ok === true ? 'ok' : 'warn'} />
      <View style={{ flex: 1 }}>
        <Text weight="600">{title}</Text>
        <Text variant="label" tone="text2">
          {detail}
        </Text>
      </View>
    </View>
  );
}

export default function ReadyScreen() {
  const consents = useConsents().data;
  const perms = usePermissions().data;
  const power = usePowerStatus().data;
  const settings = useSettings().data;
  const setSetting = useSetSetting();
  const finish = async () => {
    await setSetting.mutateAsync({ key: 'onboardingStep', value: null });
    // Flipping this setting lifts the onboarding guard; the router then shows the Garage.
    await setSetting.mutateAsync({ key: 'onboardingCompletedVersion', value: ONBOARDING_VERSION });
  };
  return (
    <StepFrame step="ready" title="Ready to ride" footer={<Button label="Open my garage" size="large" onPress={() => void finish()} testID="ready-finish" />}>
      <Card>
        <Item ok={consents?.ride_recording?.granted === true} title="Recording consent" detail="Rides are stored only on this phone" />
        <Item ok={perms?.location === 'granted' ? true : 'warn'} title="Precise location" detail={perms?.location === 'granted' ? 'Allowed' : 'Needed before your first ride'} />
        <Item ok={perms?.notifications === 'granted' ? true : 'warn'} title="Notifications" detail={perms?.notifications === 'granted' ? 'Allowed' : 'Recording works, but you will not see interruption alerts'} />
        <Item
          ok={settings?.batteryGuideCompletedAt != null && power?.backgroundRestricted !== true ? true : 'warn'}
          title="Battery settings"
          detail={settings?.batteryGuideCompletedAt != null ? 'Guide completed' : 'Not checked — the Garage will remind you'}
        />
      </Card>
      <Card>
        <ThemeSwatches />
        <Text variant="caption" tone="text3">
          Change it any time on the Rider tab.
        </Text>
      </Card>
      <Text tone="text2">
        Tip: before your first long ride, run the 3-minute battery self-check from Settings → Recording reliability. It proves the phone keeps
        recording with the screen off.
      </Text>
    </StepFrame>
  );
}
