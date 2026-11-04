/**
 * Feature A5 braking drills and A6 break/voice prompts (additive engine API, 2026-11-04; PHASE2_PLAN §1.2,
 * CONTRACTS §5.7, docs/research/engine.md §17). All accelerations are magnitudes in m/s² (≥ 0); offsets are seconds
 * from the ride start. The drill never reports a reaction time.
 */
import type { Confidence, MeasuredValue, Placement } from './contracts';

export type DrillPhonePosition = 'TROUSER_POCKET' | 'JACKET_POCKET' | 'BAG' | 'MOUNTED';

export interface BrakingDrillOptions {
  /** The speed the rider chose (m/s), ≤ 40 km/h; informational. */
  targetSpeedMps: number | null;
  /** Hard cap (m/s), at most 40 km/h (11.11 m/s); default 40 km/h. */
  speedCapMps?: number;
  phonePosition: DrillPhonePosition;
}

export type DrillExclusion = 'EXCEEDED_SPEED_CAP' | 'TOO_SLOW' | 'NOT_STRAIGHT' | 'DATA_GAP' | 'NO_FIRM_BRAKING';
export type DrillTimingHidden = 'PHONE_POSITION' | 'FORWARD_AXIS_NOT_LEARNT' | 'PLACEMENT_UNCERTAIN';

export interface BrakingDrillRep {
  index: number;
  onsetOffsetS: number;
  stopOffsetS: number;
  startSpeedMps: MeasuredValue;
  peakDecelMps2: MeasuredValue;
  /** Mean fully developed deceleration (UN ECE R78 definition, 0.8·v₀ → 0.1·v₀). */
  meanDecelMps2: MeasuredValue;
  stoppingDistanceM: MeasuredValue;
  stoppingTimeS: number;
  /** Brake onset → 90 % of the held deceleration; value null when timing is hidden. */
  buildUpS: MeasuredValue;
  buildUpBelowResolution: boolean;
  onsetJerkMps3: MeasuredValue;
  timingHidden: DrillTimingHidden | null;
  imuShare: number;
  runUpMaxSpeedMps: number;
  placement: Placement;
}

export interface DrillExcludedStop {
  stopOffsetS: number;
  onsetOffsetS: number | null;
  reason: DrillExclusion;
  runUpMaxSpeedMps: number;
}

export interface DrillSpread {
  mean: number;
  min: number;
  max: number;
  spreadSd: number;
  measurementSd: number;
  cvPct: number;
  withinMeasurementNoise: boolean;
  repCount: number;
  confidence: Confidence;
}

export interface BrakingDrillResult {
  schemaVersion: 1;
  rideId: string;
  coreVersion: string;
  options: { targetSpeedMps: number | null; speedCapMps: number; phonePosition: DrillPhonePosition };
  reps: BrakingDrillRep[];
  excluded: DrillExcludedStop[];
  /** The bike went above the cap at some point: the app discards the session. */
  overSpeedCap: boolean;
  maxSpeedMps: number | null;
  consistency: { peakDecelMps2: DrillSpread | null; meanDecelMps2: DrillSpread | null; buildUpS: DrillSpread | null } | null;
}

export type VoiceMode = 'SPEECH' | 'SOUND_ONLY';

/** What the engine uses for break reminders and spoken prompts (flags already applied by the app). */
export interface VoiceSettings {
  breakReminderEnabled: boolean;
  /** 60–180 minutes. */
  breakIntervalMin: number;
  voiceEnabled: boolean;
  voiceMode: VoiceMode;
  /** 0 (off), 15, 30 or 60 minutes of riding. */
  summaryEveryMin: 0 | 15 | 30 | 60;
  units: 'metric' | 'imperial';
}

/** SPOKEN, NOTIFIED (sound-only mode), or why speech was not used. */
export type VoiceTestOutcome = 'SPOKEN' | 'NOTIFIED' | 'SILENT_MODE' | 'DO_NOT_DISTURB' | 'IN_CALL' | 'FOCUS_DENIED' | 'TTS_UNAVAILABLE';

export interface DrillVoiceEngineApi {
  /** Replays a finished drill ride (read-only) and measures each straight-line stop (core `BrakingDrill`). */
  analyzeBrakingDrill(rideId: string, options: BrakingDrillOptions): Promise<BrakingDrillResult>;
  /** Stores the settings for the engine; a running ride picks them up within 30 s. Rejects INVALID_ARGUMENT. */
  setVoiceSettings(settings: VoiceSettings): Promise<VoiceSettings>;
  getVoiceSettings(): Promise<VoiceSettings>;
  /** Plays one break prompt now with these settings (the same checks and audio focus as during a ride). */
  testVoicePrompt(settings: VoiceSettings): Promise<{ outcome: VoiceTestOutcome }>;
}
