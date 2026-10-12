/**
 * Runtime schemas of the engine's own (non-contract) payloads. Each is annotated with its TypeScript interface, so a
 * drift between the two fails `tsc`.
 */
import { z } from 'zod';

import { liveMetricsSchema, ridingStyleProfileSchema } from './contracts';
import type {
  ActiveRide,
  Capabilities,
  EngineState,
  ObdStatus,
  PermissionsState,
  PermissionStatus,
  PowerStatus,
  RawRideInfo,
  RideStateEvent,
  SensorCapability,
  StartRideOptions,
  UnfinishedRide,
  WarningEvent,
} from './RideEngine.types';

export const engineStateSchema: z.ZodType<EngineState> = z.enum([
  'IDLE',
  'STARTING',
  'RECORDING',
  'PAUSED',
  'STOPPING',
  'FINALIZING',
  'RECOVERING',
]);

const romSchema = z.object({
  family: z.enum(['HYPEROS', 'MIUI', 'COLOROS', 'FUNTOUCH', 'ONEUI', 'OTHER']),
  name: z.string().nullable(),
  version: z.string().nullable(),
});

const sensorCapabilitySchema: z.ZodType<SensorCapability> = z.object({
  name: z.string(),
  vendor: z.string(),
  maxRateHz: z.number(),
  fifoMaxEventCount: z.number().int(),
  maxRange: z.number(),
  resolution: z.number(),
});

export const capabilitiesSchema: z.ZodType<Capabilities> = z.object({
  platform: z.literal('android'),
  sdkInt: z.number().int(),
  manufacturer: z.string(),
  model: z.string(),
  osVersion: z.string(),
  rom: romSchema,
  sensors: z.object({
    accel: sensorCapabilitySchema.nullable(),
    gyro: sensorCapabilitySchema.nullable(),
    baro: sensorCapabilitySchema.nullable(),
    gameRotation: sensorCapabilitySchema.nullable(),
    mag: sensorCapabilitySchema.nullable(),
  }),
  gnss: z.object({ present: z.boolean(), hardwareModel: z.string().nullable(), yearOfHardware: z.number().int().nullable() }),
  ble: z.object({ present: z.boolean() }),
  engineVersion: z.string(),
  coreVersion: z.string(),
});

export const permissionStatusSchema: z.ZodType<PermissionStatus> = z.enum(['granted', 'denied', 'blocked', 'undetermined']);

export const permissionsStateSchema: z.ZodType<PermissionsState> = z.object({
  location: permissionStatusSchema,
  backgroundLocation: permissionStatusSchema,
  notifications: permissionStatusSchema,
  bluetooth: permissionStatusSchema,
  locationServicesEnabled: z.boolean(),
  gpsProviderEnabled: z.boolean(),
});

export const powerStatusSchema: z.ZodType<PowerStatus> = z.object({
  ignoringBatteryOptimizations: z.boolean(),
  backgroundRestricted: z.boolean(),
  powerSaveMode: z.boolean(),
  batteryPct: z.number().nullable(),
  charging: z.boolean(),
  rom: romSchema,
});

export const openSettingsResultSchema = z.object({ opened: z.boolean(), intentUsed: z.string().nullable() });

const startOptionsSchema: z.ZodType<StartRideOptions> = z.object({
  bikeId: z.string().nullable(),
  declaredPlacement: z.enum(['MOUNTED', 'BODY', 'BAG']).nullable(),
  mountIsHandlebar: z.boolean(),
  baselineProfileJson: z.string().nullable(),
  selfTest: z.boolean(),
  featureFlags: z.object({ obd_bike_health: z.boolean(), crash_detection: z.boolean() }),
  liveRateHz: z.union([z.literal(1), z.literal(2), z.literal(5)]).optional(),
  bike: z
    .object({
      tyreFrontWidthMm: z.number().nullable(),
      tyreRearWidthMm: z.number().nullable(),
      leanClass: z.enum(['SCOOTER', 'COMMUTER', 'STREET', 'RETRO', 'CRUISER', 'ADV']).nullable(),
    })
    .nullish(),
});

export const activeRideSchema: z.ZodType<ActiveRide> = z.object({
  rideId: z.string(),
  state: z.enum(['STARTING', 'RECORDING', 'PAUSED', 'STOPPING', 'FINALIZING', 'RECOVERING']),
  startedAtUtcMs: z.number(),
  segmentCount: z.number().int(),
  serviceRestarts: z.number().int(),
  options: startOptionsSchema,
  lastLive: liveMetricsSchema.nullable(),
});

