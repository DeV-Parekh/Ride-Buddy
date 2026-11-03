import { Canvas, Circle, DashPathEffect, Line, Path, Rect, vec } from '@shopify/react-native-skia';
import { memo, useMemo, useState } from 'react';
import { View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { cancelAnimation, Easing, useDerivedValue, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import {
  formatRelTime,
  ggPaths,
  ggScale,
  niceDomain,
  readoutAt,
  replayModel,
  seriesPaths,
  type ReplayModel,
  type SeriesPaths,
} from '@/analysis/cornerTrace';
import { Button } from '@/design/components/Button';
import { ConfidenceBadge } from '@/design/components/ConfidenceValue';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { space } from '@/design/tokens';
import type { BikeLeanMethod, Corner, CornerTrace, LeanMethod } from '@/engine/types';
import { formatNumber, type Units } from '@/format/units';
import { InlineMeasured } from '@/features/summary/RideFeatureCards';

const CHART_H = 84;
const GG_MAX_SIZE = 260;

interface ChartSpec {
  key: string;
  title: string;
  /** Lines in draw order; the first is the main one. */
  lines: { paths: SeriesPaths; color: string; width: number }[];
  zeroY: number | null;
}

interface Charts {
  width: number;
  specs: ChartSpec[];
  braking: { x: number; w: number }[];
  markers: { key: string; x: number }[];
}

function axisText(d: [number, number], unit: string, decimals: number): string {
  return `${formatNumber(d[0], decimals)} to ${formatNumber(d[1], decimals)} ${unit}`;
}

/** Every path of the time charts, built once per model and width (never per frame). */
function buildCharts(m: ReplayModel, width: number, colors: { accent: string; leanRight: string; leanLeft: string; text2: string }): Charts {
  const xOf = (i: number) => (m.n <= 1 ? 0 : (i / (m.n - 1)) * width);
  const yZero = (d: [number, number]) => (d[0] < 0 && d[1] > 0 ? CHART_H - ((0 - d[0]) / (d[1] - d[0])) * CHART_H : null);
  const speedD = niceDomain([m.speed], { minSpan: 10, floorZero: true });
  const leanD = niceDomain(m.leanIsBike ? [m.lean, m.effLean] : [m.lean], { minSpan: 20, symmetric: true });
  const gD = niceDomain([m.longG, m.latG], { minSpan: 0.4, symmetric: true });
  const specs: ChartSpec[] = [
    {
      key: 'speed',
      title: `Speed · ${axisText(speedD, m.speedUnit, 0)}`,
      lines: [{ paths: seriesPaths(m.speed, m.conf, width, CHART_H, speedD), color: colors.accent, width: 2 }],
      zeroY: null,
    },
    {
      key: 'lean',
      title: `${m.leanLabel}${m.leanSdText ? ` ${m.leanSdText}` : ''} · right up, left down · ${axisText(leanD, '°', 0)}`,
      lines: [
        { paths: seriesPaths(m.lean, m.conf, width, CHART_H, leanD), color: colors.leanRight, width: 2 },
        ...(m.leanIsBike ? [{ paths: seriesPaths(m.effLean, m.conf, width, CHART_H, leanD), color: colors.text2, width: 1 }] : []),
      ],
      zeroY: yZero(leanD),
    },
    {
      key: 'g',
      title: `Long g (drive up, braking down) and lat g · ${axisText(gD, 'g', 2)}`,
      lines: [
        { paths: seriesPaths(m.longG, m.conf, width, CHART_H, gD), color: colors.accent, width: 2 },
        { paths: seriesPaths(m.latG, m.conf, width, CHART_H, gD), color: colors.leanLeft, width: 2 },
      ],
      zeroY: yZero(gD),
    },
  ];
  return {
    width,
    specs,
    braking: m.braking.map((b) => ({ x: xOf(b.from), w: Math.max(1, xOf(b.to) - xOf(b.from)) })),
    markers: m.markers.map((k) => ({ key: k.key, x: xOf(k.at) })),
  };
}

function Lines({ lines }: { lines: ChartSpec['lines'] }) {
  return (
    <>
      {lines.map((l, i) => (
        <PathPair key={i} paths={l.paths} color={l.color} width={l.width} />
      ))}
    </>
  );
}

/** Solid = high/medium samples; faded and dashed = low confidence; gaps = no data. */
function PathPair({ paths, color, width }: { paths: SeriesPaths; color: string; width: number }) {
  return (
    <>
      {paths.solid ? <Path path={paths.solid} style="stroke" strokeWidth={width} color={color} strokeJoin="round" strokeCap="round" /> : null}
      {paths.low ? (
        <Path path={paths.low} style="stroke" strokeWidth={width} color={color} opacity={0.4}>
          <DashPathEffect intervals={[4, 4]} />
        </Path>
      ) : null}
    </>
  );
}

function Cursor({ cursor, n, width, height, color }: { cursor: SharedValue<number>; n: number; width: number; height: number; color: string }) {
  const p1 = useDerivedValue(() => vec(n <= 1 ? 0 : (cursor.get() / (n - 1)) * width, 0));
  const p2 = useDerivedValue(() => vec(n <= 1 ? 0 : (cursor.get() / (n - 1)) * width, height));
  return <Line p1={p1} p2={p2} color={color} strokeWidth={1.5} />;
}

/** The three time charts. Memoised: the readout changing (on release) or the cursor moving never re-renders them. */
const ReplayCharts = memo(function ReplayCharts({ charts, cursor, n }: { charts: Charts; cursor: SharedValue<number>; n: number }) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.xs }}>
      {charts.specs.map((s) => (
        <View key={s.key} style={{ gap: 2 }} testID={`replay-chart-${s.key}`}>
          <Text variant="caption" tone="text2">
            {s.title}
          </Text>
          <Canvas style={{ width: charts.width, height: CHART_H }}>
            <Rect x={0} y={0} width={charts.width} height={CHART_H} color={colors.surface2} />
            {charts.braking.map((b, i) => (
              <Rect key={i} x={b.x} y={0} width={b.w} height={CHART_H} color={colors.dangerSoft} />
            ))}
            {s.zeroY !== null ? <Line p1={vec(0, s.zeroY)} p2={vec(charts.width, s.zeroY)} color={colors.border} strokeWidth={1} /> : null}
            {charts.markers.map((k) => (
              <Line key={k.key} p1={vec(k.x, 0)} p2={vec(k.x, CHART_H)} color={k.key === 'apex' ? colors.text2 : colors.text3} strokeWidth={1} />
            ))}
            <Lines lines={s.lines} />
            <Cursor cursor={cursor} n={n} width={charts.width} height={CHART_H} color={colors.text} />
          </Canvas>
        </View>
      ))}
    </View>
  );
});

