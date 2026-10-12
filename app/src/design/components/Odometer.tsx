import { useEffect } from 'react';
import { View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import { useReduceMotion } from '../motion';
import { useTheme } from '../theme';
import { fonts, type Palette } from '../tokens';

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

function Drum({ digit, size, color, delayMs, durationMs }: { digit: number; size: number; color: string; delayMs: number; durationMs: number }) {
  const h = Math.round(size * 1.1);
  const reduced = useReduceMotion();
  const y = useSharedValue(0);
  useEffect(() => {
    y.set(reduced ? -digit * h : withDelay(delayMs, withTiming(-digit * h, { duration: durationMs, easing: Easing.bezier(0.2, 0.8, 0.2, 1) })));
  }, [digit, h, delayMs, durationMs, y, reduced]);
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: y.get() }] }));
  return (
    <View style={{ height: h, width: size * 0.56, overflow: 'hidden' }}>
      <Animated.View style={style}>
        {DIGITS.map((d) => (
          <Animated.Text key={d} style={{ height: h, lineHeight: h, fontSize: size, fontFamily: fonts.body, fontWeight: '700', color, textAlign: 'center', includeFontPadding: false }}>
            {d}
          </Animated.Text>
        ))}
      </Animated.View>
    </View>
  );
}

/**
 * Odometer-style number (design round 5): each digit rolls on a drum to its value. Every digit sits in a fixed cell
 * (Titillium Web digits are one width), so a changing value never moves the layout. Separators stay still.
 * Screen readers get the plain value.
 */
export function Odometer({
  value,
  size = 28,
  tone = 'text',
  delayMs = 200,
  testID,
}: {
  /** Preformatted value, e.g. "12,480" or "82.4". Non-digit characters are drawn as fixed separators. */
  value: string;
  size?: number;
  tone?: keyof Palette;
  delayMs?: number;
  testID?: string;
}) {
  const { colors } = useTheme();
  const c = colors[tone];
  const color = typeof c === 'string' ? c : colors.text;
  const chars = value.split('');
  let k = 0;
  return (
    <View accessible accessibilityLabel={value} testID={testID} style={{ flexDirection: 'row', alignItems: 'flex-end' }}>
      {chars.map((ch, i) => {
        if (/[0-9]/.test(ch)) {
          const n = k++;
          return <Drum key={i} digit={Number(ch)} size={size} color={color} delayMs={delayMs + n * 60} durationMs={900 + n * 80} />;
        }
        return (
          <Animated.Text
            key={i}
            style={{ height: Math.round(size * 1.1), lineHeight: Math.round(size * 1.1), fontSize: size, fontFamily: fonts.body, fontWeight: '700', color, includeFontPadding: false, minWidth: size * 0.26, textAlign: 'center' }}
          >
            {ch}
          </Animated.Text>
        );
      })}
    </View>
  );
}
