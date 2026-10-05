import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { qk } from '@/data/queryClient';
import { Button } from '@/design/components/Button';
import { BikePicker } from '@/features/bikes/BikePicker';
import { useServices } from '@/services/ServicesProvider';

import { StepFrame } from './StepFrame';
import { useAdvance } from './useStep';

export default function BikeScreen() {
  const { bikes } = useServices();
  const qc = useQueryClient();
  const advance = useAdvance('bike');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <StepFrame
      step="bike"
      title="What do you ride?"
      subtitle="Rides are tagged with your bike so you can compare progress per bike. You can add more bikes later."
      footer={<Button label="Skip for now" kind="ghost" onPress={() => void advance()} testID="bike-skip" />}
    >
      <BikePicker
        saveLabel="Save and continue"
        busy={busy}
        onSave={(b) => {
          setBusy(true);
          setError(null);
          bikes
            .upsert({ ...b, isDefault: true })
            .then(async () => {
              await qc.invalidateQueries({ queryKey: qk.bikes });
              await advance();
            })
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false));
        }}
      />
      {error ? <Button label={error} kind="ghost" onPress={() => setError(null)} /> : null}
    </StepFrame>
  );
}
