import * as Brightness from 'expo-brightness';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useFocusEffect, useRouter } from 'expo-router';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { gnssWord, leanWaitingText, liveLayout, liveLeanNote, liveLeanView, shouldKeepAwake, sunlightActive } from '@/analysis/live';
import { PLACEMENT_LABELS, warningText } from '@/analysis/dataQuality';
import { useSettings } from '@/data/hooks';
import { HoldButton } from '@/design/components/HoldButton';
import { Icon } from '@/design/components/Icon';
import { Button } from '@/design/components/Button';
import { Text } from '@/design/components/Text';
import { ThemeProvider, useTheme } from '@/design/theme';
import { holdMs, radius, space, touch } from '@/design/tokens';
import { haptic } from '@/design/haptics';
import { useLiveStore } from '@/engine/liveStore';
import { engineErrorCode, type LiveMetrics } from '@/engine/types';
import { confidenceGlyph, confidenceShort, minConfidence } from '@/format/confidence';
import { formatClock } from '@/format/time';
import { formatDistance, formatG, formatLean, formatLeanMagnitude, formatSpeed, G0, speedUnit, type Units } from '@/format/units';
import { useServices } from '@/services/ServicesProvider';

import { ObdLiveStrip } from '@/features/obd/ObdLiveStrip';

import { GBall } from './GBall';
import { LeanArc } from './LeanArc';
import { useLive } from './useLiveValue';

const KEEP_AWAKE_TAG = 'ride-live';

/**
 * LIVE RIDE (PHASE2_PLAN §3.3, research §7.4): read-only at a glance, big numbers, no scrolling. Every control is
 * hold-to-act. Back returns Home and the ride continues in the engine.
 */
export default function LiveRideScreen() {
  const { bridge, rideService, engine } = useServices();
  const router = useRouter();
  const settings = useSettings().data;
  const activeRide = useLiveStore((s) => s.activeRide);
  const engineState = useLiveStore((s) => s.engineState);
  const lastFinished = useLiveStore((s) => s.lastFinishedRideId);
  const placement = useLive((m) => m?.placement ?? null);
  const [sunToggle, setSunToggle] = useState<boolean | null>(null);
  const [keepOnToggle, setKeepOnToggle] = useState<boolean | null>(null);
  const [brightness, setBrightness] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [checked, setChecked] = useState(false);

  // Live metrics flow only while this screen is focused and the app is in the foreground.
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      void bridge.refreshActiveRide().finally(() => setChecked(true));
      let release: (() => void) | null = AppState.currentState !== 'background' ? bridge.subscribeLive() : null;
      const sub = AppState.addEventListener('change', (s) => {
        if (s === 'active' && !release) release = bridge.subscribeLive();
        if (s !== 'active' && release) {
          release();
          release = null;
        }
      });
      void ScreenOrientation.unlockAsync().catch(() => undefined);
      return () => {
        setFocused(false);
        sub.remove();
        release?.();
        void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => undefined);
      };
    }, [bridge]),
  );

  const declared = settings?.defaultPlacement ?? 'BODY';
  const keepAwake = keepOnToggle ?? shouldKeepAwake(settings?.keepScreenOnDuringRide ?? 'byPlacement', placement, declared);
  useEffect(() => {
    if (!focused || !keepAwake) return;
    void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
    return () => {
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    };
  }, [focused, keepAwake]);

  const { appTheme } = useTheme();
  const sunMode = settings?.sunlightMode ?? 'off';
  useEffect(() => {
    if (!focused || sunMode !== 'auto') return;
    const read = () => void Brightness.getBrightnessAsync().then(setBrightness, () => setBrightness(null));
    read();
    const t = setInterval(read, 10_000);
    return () => clearInterval(t);
  }, [focused, sunMode]);
  const sunny = sunlightActive(sunMode, brightness, sunToggle);
  const scheme = sunny ? (settings?.sunlightVariant === 'light' ? 'sunLight' : 'sunDark') : appTheme;

  const paused = engineState === 'PAUSED';

  const onStop = async () => {
    setStopping(true);
    setError(null);
    try {
      const { rideId } = await rideService.stopRide();
      haptic('heavy');
      router.replace({ pathname: '/ride/[rideId]', params: { rideId, reveal: '1' } });
    } catch (e) {
      // The result is still in the engine's outbox and is saved on the next sync.
      setError(engineErrorCode(e) === 'NOT_RECORDING' ? 'No ride is recording.' : `Could not finish the ride: ${e instanceof Error ? e.message : String(e)}`);
      setStopping(false);
    }
  };

  const onPauseResume = async () => {
    try {
      if (paused) await engine().resumeRide();
      else await engine().pauseRide();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (!activeRide && !stopping) {
    if (!checked) return <ThemeProvider scheme={appTheme}>{null}</ThemeProvider>;
    return (
      <ThemeProvider scheme={appTheme}>
        <NoRide
          error={error}
          finishedRideId={lastFinished}
          onHome={() => router.replace('/')}
          onSummary={(rideId) => router.replace({ pathname: '/ride/[rideId]', params: { rideId } })}
        />
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider scheme={scheme}>
      <LiveBody
        units={settings?.units ?? 'metric'}
        layout={liveLayout(placement, declared)}
        paused={paused}
        stopping={stopping}
        error={error}
        sunny={sunny}
        keepAwake={keepAwake}
        onToggleSun={() => setSunToggle(!sunny)}
        onToggleKeepAwake={() => setKeepOnToggle(!keepAwake)}
        onPauseResume={() => void onPauseResume()}
        onStop={() => void onStop()}
        onBack={() => router.back()}
      />
    </ThemeProvider>
  );
}

/**
 * No ride is recording. When the engine ended the ride itself (low storage, an engine error) or a stop's save failed
 * after the engine had already stopped, say so and offer the saved ride, instead of "No ride in progress" alone
 * (audit R2). The error from a failed stop stays visible.
 */
function NoRide({ onHome, onSummary, error, finishedRideId }: { onHome: () => void; onSummary: (rideId: string) => void; error: string | null; finishedRideId: string | null }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: space.lg, paddingTop: insets.top + space.xl, gap: space.md }} testID="live-no-ride">
      <Text variant="title">{finishedRideId ? 'The ride has ended' : 'No ride in progress'}</Text>
      {error ? (
        <Text tone="danger" testID="live-no-ride-error">
          {error}
        </Text>
      ) : null}
      <Text tone="text2">
        {finishedRideId
          ? 'The recording stopped and the ride was saved.'
          : 'Start a ride from the Garage. If a ride was interrupted, the Garage shows it under “Unfinished ride”.'}
      </Text>
      {finishedRideId ? <Button label="Open the ride summary" onPress={() => onSummary(finishedRideId)} testID="live-open-summary" /> : null}
      <Button label="Go to Garage" kind={finishedRideId ? 'secondary' : 'primary'} onPress={onHome} />
    </View>
  );
}

