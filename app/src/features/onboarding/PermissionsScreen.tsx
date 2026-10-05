import { Button } from '@/design/components/Button';
import { Text } from '@/design/components/Text';
import { usePermissions } from '@/engine/hooks';

import { PermissionCards } from './PermissionCards';
import { StepFrame } from './StepFrame';
import { useAdvance } from './useStep';

export default function PermissionsScreen() {
  const perms = usePermissions().data;
  const advance = useAdvance('permissions');
  const locationOk = perms?.location === 'granted';
  return (
    <StepFrame
      step="permissions"
      title="Two permissions"
      subtitle="Ride Buddy asks only for what a ride needs. No microphone, no contacts, no files."
      footer={<Button label={locationOk ? 'Continue' : 'Continue without location'} kind={locationOk ? 'primary' : 'secondary'} size="large" onPress={() => void advance()} testID="permissions-continue" />}
    >
      <PermissionCards />
      {!locationOk ? (
        <Text tone="text3">Without precise location you can explore the app, but rides cannot be recorded until you allow it.</Text>
      ) : null}
    </StepFrame>
  );
}
