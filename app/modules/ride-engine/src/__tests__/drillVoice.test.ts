import fs from 'fs';
import path from 'path';

import { createRideEngine, unavailableRideEngine } from '../createRideEngine';
import { brakingDrillResultSchema, voiceSettingsSchema } from '../drillVoiceSchemas';
import { DEFAULT_VOICE_SETTINGS, sampleBrakingDrillResult } from '../mock/drillSamples';
import { FakeRideEngineNative } from '../mock/FakeRideEngineNative';

/** Feature A5/A6 wrapper (DrillVoice.types.ts). `fixtures/braking-drill.json` is written by the engine's verify test from core. */
describe('braking drill + voice wrapper (2026-11-04)', () => {
  const core = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/braking-drill.json'), 'utf8')) as unknown;

  it('the schema accepts the real core output and the sample', () => {
    const r = brakingDrillResultSchema.parse(core);
    expect(r.reps.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(core)).not.toMatch(/reaction/i);
    brakingDrillResultSchema.parse(sampleBrakingDrillResult('r'));
  });

  it('passes the options as JSON and validates the reply strictly', async () => {
    const native = new FakeRideEngineNative();
    native.drillFor = () => core;
    const e = createRideEngine(native, { validation: 'strict' });
    const r = await e.analyzeBrakingDrill('01928f3e-7c1a-7b4e-9a2d-3f5e6a7b8d01', { targetSpeedMps: 8.333, phonePosition: 'TROUSER_POCKET' });
    expect(r.options.phonePosition).toBe('TROUSER_POCKET');
    expect(JSON.parse(native.calls.find((c) => c.method === 'analyzeBrakingDrill')?.args[1] as string)).toEqual({ targetSpeedMps: 8.333, phonePosition: 'TROUSER_POCKET' });
    native.drillFor = () => ({ schemaVersion: 1, reps: 'many' });
    await expect(e.analyzeBrakingDrill('x', { targetSpeedMps: null, phonePosition: 'BAG' })).rejects.toBeTruthy();
    native.failNext('analyzeBrakingDrill', 'INVALID_ARGUMENT', 'the drill is still being recorded; stop it first');
    await expect(e.analyzeBrakingDrill('x', { targetSpeedMps: null, phonePosition: 'BAG' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('round-trips voice settings, reports the test outcome and is inert without an engine', async () => {
    const native = new FakeRideEngineNative();
    const e = createRideEngine(native, { validation: 'strict' });
    expect(await e.getVoiceSettings()).toEqual(DEFAULT_VOICE_SETTINGS);
    const s = { ...DEFAULT_VOICE_SETTINGS, voiceEnabled: true, voiceMode: 'SOUND_ONLY' as const, breakIntervalMin: 90 };
    expect(await e.setVoiceSettings(s)).toEqual(s);
    native.voiceTestOutcome = 'SILENT_MODE';
    expect(await e.testVoicePrompt(s)).toEqual({ outcome: 'SILENT_MODE' });
    expect(() => voiceSettingsSchema.parse({ ...s, breakIntervalMin: 30 })).toThrow();
    await expect(unavailableRideEngine().analyzeBrakingDrill('x', { targetSpeedMps: null, phonePosition: 'MOUNTED' })).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
    await expect(unavailableRideEngine().testVoicePrompt(s)).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
  });
});