function LiveBody(props: {
  units: Units;
  layout: 'pocket' | 'mounted';
  paused: boolean;
  stopping: boolean;
  error: string | null;
  sunny: boolean;
  keepAwake: boolean;
  onToggleSun: () => void;
  onToggleKeepAwake: () => void;
  onPauseResume: () => void;
  onStop: () => void;
  onBack: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const warnings = useLiveStore((s) => s.warnings);
  const top = warnings[0];
  const gaugeWidth = landscape ? Math.min(width / 2 - space.lg * 2, 360) : Math.min(width - space.lg * 2, 380);

  const arcHeight = Math.round(Math.min(gaugeWidth * 0.42, height * (landscape ? 0.32 : 0.17)));
  const gSize = landscape ? 80 : Math.round(Math.min(96, height * 0.1));
  const mounted = props.layout === 'mounted';
  const dashboard = mounted ? (
    <View style={{ gap: space.sm, alignItems: 'center' }}>
      <SpeedBlock units={props.units} hero />
      <LeanBlock width={gaugeWidth} arcHeight={arcHeight} units={props.units} />
    </View>
  ) : (
    <View style={{ gap: space.sm, alignItems: 'center' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xl }}>
        <SpeedBlock units={props.units} hero={false} />
        <GBlock size={gSize} />
      </View>
      <LeanBlock width={gaugeWidth} arcHeight={arcHeight} units={props.units} />
    </View>
  );
  const health = mounted ? (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.lg }}>
      <GBlock size={gSize} />
      <HealthBlock units={props.units} large={false} stacked />
    </View>
  ) : (
    <HealthBlock units={props.units} large stacked={false} />
  );

  return (
    <View testID="live-screen" style={{ flex: 1, backgroundColor: colors.bg, paddingTop: insets.top, paddingBottom: insets.bottom + space.sm, paddingHorizontal: space.md }}>
      <StatusBar style={colors.statusBar} />
      <StatusRow paused={props.paused} onBack={props.onBack} />
      {top ? (
        <View
          accessibilityRole="alert"
          style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: 48, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: 2, borderColor: top.severity === 'critical' ? colors.danger : colors.warn, backgroundColor: colors.surface1 }}
        >
          <Icon name="alert" tone={top.severity === 'critical' ? 'danger' : 'warn'} />
          <Text variant="body" weight="700" numberOfLines={1} style={{ flex: 1 }}>
            {warningText(top)}
          </Text>
          {warnings.length > 1 ? (
            <Text variant="label" tone="text2">
              +{warnings.length - 1}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={{ flex: 1, flexDirection: landscape ? 'row' : 'column', justifyContent: 'space-evenly', alignItems: 'center', gap: space.md }}>
        {props.layout === 'pocket' ? (
          <>
            {health}
            {dashboard}
          </>
        ) : (
          <>
            {dashboard}
            {health}
          </>
        )}
      </View>

      <ObdLiveStrip />
      {props.error ? (
        <Text variant="body" tone="danger" center style={{ marginBottom: space.xs }}>
          {props.error}
        </Text>
      ) : null}

      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: 'row', gap: space.sm }}>
          <ToggleButton icon="white-balance-sunny" label="Sunlight" on={props.sunny} onPress={props.onToggleSun} testID="toggle-sunlight" />
          <ToggleButton icon="cellphone-screenshot" label="Screen on" on={props.keepAwake} onPress={props.onToggleKeepAwake} testID="toggle-keep-awake" />
          <View style={{ flex: 1.3 }}>
            <HoldButton
              label={props.paused ? 'Resume' : 'Pause'}
              holdingLabel="Hold…"
              icon={props.paused ? 'play' : 'pause'}
              kind="secondary"
              durationMs={holdMs.pause}
              onComplete={props.onPauseResume}
              disabled={props.stopping}
              testID="hold-pause"
            />
          </View>
        </View>
        {props.stopping ? (
          <View style={{ minHeight: touch.ride, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm }}>
            <ActivityIndicator color={colors.accent} />
            <Text variant="headline">Analysing ride…</Text>
          </View>
        ) : (
          <HoldButton label="Hold to stop" holdingLabel="Keep holding…" icon="stop" kind="danger" durationMs={holdMs.stop} onComplete={props.onStop} testID="hold-stop" />
        )}
      </View>
    </View>
  );
}

