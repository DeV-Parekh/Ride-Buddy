import type { BrakingDrillRep, BrakingDrillResult, DrillPhonePosition, VoiceSettings } from '../DrillVoice.types';

/** A measured stop as core reports it (pocket, IMU-sourced, timing shown). */
export function sampleDrillRep(index: number, peakMps2: number, opts: Partial<BrakingDrillRep> = {}): BrakingDrillRep {
  const v0 = 8.3;
  const mean = peakMps2 * 0.93;
  return {
    index,
    onsetOffsetS: 120 + index * 30,
    stopOffsetS: 123 + index * 30,
    startSpeedMps: { value: v0, confidence: 'high', sd: 0.2 },
    peakDecelMps2: { value: peakMps2, confidence: 'medium', sd: 0.45 },
    meanDecelMps2: { value: mean, confidence: 'high', sd: 0.22 },
    stoppingDistanceM: { value: (v0 * v0) / (2 * mean) + 0.4, confidence: 'medium', sd: 0.9 },
    stoppingTimeS: v0 / mean,
    buildUpS: { value: 0.35, confidence: 'medium', sd: 0.06 },
    buildUpBelowResolution: false,
    onsetJerkMps3: { value: 7.5, confidence: 'low', sd: 1.6 },
    timingHidden: null,
    imuShare: 1,
    runUpMaxSpeedMps: 8.6,
    placement: 'BODY',
    ...opts,
  };
}

export function sampleBrakingDrillResult(
  rideId: string,
  peaks: number[] = [3.0, 3.4, 3.2, 3.6],
  position: DrillPhonePosition = 'TROUSER_POCKET',
): BrakingDrillResult {
  const reps = peaks.map((p, i) =>
    sampleDrillRep(
      i,
      p,
      position === 'JACKET_POCKET' || position === 'BAG'
        ? { timingHidden: 'PHONE_POSITION', buildUpS: { value: null, confidence: null, sd: null }, onsetJerkMps3: { value: null, confidence: null, sd: null } }
        : {},
    ),
  );
  const spread = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1));
    return {
      mean: m, min: Math.min(...xs), max: Math.max(...xs), spreadSd: sd, measurementSd: 0.3, cvPct: (100 * sd) / m,
      withinMeasurementNoise: sd <= 0.3, repCount: xs.length, confidence: xs.length >= 8 ? 'high' : xs.length >= 5 ? 'medium' : 'low',
    } as const;
  };
  return {
    schemaVersion: 1,
    rideId,
    coreVersion: '0.3.2',
    options: { targetSpeedMps: 30 / 3.6, speedCapMps: 40 / 3.6, phonePosition: position },
    reps,
    excluded: [],
    overSpeedCap: false,
    maxSpeedMps: 8.7,
    consistency: reps.length >= 3 ? { peakDecelMps2: spread(peaks), meanDecelMps2: spread(peaks.map((p) => p * 0.93)), buildUpS: null } : null,
  };
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  breakReminderEnabled: true,
  breakIntervalMin: 120,
  voiceEnabled: false,
  voiceMode: 'SPEECH',
  summaryEveryMin: 0,
  units: 'metric',
};