export const unfinishedRideSchema: z.ZodType<UnfinishedRide> = z.object({
  rideId: z.string(),
  startedAtUtcMs: z.number(),
  lastSampleUtcMs: z.number().nullable(),
  recordedS: z.number(),
  segmentCount: z.number().int(),
  totalBytes: z.number(),
  canResume: z.boolean(),
  reason: z.enum(['PROCESS_DIED', 'REBOOTED', 'RESTART_NOT_ALLOWED', 'UNKNOWN']),
});

export const rawRideInfoSchema: z.ZodType<RawRideInfo> = z.object({
  rideId: z.string(),
  startedAtUtcMs: z.number(),
  totalBytes: z.number(),
  finalized: z.boolean(),
  segments: z.array(
    z.object({ index: z.number().int(), sizeBytes: z.number(), closed: z.boolean(), endReason: z.string().nullable() }),
  ),
});

const engineErrorCodeSchema = z.enum([
  'PERMISSION_DENIED',
  'LOCATION_DISABLED',
  'ALREADY_RECORDING',
  'NOT_RECORDING',
  'NOT_FOUND',
  'FGS_START_NOT_ALLOWED',
  'SENSOR_UNAVAILABLE',
  'STORAGE_LOW',
  'INVALID_ARGUMENT',
  'FEATURE_DISABLED',
  'BLUETOOTH_UNAVAILABLE',
  'OBD_NOT_CONNECTED',
  'OBD_TIMEOUT',
  'OBD_PROTOCOL_ERROR',
  'EXPORT_FAILED',
  'ENGINE_UNAVAILABLE',
  'UNSUPPORTED_PLATFORM',
  'INTERNAL',
]);

export const obdStatusSchema: z.ZodType<ObdStatus> = z.object({
  state: z.enum(['DISABLED', 'IDLE', 'SCANNING', 'CONNECTING', 'INITIALIZING', 'POLLING', 'ERROR']),
  adapter: z.object({ name: z.string().nullable(), elmVersion: z.string().nullable(), isStn: z.boolean() }).nullable(),
  protocol: z.string().nullable(),
  supportedSignals: z.array(z.number().int()),
  lastError: engineErrorCodeSchema.nullable(),
});

export const rideStateEventSchema: z.ZodType<RideStateEvent> = z.object({
  rideId: z.string().nullable(),
  state: engineStateSchema,
  previous: engineStateSchema,
  reason: z.enum(['USER', 'RECOVERED', 'ERROR', 'LOW_STORAGE']).nullable(),
  atUtcMs: z.number(),
});

export const warningEventSchema: z.ZodType<WarningEvent> = z.object({
  code: z.enum([
    'gnss_lost',
    'gnss_regained',
    'imu_gap',
    'low_sensor_rate',
    'killed_and_recovered',
    'recording_interrupted',
    'low_battery',
    'power_save_on',
    'location_disabled',
    'permission_revoked',
    'low_storage',
    'thermal',
    'mock_location',
    'write_failed',
    'low_memory',
    'engine_lag',
    'engine_disconnected',
  ]),
  severity: z.enum(['info', 'warn', 'critical']),
  rideId: z.string().nullable(),
  atUtcMs: z.number(),
  details: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])),
});

export const rideIdReplySchema = z.object({ rideId: z.string() });
export const rideFinishedSchema = z.object({ rideId: z.string() });
export const stringArraySchema = z.array(z.string());
export const aggregateResultSchema = z.object({
  rolling30d: ridingStyleProfileSchema.nullable(),
  allTime: ridingStyleProfileSchema.nullable(),
});
export const exportResultSchema = z.object({ sizeBytes: z.number() });
export const storageUsageSchema = z.object({ rawBytes: z.number(), freeBytes: z.number(), maxRawBytes: z.number() });
export const diagnosticsSchema = z.object({ lines: z.array(z.string()) });
export const obdCandidatesSchema = z.array(z.object({ address: z.string(), name: z.string().nullable(), rssi: z.number() }));
export const dtcsSchema = z.object({ stored: z.array(z.string()), pending: z.array(z.string()) });