function GgDot({ cursor, model, size, gMax, color }: { cursor: SharedValue<number>; model: ReplayModel; size: number; gMax: number; color: string }) {
  const lat = model.latG;
  const lon = model.longG;
  const conf = model.conf;
  const n = model.n;
  const r = size / 2;
  const cx = useDerivedValue(() => {
    const i = Math.max(0, Math.min(n - 1, Math.round(cursor.get())));
    const a = lat[i];
    const b = lon[i];
    return a == null || b == null || conf[i] == null ? -100 : r + (a / gMax) * r;
  });
  const cy = useDerivedValue(() => {
    const i = Math.max(0, Math.min(n - 1, Math.round(cursor.get())));
    const a = lat[i];
    const b = lon[i];
    return a == null || b == null || conf[i] == null ? -100 : r - (b / gMax) * r;
  });
  return <Circle cx={cx} cy={cy} r={6} color={color} />;
}

/** g-g (friction-circle style) plot of the whole trace, with the peak "acceleration used" marked. */
const GgPlot = memo(function GgPlot({ model, size, cursor }: { model: ReplayModel; size: number; cursor: SharedValue<number> }) {
  const { colors } = useTheme();
  const gMax = useMemo(() => ggScale(model.latG, model.longG), [model]);
  const paths = useMemo(() => ggPaths(model.latG, model.longG, model.conf, size, gMax), [model, size, gMax]);
  const c = size / 2;
  const rings = [0.25, 0.5, 0.75, 1].filter((g) => g <= gMax);
  const peakI = model.peak.at === null ? null : Math.round(model.peak.at);
  const pa = peakI === null ? null : model.latG[peakI];
  const pb = peakI === null ? null : model.longG[peakI];
  return (
    <View style={{ alignItems: 'center', gap: 2 }} testID="replay-gg">
      <Text variant="caption" tone="text2">
        drive ↑
      </Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xxs }}>
        <Text variant="caption" tone="text2">
          L
        </Text>
        <Canvas style={{ width: size, height: size }}>
          <Rect x={0} y={0} width={size} height={size} color={colors.surface2} />
          {rings.map((g) => (
            <Circle key={g} cx={c} cy={c} r={(g / gMax) * c} style="stroke" strokeWidth={g === 0.5 || g === 1 ? 1.5 : 1} color={colors.border} />
          ))}
          <Line p1={vec(c, 0)} p2={vec(c, size)} color={colors.border} strokeWidth={1} />
          <Line p1={vec(0, c)} p2={vec(size, c)} color={colors.border} strokeWidth={1} />
          <PathPair paths={paths} color={colors.accent} width={2} />
          {pa != null && pb != null ? (
            <Circle cx={c + (pa / gMax) * c} cy={c - (pb / gMax) * c} r={7} style="stroke" strokeWidth={2.5} color={colors.warn} />
          ) : null}
          <GgDot cursor={cursor} model={model} size={size} gMax={gMax} color={colors.text} />
        </Canvas>
        <Text variant="caption" tone="text2">
          R
        </Text>
      </View>
      <Text variant="caption" tone="text2">
        braking ↓
      </Text>
      <Text variant="caption" tone="text3">
        Rings every 0.25 g up to {formatNumber(gMax, 2)} g, for scale only: they are not a grip limit.
      </Text>
    </View>
  );
});

