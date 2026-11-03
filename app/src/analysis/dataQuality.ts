import type { BrakingPattern, Corner, DataQualityNote, MeasuredValue, Placement, RideSummary, UnfinishedRide, WarningCode, WarningEvent, WarningSeverity } from '@/engine/types';
import { formatDurationWords } from '@/format/time';
import { toDeg } from '@/format/units';

/** Plain sentences for core's closed set of `dataQuality.notes` (plan §3.4 rule 8: the honesty mechanism). */
export const NOTE_TEXT: Record<DataQualityNote, string> = {
  GNSS_GAP_TUNNEL: 'GPS dropped out for a while (tunnel, flyover or dense buildings); distance there was estimated.',
  PLACEMENT_CHANGED: 'The phone moved between places during the ride, so some values were re-estimated.',
  LOW_IMU_RATE: 'The motion sensors delivered fewer readings than expected, so lean and g-force are less precise.',
  SERVICE_RESTART: 'The system interrupted the recording at least once; the gap is excluded from the analysis.',
  NO_GYRO: 'This phone has no gyroscope, so lean and cornering could not be measured.',
  NO_ACCEL: 'No accelerometer data was recorded, so braking and g-force are missing.',
  NO_GNSS: 'No GPS fix was recorded, so there is no route, distance or speed.',
  IMU_SATURATION: 'Very strong vibration or knocks exceeded the sensor range at times.',
  DISTANCE_SOURCE_DISAGREE: 'GPS and motion sensors disagreed on distance; the more reliable source was used.',
  GNSS_SPEED_LAG_ESTIMATED: 'The GPS speed delay of this phone was estimated and corrected.',
  BARO_DYNAMIC_PRESSURE: 'Wind pressure affected the barometer, so elevation relies more on GPS.',
  LOW_SPEED_LEAN_SUPPRESSED: 'Lean is not shown at walking speeds, where it cannot be measured reliably.',
  LATE_SAMPLES_DROPPED: 'A few late sensor readings were discarded.',
  GNSS_OUTLIERS_REJECTED: 'Some implausible GPS positions were ignored.',
  MOCK_LOCATION: 'A mock-location app supplied the position, so every value is marked low confidence.',
  BODY_MOTION_YAW_SUPPRESSED: 'Body movement (not the bike turning) was filtered out of the corner detection.',
  IMPLAUSIBLE_TIMESTAMPS_DROPPED: 'Some sensor readings with impossible timestamps were discarded.',
};

export function noteText(note: string): string {
  return (NOTE_TEXT as Record<string, string | undefined>)[note] ?? `Data note: ${note.toLowerCase().replace(/_/g, ' ')}.`;
}

export const PLACEMENT_LABELS: Record<Placement, string> = {
  BODY: 'Pocket',
  MOUNTED: 'Mounted',
  BAG: 'Bag',
  UNKNOWN: 'Unknown',
};

export function leanMethodLabel(method: RideSummary['lean']['method']): string {
  return method === 'KINEMATIC' ? 'effective lean (bike + rider)' : 'bike lean';
}

/**
 * A ride's max lean as shown to the rider (CONTRACTS §3.3 v1.8): bike (chassis) lean when the result carries it —
 * the number riders compare with TFTs and track data — otherwise effective lean (results from older cores).
 */
export function rideLeanView(lean: RideSummary['lean']): {
  bike: boolean;
  maxLeftRad: MeasuredValue;
  maxRightRad: MeasuredValue;
  /** What the number is, for labels: "bike lean" or "effective lean". */
  noun: string;
  caption: string;
} {
  const b = lean.bike;
  if (b) {
    const measured = b.method === 'MEASURED';
    const eff = [lean.maxLeftRad.value, lean.maxRightRad.value].every((v) => v != null)
      ? ` Effective lean (you and the bike together): ${Math.round(toDeg(lean.maxLeftRad.value ?? 0))}° left, ${Math.round(toDeg(lean.maxRightRad.value ?? 0))}° right.`
      : '';
    return {
      bike: true,
      maxLeftRad: b.maxLeftRad,
      maxRightRad: b.maxRightRad,
      noun: 'bike lean',
      caption: measured
        ? 'Bike lean, measured by the phone on its rigid mount.'
        : `Bike lean, estimated from how hard you turned plus your bike's tyres; ± shows the uncertainty.${eff}`,
    };
  }
  return {
    bike: false,
    maxLeftRad: lean.maxLeftRad,
    maxRightRad: lean.maxRightRad,
    noun: lean.method === 'KINEMATIC' ? 'effective lean' : 'bike lean',
    caption:
      lean.method === 'KINEMATIC'
        ? 'Lean is the effective lean (bike + rider) — the tilt of you and the bike together; the bike itself leans a few degrees more.'
        : 'Lean is the bike lean.',
  };
}

/** A corner's max lean as shown: bike lean when present (v1.8), else effective lean. */
export function cornerMaxLean(c: Pick<Corner, 'maxLeanRad' | 'maxBikeLeanRad'>): { mv: MeasuredValue; bike: boolean } {
  return c.maxBikeLeanRad ? { mv: c.maxBikeLeanRad, bike: true } : { mv: c.maxLeanRad, bike: false };
}

