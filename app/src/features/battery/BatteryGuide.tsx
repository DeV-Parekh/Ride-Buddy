import { View } from 'react-native';

import { guideFor, stepDone } from '@/analysis/batteryGuide';
import { useSetSetting, useSettings } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { useCapabilities, useInvalidateEngine, usePowerStatus } from '@/engine/hooks';
import { useServices } from '@/services/ServicesProvider';

/**
 * ROM-specific battery guide (PHASE2_PLAN §2.7). Each step opens the matching system screen (the engine tries the OEM
 * component and falls back to App info) and is checked automatically where Android exposes the state, otherwise the
 * rider confirms it.
 */
export function BatteryGuide() {
  const { engine } = useServices();
  const caps = useCapabilities();
  const power = usePowerStatus();
  const settings = useSettings().data;
  const setSetting = useSetSetting();
  const refresh = useInvalidateEngine();
  const family = power.data?.rom.family ?? caps.data?.rom.family ?? null;
  const guide = guideFor(family);
  const manual = settings?.batteryManualChecks ?? {};
  const powerState = power.data ? { ignoringBatteryOptimizations: power.data.ignoringBatteryOptimizations, backgroundRestricted: power.data.backgroundRestricted } : null;

  const open = async (target: NonNullable<(typeof guide.steps)[number]['target']>) => {
    try {
      const r = await engine().openPowerSettings(target);
      if (!r.opened) await engine().openAppSettings();
    } catch {
      await engine().openAppSettings().catch(() => undefined);
    }
    refresh();
  };

  return (
    <View style={{ gap: space.md }}>
      <Card>
        <Text variant="label" tone="text2">
          Detected phone software
        </Text>
        <Text variant="headline">{guide.name}</Text>
        {power.data?.rom.version ? (
          <Text variant="label" tone="text3">
            {power.data.rom.name ?? ''} {power.data.rom.version}
          </Text>
        ) : null}
        <Text variant="label" tone="text2">
          Phones like this stop background apps to save battery. These steps keep a ride recording for hours with the screen off. The
          exact menu names differ between software versions; if a button opens a different screen, look for the same option there.
        </Text>
      </Card>
      {guide.steps.map((step, i) => {
        const done = stepDone(step, powerState, manual);
        return (
          <Card key={step.id} testID={`battery-step-${step.id}`}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm }}>
              <Text variant="headline" style={{ flex: 1 }}>
                {i + 1}. {step.title}
              </Text>
              <Chip label={done ? 'Done' : step.check === 'manual' ? 'To do' : 'Not yet'} tone={done ? 'ok' : 'warn'} icon={done ? 'check' : 'alert-circle-outline'} />
            </View>
            <Text tone="text2">{step.body}</Text>
            <View style={{ flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' }}>
              {step.target ? <Button label="Open setting" kind="secondary" icon="open-in-new" onPress={() => void open(step.target ?? 'APP_DETAILS')} /> : null}
              {step.check === 'manual' ? (
                <Button
                  label={done ? 'Mark as not done' : 'I’ve done this'}
                  kind={done ? 'ghost' : 'primary'}
                  onPress={() => setSetting.mutate({ key: 'batteryManualChecks', value: { ...manual, [step.id]: !done } })}
                  testID={`battery-tick-${step.id}`}
                />
              ) : null}
            </View>
          </Card>
        );
      })}
      {power.data?.powerSaveMode ? (
        <Card>
          <Text variant="headline">Battery saver is on</Text>
          <Text tone="text2">Battery saver can slow the sensors and GPS. Turn it off before long rides.</Text>
        </Card>
      ) : null}
    </View>
  );
}
