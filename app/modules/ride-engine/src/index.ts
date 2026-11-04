import { createRideEngine } from './createRideEngine';
import type { RideEngineApi } from './RideEngine.types';

export * from './RideEngine.types';
export * from './contracts';
export {
  BIKE_WIDTH_RANGE_MM,
  checkReanalyzeBike,
  createRideEngine,
  unavailableRideEngine,
  type CreateRideEngineOptions,
  type ValidationMode,
} from './createRideEngine';
export { EngineError, engineErrorCode, isEngineError, toEngineError } from './errors';
export { loadNativeModule, type NativeEvent, type NativeEventName, type NativeRideEngineModule } from './native';
export { FakeRideEngineNative, fakeRideId, type FakeCall } from './mock/FakeRideEngineNative';
export { sampleCornerTrace, sampleLiveMetrics, sampleRideResult, sampleStyleProfile } from './mock/samples';
export * from './DrillVoice.types';
export { brakingDrillResultSchema, voiceSettingsSchema } from './drillVoiceSchemas';
export { DEFAULT_VOICE_SETTINGS, sampleBrakingDrillResult, sampleDrillRep } from './mock/drillSamples';

/** The app-wide engine: the native module on Android, the "unavailable" engine elsewhere (PHASE2_PLAN §1.1). */
export const RideEngine: RideEngineApi = createRideEngine();