export const BRAKING_PATTERN_TEXT: Record<BrakingPattern, { label: string; explain: string }> = {
  NONE: { label: 'No braking', explain: 'You rode this corner without braking — good anticipation or a gentle bend.' },
  BEFORE_TURN_IN: { label: 'Before turn-in', explain: 'You finished braking before turning in, so the bike was settled for the corner.' },
  TRAIL_BRAKING: { label: 'Trail braking', explain: 'You eased off the brakes while turning in and released them by the apex.' },
  MID_CORNER: { label: 'Mid-corner', explain: 'You started braking inside the corner. Setting your speed earlier keeps the bike more stable.' },
};

export interface DataQualityView {
  rows: { label: string; value: string; tone: 'ok' | 'warn' | 'neutral' }[];
  sentences: string[];
}

export function dataQualityView(s: RideSummary): DataQualityView {
  const dq = s.dataQuality;
  const shares = Object.entries(s.placement.sharesByPlacement)
    .filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] >= 0.05)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${PLACEMENT_LABELS[k as Placement]} ${Math.round(v * 100)} %`)
    .join(' · ');
  const rateOk = dq.accelRateHz >= 150 && dq.gyroRateHz >= 150;
  const rows: DataQualityView['rows'] = [
    { label: 'Phone placement', value: shares || PLACEMENT_LABELS[s.placement.dominant], tone: 'neutral' },
    { label: 'Motion sensors', value: `${Math.round(dq.accelRateHz)} / ${Math.round(dq.gyroRateHz)} Hz`, tone: rateOk ? 'ok' : 'warn' },
    {
      label: 'GPS gaps',
      value: dq.gnssGapCount === 0 ? 'None' : `${dq.gnssGapCount} · ${formatDurationWords(dq.gnssGapS)}`,
      tone: dq.gnssGapS > 60 ? 'warn' : 'ok',
    },
    { label: 'Sensor gaps', value: dq.imuGapS < 0.05 ? 'None' : dq.imuGapS < 60 ? `${dq.imuGapS.toFixed(1)} s` : formatDurationWords(dq.imuGapS), tone: dq.imuGapS < 0.5 ? 'ok' : 'warn' },
    {
      label: 'Recording interruptions',
      value: dq.serviceRestarts === 0 ? 'None' : String(dq.serviceRestarts),
      tone: dq.serviceRestarts === 0 ? 'ok' : 'warn',
    },
    { label: 'Barometer', value: dq.baroAvailable ? 'Used' : 'Not available', tone: 'neutral' },
  ];
  const sentences = dq.notes.map(noteText);
  if (dq.mockLocation && !dq.notes.includes('MOCK_LOCATION')) sentences.push(NOTE_TEXT.MOCK_LOCATION);
  return { rows, sentences };
}

export const WARNING_TEXT: Record<WarningCode, string> = {
  gnss_lost: 'GPS signal lost',
  gnss_regained: 'GPS signal back',
  imu_gap: 'Motion sensors paused',
  low_sensor_rate: 'Motion sensors slowed down',
  killed_and_recovered: 'Recording was interrupted and has resumed',
  recording_interrupted: 'Recording interrupted — tap to resume',
  low_battery: 'Battery low',
  power_save_on: 'Battery saver turned on',
  location_disabled: 'Location is switched off',
  permission_revoked: 'Location permission was removed',
  low_storage: 'Storage almost full',
  thermal: 'Phone is very hot',
  mock_location: 'Mock location detected',
  write_failed: 'Could not save sensor data',
};

/** Codes that clear an earlier warning rather than raising one. */
const CLEARS: Partial<Record<WarningCode, WarningCode>> = { gnss_regained: 'gnss_lost' };

const SEVERITY_RANK: Record<WarningSeverity, number> = { info: 0, warn: 1, critical: 2 };

/** Applies a warning edge to the active set (most severe first, one banner row on the live screen). */
export function applyWarning(active: readonly WarningEvent[], w: WarningEvent): WarningEvent[] {
  const cleared = CLEARS[w.code];
  let next = active.filter((a) => a.code !== w.code && a.code !== cleared);
  if (!cleared && w.code !== 'killed_and_recovered') next = [...next, w];
  if (w.code === 'killed_and_recovered') next = [...next, { ...w, severity: 'info' }];
  return next.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.atUtcMs - a.atUtcMs);
}

export function warningText(w: WarningEvent): string {
  // A newer engine can send a code this build does not know (release builds pass unknown values through): never an
  // empty banner (audit R3).
  const base = (WARNING_TEXT as Record<string, string | undefined>)[w.code] ?? `Recording warning: ${(w.code as string).toLowerCase().replace(/_/g, ' ')}`;
  if (w.code === 'low_battery' && typeof w.details.pct === 'number') return `${base} (${Math.round(w.details.pct)} %)`;
  if ((w.code === 'gnss_lost' || w.code === 'killed_and_recovered') && typeof w.details.gapS === 'number') {
    return `${base} · gap ${formatDurationWords(w.details.gapS)}`;
  }
  return base;
}

export function unfinishedReasonText(u: UnfinishedRide): string {
  switch (u.reason) {
    case 'PROCESS_DIED':
      return 'The phone stopped the recording in the background (battery optimisation or low memory).';
    case 'REBOOTED':
      return 'The phone restarted during the ride. The recorded part can still be analysed.';
    case 'RESTART_NOT_ALLOWED':
      return 'Android did not allow the recording to restart in the background.';
    default:
      return 'The recording ended unexpectedly.';
  }
}
