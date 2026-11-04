/**
 * Crash alarm + SOS and the OBD live snapshot (2026-11-04, additive to PHASE2_PLAN §1.2; docs/research/engine.md
 * §15–§16). Re-exported from `RideEngine.types.ts`.
 */

/** One emergency contact. `phone`: digits with an optional leading `+`, 7–15 digits (the engine normalises it). */
export interface EmergencyContact {
  name: string;
  phone: string;
}

/**
 * What the engine keeps in `engine/sos.json` and reads when an alarm expires (JS may be dead by then).
 * `consentGranted` is ARCHITECTURE §6 consent (d): without it a ride is never armed and nothing is sent.
 */
export interface EmergencyContactsConfig {
  contacts: EmergencyContact[];
  /** Name used in the SMS ("Dev"); null = "A Ride Buddy rider". Non-ASCII letters are sent as "?". */
  riderName: string | null;
  consentGranted: boolean;
  consentNoticeVersion: string | null;
  /** Set by the engine when it stores the config. */
  updatedAtUtcMs?: number | undefined;
}

export type CrashAlarmPhase = 'IDLE' | 'COUNTDOWN' | 'SENDING' | 'SENT' | 'COMPOSER' | 'CANCELLED' | 'TEST_DONE';
export type CrashAlarmEndReason = 'USER_OK' | 'RIDING_RESUMED' | 'RIDE_STOPPED' | 'FLAG_OFF' | 'TEST_COMPLETE' | 'SILENCED';

/** The alarm's state (`onCrashAlarm` event, `getCrashAlarmStatus().alarm`, `testCrashAlarm()`). */
export interface CrashAlarmState {
  phase: CrashAlarmPhase;
  cause: 'CRASH' | 'TEST' | null;
  /** Whole seconds left in the countdown; null outside COUNTDOWN. */
  remainingS: number | null;
  countdownS: number;
  startedAtUtcMs: number | null;
  endedAtUtcMs: number | null;
  endReason: CrashAlarmEndReason | null;
  /** Numbers the network accepted the SOS for (delivery is not confirmed). */
  sentTo: number;
  failed: number;
  /** Contacts the SOS was / would be addressed to. */
  recipients: number;
  /** The SOS text that was sent, or (test) would have been sent. */
  message: string | null;
  /** Crash detection is armed for the current ride (flag on at start + consent). */
  armed: boolean;
  rideId: string | null;
}

/** What the phone allows, for the Emergency screen's checklist. */
export interface CrashAlarmSetup {
  smsPermission: 'granted' | 'denied' | 'blocked' | 'undetermined';
  /** The phone can send SMS at all (telephony messaging feature). */
  telephony: boolean;
  /** Android 14+: may show the alarm over the lock screen (`canUseFullScreenIntent`); always true below 14. */
  fullScreenIntent: boolean;
  notifications: boolean;
  alarmChannelEnabled: boolean;
  /** Alarm stream volume (0 = the alarm is silent). */
  alarmVolume: number | null;
  alarmVolumeMax: number | null;
  sdkInt: number;
  contacts: number;
  consentGranted: boolean;
  /** The engine's copy of the `crash_detection` flag. */
  crashDetectionFlag: boolean;
}

export interface CrashAlarmStatus {
  setup: CrashAlarmSetup;
  /** null when the engine process is not running (no ride, no test). */
  alarm: CrashAlarmState | null;
}

export type CrashAlarmSettingsTarget = 'FULL_SCREEN_INTENT' | 'ALARM_CHANNEL' | 'APP_DETAILS';

/**
 * The newest OBD values outside (or during) a ride (`obdGetLive`). Field names are CONTRACTS §4 `ObdLive`; every value
 * is null when the bike does not report it or the last reading is older than 10 s. `supportedSignals` are the ids the
 * bike's Mode 01 bitmaps list. `adapterVoltageV` is the adapter's own `ATRV` reading (≈ battery), not an ECU PID.
 */
export interface ObdLiveSnapshot {
  connected: boolean;
  supportedSignals: number[];
  engineRpm: number | null;
  coolantTempC: number | null;
  intakeAirTempC: number | null;
  throttlePct: number | null;
  engineLoadPct: number | null;
  mapPa: number | null;
  mafKgps: number | null;
  o2Voltage1V: number | null;
  stftPct: number | null;
  ltftPct: number | null;
  batteryV: number | null;
  vehicleSpeedMps: number | null;
  milOn: boolean | null;
  dtcCount: number | null;
  timingAdvanceRad: number | null;
  runtimeS: number | null;
  adapterVoltageV: number | null;
  /** Age of the newest reading in ms; null before the first. */
  ageMs: number | null;
}
