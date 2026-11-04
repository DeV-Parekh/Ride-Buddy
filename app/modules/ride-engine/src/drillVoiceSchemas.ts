/** zod schemas for the braking-drill and voice payloads (DrillVoice.types.ts, CONTRACTS §5.7). */
import { z } from 'zod';

import { confidenceSchema, measuredValueSchema, placementSchema } from './contracts';
import type { BrakingDrillResult, VoiceSettings } from './DrillVoice.types';

const phonePositionSchema = z.enum(['TROUSER_POCKET', 'JACKET_POCKET', 'BAG', 'MOUNTED']);

const drillSpreadSchema = z.object({
  mean: z.number(),
  min: z.number(),
  max: z.number(),
  spreadSd: z.number(),
  measurementSd: z.number(),
  cvPct: z.number(),
  withinMeasurementNoise: z.boolean(),
  repCount: z.number().int(),
  confidence: confidenceSchema,
});

export const brakingDrillResultSchema: z.ZodType<BrakingDrillResult> = z.object({
  schemaVersion: z.literal(1),
  rideId: z.string(),
  coreVersion: z.string(),
  options: z.object({ targetSpeedMps: z.number().nullable(), speedCapMps: z.number(), phonePosition: phonePositionSchema }),
  reps: z.array(
    z.object({
      index: z.number().int(),
      onsetOffsetS: z.number(),
      stopOffsetS: z.number(),
      startSpeedMps: measuredValueSchema,
      peakDecelMps2: measuredValueSchema,
      meanDecelMps2: measuredValueSchema,
      stoppingDistanceM: measuredValueSchema,
      stoppingTimeS: z.number(),
      buildUpS: measuredValueSchema,
      buildUpBelowResolution: z.boolean(),
      onsetJerkMps3: measuredValueSchema,
      timingHidden: z.enum(['PHONE_POSITION', 'FORWARD_AXIS_NOT_LEARNT', 'PLACEMENT_UNCERTAIN']).nullable(),
      imuShare: z.number(),
      runUpMaxSpeedMps: z.number(),
      placement: placementSchema,
    }),
  ),
  excluded: z.array(
    z.object({
      stopOffsetS: z.number(),
      onsetOffsetS: z.number().nullable(),
      reason: z.enum(['EXCEEDED_SPEED_CAP', 'TOO_SLOW', 'NOT_STRAIGHT', 'DATA_GAP', 'NO_FIRM_BRAKING']),
      runUpMaxSpeedMps: z.number(),
    }),
  ),
  overSpeedCap: z.boolean(),
  maxSpeedMps: z.number().nullable(),
  consistency: z
    .object({
      peakDecelMps2: drillSpreadSchema.nullable(),
      meanDecelMps2: drillSpreadSchema.nullable(),
      buildUpS: drillSpreadSchema.nullable(),
    })
    .nullable(),
});

export const voiceSettingsSchema: z.ZodType<VoiceSettings> = z.object({
  breakReminderEnabled: z.boolean(),
  breakIntervalMin: z.number().int().min(60).max(180),
  voiceEnabled: z.boolean(),
  voiceMode: z.enum(['SPEECH', 'SOUND_ONLY']),
  summaryEveryMin: z.union([z.literal(0), z.literal(15), z.literal(30), z.literal(60)]),
  units: z.enum(['metric', 'imperial']),
});

export const voiceTestResultSchema = z.object({
  outcome: z.enum(['SPOKEN', 'NOTIFIED', 'SILENT_MODE', 'DO_NOT_DISTURB', 'IN_CALL', 'FOCUS_DENIED', 'TTS_UNAVAILABLE']),
});
