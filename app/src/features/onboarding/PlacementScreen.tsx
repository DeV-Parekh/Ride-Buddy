import { Button } from '@/design/components/Button';
import { useSetSetting, useSettings } from '@/data/hooks';
import { PlacementPicker } from '@/features/settings/PlacementPicker';

import { StepFrame } from './StepFrame';
import { useAdvance } from './useStep';

export default function PlacementScreen() {
  const settings = useSettings().data;
  const setSetting = useSetSetting();
  const advance = useAdvance('placement');
  return (
    <StepFrame
      step="placement"
      title="Where will your phone usually be?"
      subtitle="Pocket is the default and works well. You can change this before every ride."
      footer={<Button label="Continue" size="large" onPress={() => void advance()} testID="placement-continue" />}
    >
      <PlacementPicker
        value={settings?.defaultPlacement ?? 'BODY'}
        mountIsHandlebar={settings?.mountIsHandlebar ?? true}
        onChange={(p) => setSetting.mutate({ key: 'defaultPlacement', value: p })}
        onMountChange={(h) => setSetting.mutate({ key: 'mountIsHandlebar', value: h })}
      />
    </StepFrame>
  );
}
