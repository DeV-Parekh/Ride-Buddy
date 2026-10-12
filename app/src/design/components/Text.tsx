import { Text as RNText, type TextProps as RNTextProps, type TextStyle } from 'react-native';

import { useTheme } from '../theme';
import { fonts, typeScale, type TypeVariant } from '../tokens';

export type Tone = 'text' | 'text2' | 'text3' | 'accent' | 'ok' | 'warn' | 'danger' | 'leanLeft' | 'leanRight' | 'onAccent' | 'onDanger';

export interface TextProps extends RNTextProps {
  variant?: TypeVariant;
  tone?: Tone;
  weight?: '400' | '600' | '700';
  /** Tabular numerals for every changing number. */
  numeric?: boolean;
  center?: boolean;
}

const LIVE_VARIANTS: TypeVariant[] = ['liveHero', 'liveLarge', 'liveMedium'];

export function Text({ variant = 'body', tone = 'text', weight, numeric, center, style, maxFontSizeMultiplier, ...rest }: TextProps) {
  const { colors } = useTheme();
  const size = typeScale[variant];
  const isLive = LIVE_VARIANTS.includes(variant);
  const resolvedWeight = weight ?? (isLive || variant === 'display' || variant === 'title' ? '700' : variant === 'headline' || variant === 'label' ? '600' : '400');
  const isTag = variant === 'tag';
  const base: TextStyle = {
    fontFamily: isTag ? fonts.label : fonts.body,
    fontSize: size,
    lineHeight: Math.round(size * (isLive ? 1.05 : isTag ? 1.6 : 1.35)),
    fontWeight: isTag ? '400' : resolvedWeight,
    ...(isTag ? { letterSpacing: 1.4, textTransform: 'uppercase' } : null),
    color: colors[tone],
    ...(numeric ? { fontVariant: ['tabular-nums'] } : null),
    ...(center ? { textAlign: 'center' } : null),
  };
  return (
    <RNText
      {...rest}
      // Hero numbers scale only a little so 200 % font size does not clip them; body text scales fully.
      maxFontSizeMultiplier={maxFontSizeMultiplier ?? (isLive ? 1.2 : variant === 'display' ? 1.5 : undefined)}
      style={[base, style]}
    />
  );
}
