/** zod schemas for the crash alarm and OBD live payloads (SafetyEngine.types.ts). */
import { z } from 'zod';

import type { CrashAlarmSetup, CrashAlarmState, CrashAlarmStatus, EmergencyContactsConfig, ObdLiveSnapshot } from './SafetyEngine.types';

export const emergencyContactsConfigSchema: z.ZodType<EmergencyContactsConfig> = z.object({
  contacts: z.array(z.object({ name: z.string(), phone: z.string() })),
  riderName: z.string().nullable(),
  consentGranted: z.boolean(),
  consentNoticeVersion: z.string().nullable(),
  updatedAtUtcMs: z.number().optional(),
});

export const crashAlarmStateSchema: z.ZodType<CrashAlarmState> = z.object({
  phase: z.enum(['IDLE', 'COUNTDOWN', 'SENDING', 'SENT', 'COMPOSER', 'CANCELLED', 'TEST_DONE']),
  cause: z.enum(['CRASH', 'TEST']).nullable(),
  remainingS: z.number().nullable(),
  countdownS: z.number(),
  startedAtUtcMs: z.number().nullable(),
  endedAtUtcMs: z.number().nullable(),
  endReason: z.enum(['USER_OK', 'RIDING_RESUMED', 'RIDE_STOPPED', 'FLAG_OFF', 'TEST_COMPLETE', 'SILENCED']).nullable(),
  sentTo: z.number(),
  failed: z.number(),
  recipients: z.number(),
  message: z.string().nullable(),
  armed: z.boolean(),
  rideId: z.string().nullable(),
});

const crashAlarmSetupSchema: z.ZodType<CrashAlarmSetup> = z.object({
  smsPermission: z.enum(['granted', 'denied', 'blocked', 'undetermined']),
  telephony: z.boolean(),
  fullScreenIntent: z.boolean(),
  notifications: z.boolean(),
  alarmChannelEnabled: z.boolean(),
  alarmVolume: z.number().nullable(),
  alarmVolumeMax: z.number().nullable(),
  sdkInt: z.number(),
  contacts: z.number(),
  consentGranted: z.boolean(),
  crashDetectionFlag: z.boolean(),
});

export const crashAlarmStatusSchema: z.ZodType<CrashAlarmStatus> = z.object({
  setup: crashAlarmSetupSchema,
  alarm: crashAlarmStateSchema.nullable(),
});

const n = z.number().nullable();
export const obdLiveSnapshotSchema: z.ZodType<ObdLiveSnapshot> = z.object({
  connected: z.boolean(),
  supportedSignals: z.array(z.number().int()),
  engineRpm: n,
  coolantTempC: n,
  intakeAirTempC: n,
  throttlePct: n,
  engineLoadPct: n,
  mapPa: n,
  mafKgps: n,
  o2Voltage1V: n,
  stftPct: n,
  ltftPct: n,
  batteryV: n,
  vehicleSpeedMps: n,
  milOn: z.boolean().nullable(),
  dtcCount: n,
  timingAdvanceRad: n,
  runtimeS: n,
  adapterVoltageV: n,
  ageMs: n,
});