function ToggleButton({ icon, label, on, onPress, testID }: { icon: 'white-balance-sunny' | 'cellphone-screenshot'; label: string; on: boolean; onPress: () => void; testID: string }) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: on }}
      testID={testID}
      style={{ flex: 1, minHeight: touch.ride, borderRadius: radius.md, borderWidth: 2, borderColor: on ? colors.accent : colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface1 }}
    >
      <Icon name={icon} tone={on ? 'accent' : 'text2'} />
      <Text variant="label" tone={on ? 'accent' : 'text2'}>
        {label}
      </Text>
    </Pressable>
  );
}

function StatusRow({ paused, onBack }: { paused: boolean; onBack: () => void }) {
  const { colors } = useTheme();
  // Selectors return what is drawn (formatted text), so a tick that changes nothing visible re-renders nothing (audit P2).
  const [clock, gWord, gTone, accM, placement] = useLive((m) => {
    const w = gnssWord(m?.gnss);
    const acc = m?.gnss.hAccM;
    return [formatClock(m?.elapsedS ?? null), w.word, w.tone, acc != null && w.word !== 'NO FIX' ? Math.round(acc) : null, m?.placement ?? null] as const;
  });
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 48 }}>
      <Pressable onPress={onBack} accessibilityRole="button" accessibilityLabel="Back to the Garage, the ride keeps recording" hitSlop={12} style={{ minWidth: 48, minHeight: 48, justifyContent: 'center' }}>
        <Icon name="chevron-down" size={28} />
      </Pressable>
      <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: paused ? colors.warn : colors.danger }} />
      <Text variant="headline" weight="700" numeric accessibilityLabel={`${paused ? 'Paused' : 'Recording'}, ride time ${clock}`}>
        {paused ? 'PAUSED' : 'REC'} {clock}
      </Text>
      <View style={{ flex: 1 }} />
      <Text variant="label" weight="700" tone={gTone} accessibilityLabel={`GPS ${gWord}`}>
        GPS {gWord}
        {accM !== null ? ` ${accM} m` : ''}
      </Text>
      {placement ? (
        <Text variant="label" tone="text2">
          {PLACEMENT_LABELS[placement].toUpperCase()}
        </Text>
      ) : null}
    </View>
  );
}