function Readout({ model, selected }: { model: ReplayModel; selected: number }) {
  const r = readoutAt(model, selected);
  return (
    <View style={{ gap: 2 }} testID="replay-readout">
      <Text variant="label" weight="700">
        {r.time} · {r.confidence}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: space.md, rowGap: 2 }}>
        {r.cells.map((c) => (
          <Text key={c.label} variant="label" tone="text2" numeric>
            {c.label}: <Text variant="label">{c.text}</Text>
          </Text>
        ))}
      </View>
    </View>
  );
}

/**
 * A4 corner replay (CONTRACTS §5.5). Paths are memoised per trace and width; the scrub cursor and the replay run on
 * the UI thread (shared value), and React re-renders only when the rider releases the scrub or the replay ends
 * (to update the readout). Perf test: `cornerReplay.perf.test.tsx`.
 */
export function CornerReplay({
  trace,
  corner,
  units,
  leanMethod,
  bikeLeanMethod,
}: {
  trace: CornerTrace;
  corner: Pick<Corner, 'entry' | 'apex' | 'exit'>;
  units: Units;
  leanMethod: LeanMethod;
  bikeLeanMethod: BikeLeanMethod | null;
}) {
  const { colors } = useTheme();
  const model = useMemo(() => replayModel(trace, corner, { units, leanMethod, bikeLeanMethod }), [trace, corner, units, leanMethod, bikeLeanMethod]);
  const initial = model.peak.at ?? model.markers.find((k) => k.key === 'apex')?.at ?? 0;
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState(Math.round(initial));
  const cursor = useSharedValue(initial);
  const palette = useMemo(() => ({ accent: colors.accent, leanRight: colors.leanRight, leanLeft: colors.leanLeft, text2: colors.text2 }), [colors.accent, colors.leanRight, colors.leanLeft, colors.text2]);
  const charts = useMemo(() => (width > 0 ? buildCharts(model, width, palette) : null), [model, width, palette]);
  const n = model.n;
  const gesture = useMemo(() => {
    const last = Math.max(0, n - 1);
    const toIndex = (x: number) => {
      'worklet';
      return width <= 0 ? 0 : Math.max(0, Math.min(last, (x / width) * last));
    };
    const pan = Gesture.Pan()
      .withTestId('replay-scrub')
      .activeOffsetX([-8, 8])
      .failOffsetY([-14, 14])
      .onBegin((e) => {
        cancelAnimation(cursor);
        cursor.set(toIndex(e.x));
      })
      .onUpdate((e) => {
        cursor.set(toIndex(e.x));
      })
      .onFinalize(() => {
        scheduleOnRN(setSelected, Math.round(cursor.get()));
      });
    const tap = Gesture.Tap().onEnd((e) => {
      cancelAnimation(cursor);
      cursor.set(toIndex(e.x));
      scheduleOnRN(setSelected, Math.round(cursor.get()));
    });
    return Gesture.Exclusive(pan, tap);
  }, [cursor, n, width]);

  const play = () => {
    const last = Math.max(0, n - 1);
    cancelAnimation(cursor);
    cursor.set(0);
    cursor.set(
      withTiming(last, { duration: Math.max(500, model.durationS * 1000), easing: Easing.linear }, (finished) => {
        'worklet';
        if (finished === true) scheduleOnRN(setSelected, last);
      }),
    );
  };

  const onLayout = (e: LayoutChangeEvent) => {
    const w = Math.floor(e.nativeEvent.layout.width);
    if (w !== width) setWidth(w);
  };
  const ggSize = Math.max(120, Math.min(GG_MAX_SIZE, width - 40));

  return (
    <View style={{ gap: space.sm }} testID="corner-replay">
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm }}>
        <Text variant="label" tone="text2" style={{ flex: 1 }}>
          {formatRelTime(model.t0RelS)} to {formatRelTime(model.t0RelS + model.durationS)} around entry · every {formatNumber(model.dtS, 1)} s
        </Text>
        <ConfidenceBadge confidence={model.overall} />
      </View>
      <View onLayout={onLayout} style={{ alignSelf: 'stretch' }} testID="replay-layout">
        {charts ? (
          <GestureDetector gesture={gesture}>
            <View accessible accessibilityLabel="Corner replay charts. Drag across to move through the corner." accessibilityHint="The values below update when you let go.">
              <ReplayCharts charts={charts} cursor={cursor} n={n} />
            </View>
          </GestureDetector>
        ) : null}
      </View>
      <Text variant="caption" tone="text3">
        Shaded: braking. Lines: entry, apex (brighter), exit. Faded dashes: low confidence; gaps: no data
        {model.lowShare > 0 ? ` (${Math.round(model.lowShare * 100)} % of this trace is low confidence)` : ''}.
        {model.leanEstimated ? ' Bike lean is estimated from your effective lean (thin grey line) and the bike’s tyres.' : ''}
      </Text>
      <Readout model={model} selected={selected} />
      <Button label="Replay" icon="play" kind="secondary" onPress={play} testID="replay-play" />
      <View style={{ gap: space.xs }}>
        <Text variant="label" tone="text2" weight="700">
          g-g view (lateral vs longitudinal)
        </Text>
        {width > 0 ? <GgPlot model={model} size={ggSize} cursor={cursor} /> : null}
        <View style={{ gap: 2 }} testID="replay-peak">
          <Text variant="label" tone="text2">
            Acceleration used (peak, held 0.3 s){model.peak.at !== null ? ` · ${formatRelTime(model.t0RelS + model.peak.at * model.dtS)} from entry` : ''}
          </Text>
          <InlineMeasured d={model.peak.display} />
          <Text variant="caption" tone="text3">
            Braking and cornering combined. Your tyres’ grip on that surface is unknown, so this is the acceleration you used, not how close you were to
            the limit.
          </Text>
        </View>
      </View>
    </View>
  );
}
