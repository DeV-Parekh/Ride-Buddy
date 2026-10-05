import { View } from 'react-native';

import { confidenceGlyph, confidenceShort, type MeasuredDisplay } from '@/format/confidence';

import { useTheme } from '../theme';
import { space, type TypeVariant } from '../tokens';
import { Text } from './Text';

/** A measured value with its confidence always visible (PHASE2_PLAN §3.4 rule 2). */
export function ConfidenceValue({
  label,
  display,
  variant = 'title',
  showSd = false,
  testID,
}: {
  label: string;
  display: MeasuredDisplay;
  variant?: TypeVariant;
  showSd?: boolean;
  testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLabel={display.a11y} testID={testID} style={{ gap: 2 }}>
      <Text variant="label" tone="text2">
        {label}
      </Text>
      <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: space.xxs, flexWrap: 'wrap' }}>
        <Text variant={variant} tone={display.muted ? 'text3' : 'text'} numeric>
          {display.text}
        </Text>
        {display.text !== '—' ? (
          <Text variant="label" tone="text2">
            {display.unit}
          </Text>
        ) : null}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xxs }}>
        <Text variant="caption" style={{ color: display.confidence === 'low' || display.confidence === null ? colors.text3 : colors.text2 }}>
          {display.confidence === null ? display.chip ?? 'not available' : `${confidenceGlyph(display.confidence)} ${confidenceShort(display.confidence)}`}
        </Text>
        {showSd && display.sdText ? (
          <Text variant="caption" tone="text3">
            {display.sdText}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function ConfidenceBadge({ confidence }: { confidence: MeasuredDisplay['confidence'] }) {
  return (
    <Text variant="label" tone={confidence === 'high' ? 'ok' : confidence === 'medium' ? 'warn' : 'text3'} accessibilityLabel={`${confidenceShort(confidence)} confidence`}>
      {`${confidenceGlyph(confidence)} ${confidenceShort(confidence)}`}
    </Text>
  );
}
