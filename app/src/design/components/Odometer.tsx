import { useEffect } from 'react';
import { View } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';

import type { MeasuredDisplay } from '@/format/confidence';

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

/**
 * An Odometer that follows the honest-display rules (CONTRACTS §3, PHASE2_PLAN §3.4): high → plain drums, medium →
 * a fixed "≈" before the drums, low → muted drums plus "rough estimate", unknown → "—" plus the reason. Screen readers
 * get the full sentence from `displayMeasured`.
 */
export function MeasuredOdometer({
  display,
  size = 28,
  delayMs,
  showUnit = true,
  testID,
}: {
  display: MeasuredDisplay;
  size?: number;
  delayMs?: number;
  showUnit?: boolean;
  testID?: string;
}) {
  const { colors } = useTheme();
  const unknown = display.confidence === null;
  const approx = display.text.startsWith('≈');
  const digits = approx ? display.text.slice(1) : display.text;
  const tone = display.muted ? 'text3' : 'text';
  return (
    <View accessible accessibilityLabel={display.a11y} testID={testID} style={{ gap: 2 }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 4 }} importantForAccessibility="no-hide-descendants">
        {unknown ? (
          <Animated.Text style={{ fontSize: size, lineHeight: Math.round(size * 1.1), fontFamily: fonts.body, fontWeight: '700', color: colors.text3 }}>—</Animated.Text>
        ) : (
          <>
            {approx ? (
              <Animated.Text style={{ fontSize: size, lineHeight: Math.round(size * 1.1), fontFamily: fonts.body, fontWeight: '700', color: colors[tone] }}>≈</Animated.Text>
            ) : null}
            <Odometer value={digits} size={size} tone={tone} {...(delayMs !== undefined ? { delayMs } : {})} />
          </>
        )}
        {showUnit && !unknown ? (
          <Animated.Text style={{ fontFamily: fonts.label, fontSize: 11, lineHeight: 18, letterSpacing: 1.4, color: colors.text3, textTransform: 'uppercase' }}>{display.unit}</Animated.Text>
        ) : null}
      </View>
      {display.chip ? (
        <Animated.Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 16, color: colors.text3 }}>{display.chip}</Animated.Text>
      ) : null}
    </View>
  );
}