function SpeedBlock({ units, hero }: { units: Units; hero: boolean }) {
  const [value, conf] = useLive((m) => [formatSpeed(m?.speedMps.value ?? null, units).value, m?.speedMps.confidence ?? null] as const);
  const f = { value, unit: speedUnit(units) };
  const text = conf === 'medium' ? `≈${f.value}` : f.value;
  return (
    <View style={{ alignItems: 'center' }} accessible accessibilityLabel={`Speed ${f.value} ${units === 'metric' ? 'kilometres per hour' : 'miles per hour'}, ${conf ?? 'no'} confidence`}>
      <Text variant={hero ? 'liveHero' : 'liveMedium'} tone={conf === 'low' || conf === null ? 'text3' : 'text'} numeric testID="live-speed">
        {text}
      </Text>
      <Text variant="body" tone="text2">
        {f.unit}
        {conf === 'low' ? ' · rough' : ''}
      </Text>
    </View>
  );
}

function LeanBlock({ width, arcHeight, units }: { width: number; arcHeight: number; units: Units }) {
  // Whole degrees, as drawn: a sub-degree change does not re-render the block (the dial moves on the UI thread).
  const [curValue, curSide, leanConf, maxL, maxLConf, maxR, maxRConf, note] = useLive((m) => {
    const v = liveLeanView(m);
    const c = formatLean(v.cur.value);
    const mag = (x: number | null) => (x === null ? null : formatLeanMagnitude(x));
    return [v.cur.value === null ? null : c.value, c.side, v.cur.confidence, mag(v.maxL.value), v.maxL.confidence, mag(v.maxR.value), v.maxR.confidence, liveLeanNote(v)] as const;
  });
  const lean = curValue;
  const cur = { value: curValue ?? '—', side: curSide };
  const waiting = useLive((m) => leanWaitingText(m, units));
  return (
    <View style={{ alignItems: 'center', width }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', width }}>
        <View accessible accessibilityLabel={`Max lean left ${maxL ?? '—'}, ${confidenceShort(maxLConf)}`}>
          <Text variant="tag" tone="text2">
            Max L
          </Text>
          <Text variant="liveMedium" numeric tone={maxLConf === 'low' || maxLConf === null ? 'text3' : 'text'}>
            {maxL === null ? '—' : `${maxLConf === 'medium' ? '≈' : ''}${maxL}`}
          </Text>
          <Text variant="label" tone="text2">
            {confidenceGlyph(maxLConf)} {confidenceShort(maxLConf)}
          </Text>
        </View>
        <View style={{ alignItems: 'center' }} accessible accessibilityLabel={lean === null ? 'Lean not available at this speed' : `Lean ${cur.value} ${cur.side === 'L' ? 'left' : cur.side === 'R' ? 'right' : 'upright'}`}>
          <Text variant="liveLarge" numeric tone={leanConf === 'low' ? 'text3' : 'text'} testID="live-lean">
            {lean === null ? '—' : `${cur.side ?? ''}${leanConf === 'medium' ? '≈' : ''}${cur.value}`}
          </Text>
        </View>
        <View style={{ alignItems: 'flex-end' }} accessible accessibilityLabel={`Max lean right ${maxR ?? '—'}, ${confidenceShort(maxRConf)}`}>
          <Text variant="tag" tone="text2">
            Max R
          </Text>
          <Text variant="liveMedium" numeric tone={maxRConf === 'low' || maxRConf === null ? 'text3' : 'text'}>
            {maxR === null ? '—' : `${maxRConf === 'medium' ? '≈' : ''}${maxR}`}
          </Text>
          <Text variant="label" tone="text2">
            {confidenceGlyph(maxRConf)} {confidenceShort(maxRConf)}
          </Text>
        </View>
      </View>
      <View style={{ opacity: waiting ? 0.35 : 1 }}>
        <LeanArc width={width} height={arcHeight} />
      </View>
      {/* Fixed-height line: either why the dial is idle, or what the number means. */}
      <Text variant="label" tone={waiting ? 'accent' : 'text2'} weight={waiting ? '700' : '400'} numberOfLines={1} testID="live-lean-note">
        {waiting ?? `${note}${leanConf ? ` · ${confidenceShort(leanConf)}` : ''}`}
      </Text>
      <PhaseStrip width={width} />
    </View>
  );
}

const PHASES = [
  { key: 'STRAIGHT', label: 'Straight' },
  { key: 'ENTRY', label: 'Entry' },
  { key: 'APEX', label: 'Apex' },
  { key: 'EXIT', label: 'Exit' },
] as const;

/** Four fixed segments (TFT style): where you are in the current corner. Fixed slots, so nothing ever shifts. */
function PhaseStrip({ width }: { width: number }) {
  const { colors } = useTheme();
  const phase = useLive((m) => (m?.corner ? m.corner.phase : m?.motion === 'MOVING' ? 'STRAIGHT' : null));
  return (
    <View style={{ flexDirection: 'row', gap: 6, width, marginTop: space.xs, paddingHorizontal: 4 }} accessible accessibilityLabel={phase ? `Corner phase: ${phase.toLowerCase()}` : 'Stopped'} testID="live-phase">
      {PHASES.map((p) => {
        const on = p.key === phase;
        return (
          <View
            key={p.key}
            style={{ flex: 1, height: 28, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.accent : 'transparent', transform: [{ skewX: '-12deg' }] }}
          >
            <Text variant="tag" tone={on ? 'onAccent' : 'text3'} style={{ fontSize: 9, lineHeight: 12, transform: [{ skewX: '12deg' }] }}>
              {p.label}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

const combinedG = (m: LiveMetrics | null): number | null => {
  const a = m?.longAccelMps2.value;
  const b = m?.latAccelMps2.value;
  if (a == null || b == null) return null;
  return Math.hypot(a, b);
};

function GBlock({ size }: { size: number }) {
  const [gValue, braking, gConf] = useLive((m) => {
    const c = combinedG(m);
    return [c === null ? null : formatG(c).value, m?.braking.active ?? false, minConfidence([m?.longAccelMps2.confidence, m?.latAccelMps2.confidence])] as const;
  });
  const g = gValue;
  const f = { value: gValue ?? '—' };
  const gText = g === null || gConf === null ? '—' : `${gConf === 'medium' ? '≈' : ''}${f.value} g`;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
      <GBall size={size} braking={braking} />
      <View accessible accessibilityLabel={`Combined g force ${g === null ? 'not available' : f.value}${braking ? ', braking' : ''}, ${confidenceShort(gConf)}`}>
        <Text variant="liveMedium" numeric tone={gConf === 'low' || gConf === null ? 'text3' : braking ? 'danger' : 'text'}>
          {gText}
        </Text>
        <Text variant="label" tone="text2">
          {braking ? 'braking' : gConf === 'low' ? 'rough estimate' : `1 g = ${G0.toFixed(1)} m/s²`}
        </Text>
      </View>
    </View>
  );
}

function HealthBlock({ units, large, stacked }: { units: Units; large: boolean; stacked: boolean }) {
  const [distValue, distUnit, distConf, moving] = useLive((m) => {
    const v = m?.distanceM.value ?? null;
    const fd = formatDistance(v, units);
    return [v === null ? null : fd.value, fd.unit, m?.distanceM.confidence ?? null, formatClock(m?.movingTimeS ?? null)] as const;
  });
  const dist = distValue;
  const d = { value: distValue ?? '—', unit: distUnit };
  return (
    <View style={{ flexDirection: stacked ? 'column' : 'row', gap: stacked ? space.xs : space.xl, justifyContent: 'center' }}>
      <View accessible accessibilityLabel={dist === null ? 'Distance not available' : `Distance ${d.value} ${d.unit}, ${confidenceShort(distConf)}`}>
        <Text variant="tag" tone="text2">
          Distance
        </Text>
        <Text variant={large ? 'liveLarge' : 'liveMedium'} numeric tone={distConf === 'low' ? 'text3' : 'text'} testID="live-distance" numberOfLines={1} adjustsFontSizeToFit>
          {dist === null ? '—' : `${distConf === 'medium' ? '≈' : ''}${d.value}`}
          {dist === null ? null : (
            <Text variant="headline" tone="text2">
              {' '}
              {d.unit}
            </Text>
          )}
        </Text>
        {distConf === 'low' ? (
          <Text variant="label" tone="text3">
            rough estimate
          </Text>
        ) : null}
      </View>
      <View accessible accessibilityLabel={`Moving time ${moving}`}>
        <Text variant="tag" tone="text2">
          Moving
        </Text>
        <Text variant={large ? 'liveLarge' : 'liveMedium'} numeric numberOfLines={1} adjustsFontSizeToFit>
          {moving}
        </Text>
      </View>
    </View>
  );
}
