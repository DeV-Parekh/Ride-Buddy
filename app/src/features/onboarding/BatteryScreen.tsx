import { Button } from '@/design/components/Button';
import { useSetSetting } from '@/data/hooks';
import { usePowerStatus } from '@/engine/hooks';
import { BatteryGuide } from '@/features/battery/BatteryGuide';

import { StepFrame } from './StepFrame';
import { useAdvance } from './useStep';

export default function BatteryScreen() {
  const advance = useAdvance('battery');
  const setSetting = useSetSetting();
  const power = usePowerStatus().data;
  const finish = async () => {
    await setSetting.mutateAsync({ key: 'batteryGuideCompletedAt', value: new Date().toISOString() });
    await setSetting.mutateAsync({ key: 'batteryGuideRomVersion', value: power?.rom.version ?? null });
    await advance();
  };
  return (
    <StepFrame
      step="battery"
      title="Keep long rides recording"
      subtitle="A 3-hour ride with the screen off only works if the phone lets Ride Buddy run. This takes two minutes."
      footer={<Button label="Done" size="large" onPress={() => void finish()} testID="battery-done" />}
    >
      <BatteryGuide />
      <Button label="Skip for now" kind="ghost" onPress={() => void advance()} testID="battery-skip" />
    </StepFrame>
  );
}
