import type { ReactNode } from 'react';
import { Pressable, Switch, View } from 'react-native';

import { useTheme } from '../theme';
import { radius, slant, space, touch } from '../tokens';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

export function Row({ children, gap = space.sm, wrap = false }: { children: ReactNode; gap?: number; wrap?: boolean }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap, flexWrap: wrap ? 'wrap' : 'nowrap' }}>{children}</View>;
}

/** Two-column grid of equally wide cells. */
export function Grid({ children }: { children: ReactNode[] }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: space.md }}>
      {children.map((c, i) => (
        <View key={i} style={{ width: '50%', paddingRight: i % 2 === 0 ? space.sm : 0 }}>
          {c}
        </View>
      ))}
    </View>
  );
}

export function SectionHeader({ title, subtitle, kicker }: { title: string; subtitle?: string; kicker?: string }) {
  return (
    <View style={{ gap: 2, marginTop: space.xs }}>
      {kicker ? (
        <Text variant="tag" tone="text3">
          {kicker}
        </Text>
      ) : null}
      <Text variant="title" accessibilityRole="header">
        {title}
      </Text>
      {subtitle ? (
        <Text variant="label" tone="text2">
          {subtitle}
        </Text>
      ) : null}
    </View>
  );
}

export function Divider() {
  const { colors } = useTheme();
  return <View style={{ height: 1, backgroundColor: colors.border }} />;
}

/** A tappable settings/list row, ≥ 56 dp. */
export function ListRow({
  title,
  subtitle,
  value,
  icon,
  onPress,
  right,
  testID,
  danger,
}: {
  title: string;
  subtitle?: string | undefined;
  value?: string | undefined;
  icon?: IconName;
  onPress?: () => void;
  right?: ReactNode;
  testID?: string;
  danger?: boolean;
}) {
  const content = (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 56, paddingVertical: space.xs }}>
      {icon ? <Icon name={icon} tone={danger ? 'danger' : 'text2'} /> : null}
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="body" weight="600" tone={danger ? 'danger' : 'text'}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="label" tone="text2">
            {subtitle}
          </Text>
        ) : null}
      </View>
      {value !== undefined ? (
        <Text variant="label" tone="text2">
          {value}
        </Text>
      ) : null}
      {right}
      {onPress && right === undefined ? <Icon name="chevron-right" tone="text3" /> : null}
    </View>
  );
  if (!onPress) return <View testID={testID}>{content}</View>;
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={title} accessibilityHint={subtitle} testID={testID} style={({ pressed }) => (pressed ? { opacity: 0.7 } : null)}>
      {content}
    </Pressable>
  );
}

export function SwitchRow({
  title,
  subtitle,
  value,
  onChange,
  disabled,
  testID,
}: {
  title: string;
  subtitle?: string | undefined;
  value: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (disabled !== true) onChange(!value);
      }}
      accessibilityRole="switch"
      accessibilityLabel={title}
      accessibilityHint={subtitle}
      accessibilityState={{ checked: value, disabled: disabled === true }}
      testID={testID}
      style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 56, opacity: disabled === true ? 0.5 : 1 }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="body" weight="600">
          {title}
        </Text>
        {subtitle ? (
          <Text variant="label" tone="text2">
            {subtitle}
          </Text>
        ) : null}
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        trackColor={{ true: colors.accent, false: colors.surface2 }}
        thumbColor={colors.text}
        importantForAccessibility="no"
      />
    </Pressable>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  height = touch.min,
  testID,
}: {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  height?: number;
  testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      testID={testID}
      style={{ flexDirection: 'row', backgroundColor: colors.surface2, borderRadius: radius.md, padding: 4, gap: 4, borderWidth: colors.cardBorderWidth, borderColor: colors.border }}
    >
      {options.map((o) => {
        const selected = o.value === value;
        return (
          <Pressable
            key={o.value}
            onPress={() => onChange(o.value)}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={o.label}
            testID={testID ? `${testID}-${o.value}` : undefined}
            style={{ flex: 1, minHeight: height - 8, alignItems: 'center', justifyContent: 'center', backgroundColor: selected ? colors.accent : 'transparent', paddingHorizontal: space.xs, transform: [{ skewX: `${slant}deg` }] }}
          >
            <Text variant="label" tone={selected ? 'onAccent' : 'text2'} weight="700" center style={{ transform: [{ skewX: `${-slant}deg` }] }}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Banner({
  tone,
  title,
  body,
  icon,
  action,
  testID,
}: {
  tone: 'info' | 'warn' | 'danger' | 'ok';
  title: string;
  body?: string | undefined;
  icon?: IconName;
  action?: ReactNode;
  testID?: string;
}) {
  const { colors } = useTheme();
  const c = tone === 'info' ? colors.text2 : colors[tone];
  return (
    <View
      testID={testID}
      accessibilityRole="alert"
      style={{ flexDirection: 'row', gap: space.sm, padding: space.md, borderRadius: radius.md, borderWidth: Math.max(1, colors.cardBorderWidth), borderColor: c, backgroundColor: colors.surface1 }}
    >
      <Icon name={icon ?? (tone === 'ok' ? 'check-circle' : tone === 'info' ? 'information' : 'alert')} tone={tone === 'info' ? 'text2' : tone} />
      <View style={{ flex: 1, gap: space.xxs }}>
        <Text variant="body" weight="700">
          {title}
        </Text>
        {body ? (
          <Text variant="label" tone="text2">
            {body}
          </Text>
        ) : null}
        {action}
      </View>
    </View>
  );
}

export function EmptyState({ icon, title, body, action }: { icon: IconName; title: string; body: string; action?: ReactNode }) {
  return (
    <View style={{ alignItems: 'center', gap: space.sm, paddingVertical: space.xxl, paddingHorizontal: space.lg }}>
      <Icon name={icon} size={48} tone="text3" />
      <Text variant="headline" center>
        {title}
      </Text>
      <Text variant="body" tone="text2" center>
        {body}
      </Text>
      {action}
    </View>
  );
}

/** Horizontal 0..1 bar with an accessible value. */
export function Bar({ ratio, color, height = 10, label }: { ratio: number; color?: string | undefined; height?: number; label?: string | undefined }) {
  const { colors } = useTheme();
  const r = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return (
    <View
      accessible={label !== undefined}
      accessibilityLabel={label}
      style={{ height, borderRadius: 1, backgroundColor: colors.surface2, overflow: 'hidden', borderWidth: colors.cardBorderWidth > 1 ? 1 : 0, borderColor: colors.border }}
    >
      <View style={{ width: `${r * 100}%`, height: '100%', backgroundColor: color ?? colors.accent, borderRadius: 1 }} />
    </View>
  );
}
