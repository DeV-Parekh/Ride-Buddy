import { Pressable, View } from 'react-native';

import type { DefaultPlacement } from '@/data/settings';
import { Icon, type IconName } from '@/design/components/Icon';
import { Segmented } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { radius, space, touch } from '@/design/tokens';

const OPTIONS: { id: string; placement: Exclude<DefaultPlacement, 'AUTO'>; icon: IconName; title: string; body: string }[] = [
  { id: 'trouser', placement: 'BODY', icon: 'human-handsdown', title: 'Trouser pocket', body: 'Most common. Works best when the pocket is snug.' },
  { id: 'jacket', placement: 'BODY', icon: 'tshirt-crew', title: 'Jacket pocket', body: 'A zipped chest or side pocket.' },
  { id: 'bag', placement: 'BAG', icon: 'bag-personal', title: 'Backpack or tank bag', body: 'Lean is estimated from how the bike turns.' },
  { id: 'mounted', placement: 'MOUNTED', icon: 'cellphone-cog', title: 'Mounted on the bike', body: 'Most precise lean. The live screen can stay on.' },
];

/** "Where will your phone usually be?" (research §7.1 step 4). The engine still detects placement on every ride. */
export function PlacementPicker({
  value,
  mountIsHandlebar,
  onChange,
  onMountChange,
}: {
  value: DefaultPlacement;
  mountIsHandlebar: boolean;
  onChange: (p: Exclude<DefaultPlacement, 'AUTO'>) => void;
  onMountChange: (handlebar: boolean) => void;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.sm }}>
      {OPTIONS.map((o) => {
        const selected = o.placement === value;
        return (
          <Pressable
            key={o.id}
            onPress={() => onChange(o.placement)}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={`${o.title}. ${o.body}`}
            testID={`placement-${o.id}`}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: space.md,
              minHeight: touch.ride,
              padding: space.md,
              borderRadius: radius.md,
              borderWidth: 2,
              borderColor: selected ? colors.accent : colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Icon name={o.icon} size={32} tone={selected ? 'accent' : 'text2'} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text variant="headline">{o.title}</Text>
              <Text variant="label" tone="text2">
                {o.body}
              </Text>
            </View>
          </Pressable>
        );
      })}
      {value === 'MOUNTED' ? (
        <View style={{ gap: space.xs }}>
          <Text variant="label" tone="text2">
            Mounted where?
          </Text>
          <Segmented
            options={[
              { value: 'handlebar', label: 'Handlebar' },
              { value: 'tank', label: 'Tank' },
            ]}
            value={mountIsHandlebar ? 'handlebar' : 'tank'}
            onChange={(v) => onMountChange(v === 'handlebar')}
            testID="mount-type"
          />
        </View>
      ) : null}
      <Text variant="label" tone="text3">
        Trouser and jacket pockets are treated the same way. Ride Buddy also detects the placement during each ride.
      </Text>
    </View>
  );
}
