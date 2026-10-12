import { useEffect, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { haptic } from '../haptics';
import { useTheme } from '../theme';
import { radius, slant, space, touch } from '../tokens';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

/**
 * Press-and-hold control (research §7): a fill sweeps across the button while held, haptic ticks every 25 %,
 * releasing early cancels. Used for Start, Pause/Resume, Stop and destructive actions, so a pocket or a glove cannot
 * trigger them by accident.
 */
export function HoldButton({
  label,
  holdingLabel,
  onComplete,
  durationMs,
  kind = 'primary',
  icon,
  disabled,
  height = touch.ride,
  testID,
  accessibilityHint,
}: {
  label: string;
  holdingLabel?: string;
  onComplete: () => void;
  durationMs: number;
  kind?: 'primary' | 'danger' | 'secondary';
  icon?: IconName;
  disabled?: boolean;
  height?: number;
  testID?: string;
  accessibilityHint?: string;
}) {
  const { colors } = useTheme();
  const progress = useSharedValue(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const holding = useRef(false);
  const [isHolding, setHolding] = useState(false);

  const clear = () => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  };
  useEffect(() => clear, []);

  const start = () => {
    if (disabled === true) return;
    holding.current = true;
    setHolding(true);
    clear();
    haptic('tick');
    progress.set(withTiming(1, { duration: durationMs, easing: Easing.linear }));
    for (const f of [0.25, 0.5, 0.75]) {
      timers.current.push(setTimeout(() => haptic('tick'), durationMs * f));
    }
    timers.current.push(
      setTimeout(() => {
        holding.current = false;
        setHolding(false);
        haptic(kind === 'danger' ? 'heavy' : 'confirm');
        progress.set(0);
        onComplete();
      }, durationMs),
    );
  };

  const cancel = () => {
    if (!holding.current) return;
    holding.current = false;
    setHolding(false);
    clear();
    progress.set(withTiming(0, { duration: 150 }));
  };

  const fillStyle = useAnimatedStyle(() => ({ width: `${progress.get() * 100}%` }));
  const slanted = kind !== 'secondary';

  const bg = kind === 'primary' ? colors.accent : kind === 'danger' ? colors.danger : colors.surface2;
  const fg = kind === 'secondary' ? 'text' : kind === 'danger' ? 'onDanger' : 'onAccent';
  const seconds = (durationMs / 1000).toFixed(1).replace(/\.0$/, '');

  return (
    <Pressable
      onPressIn={start}
      onPressOut={cancel}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint ?? `Press and hold for ${seconds} seconds`}
      accessibilityState={{ disabled: disabled === true }}
      // TalkBack users double-tap-and-hold; a plain activation also completes so the control stays accessible.
      accessibilityActions={[{ name: 'activate' }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'activate' && disabled !== true) onComplete();
      }}
      testID={testID}
      style={{
        minHeight: height,
        borderRadius: slanted ? 0 : radius.md,
        ...(slanted ? { transform: [{ skewX: `${slant}deg` }], marginHorizontal: 8 } : null),
        backgroundColor: bg,
        overflow: 'hidden',
        justifyContent: 'center',
        opacity: disabled === true ? 0.45 : 1,
        borderWidth: kind === 'secondary' ? colors.cardBorderWidth : 0,
        borderColor: colors.border,
      }}
    >
      <Animated.View
        style={[{ position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: kind === 'primary' ? colors.accent2 : kind === 'secondary' ? colors.border : 'rgba(0,0,0,0.28)' }, fillStyle]}
      />
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: space.xs,
          paddingHorizontal: space.md,
          ...(slanted ? { transform: [{ skewX: `${-slant}deg` }] } : null),
        }}
      >
        {icon ? <Icon name={icon} tone={fg} size={28} /> : null}
        <Text variant="headline" tone={fg} weight="700">
          {isHolding && holdingLabel ? holdingLabel : label}
        </Text>
        {kind === 'primary' ? (
          <Text variant="tag" tone={fg} style={{ marginLeft: space.xs, opacity: 0.85 }} accessibilityElementsHidden importantForAccessibility="no">
            Hold ›››
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
