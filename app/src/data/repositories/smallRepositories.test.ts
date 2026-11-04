import { createTestDb } from '@/test/betterSqliteDb';
import { fixtureRideResult, fixtureRolling } from '@/test/fixtures';

import { sha256Hex } from '../hash';
import { NOTICE_TEXT, NOTICE_VERSION } from '../consentNotice';
import { createFeatureFlagService, FLAG_KEYS, resolveFlags } from '../flags';
import { migrate } from '../migrations';
import { exportAllData, wipeAllData } from '../privacy';
import { createSettingsRepository, SETTING_DEFAULTS } from '../settings';
import { createBikeRepository } from './bikeRepository';
import { createConsentRepository } from './consentRepository';
import { createMetaRepository } from './metaRepository';
import { createRideRepository } from './rideRepository';
import { createStyleProfileRepository } from './styleProfileRepository';

async function freshDb() {
  const db = createTestDb();
  await migrate(db);
  return db;
}

describe('BikeRepository', () => {
  it('makes the first bike the default and moves the default on request and on removal', async () => {
    const db = await freshDb();
    const bikes = createBikeRepository(db);
    const a = await bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: 2026, nickname: 'Gorilla', catalogId: 're-guerrilla-450' });
    const b = await bikes.upsert({ make: 'Bajaj', model: 'Pulsar N160', variant: null, year: null, nickname: null, catalogId: null });
    expect((await bikes.getDefault())?.id).toBe(a);
    await bikes.setDefault(b);
    expect((await bikes.getDefault())?.id).toBe(b);
    await bikes.remove(b);
    expect((await bikes.getDefault())?.id).toBe(a);
    expect((await bikes.list()).map((x) => x.id)).toEqual([a]);
    // the removed bike stays readable for rides that reference it
    expect((await bikes.get(b))?.model).toBe('Pulsar N160');
    db.close();
  });

  it('validates make, model and year', async () => {
    const db = await freshDb();
    const bikes = createBikeRepository(db);
    await expect(bikes.upsert({ make: ' ', model: 'X', variant: null, year: null, nickname: null, catalogId: null })).rejects.toThrow('required');
    await expect(bikes.upsert({ make: 'A', model: 'B', variant: null, year: 1800, nickname: null, catalogId: null })).rejects.toThrow('Year');
    db.close();
  });
});

describe('ConsentRepository', () => {
  it('is append-only and reports the latest row per purpose', async () => {
    const db = await freshDb();
    const meta = createMetaRepository(db);
    const consents = createConsentRepository(db, { appVersion: '0.2.0', installId: () => meta.installId() });
    const notice = { version: NOTICE_VERSION, sha256: await sha256Hex(NOTICE_TEXT) };
    await consents.record('ride_recording', true, notice);
    await consents.record('ride_recording', false, notice);
    const cur = await consents.current();
    expect(cur.ride_recording?.granted).toBe(false);
    expect(cur.crash_reporting).toBeNull();
    expect(await consents.history()).toHaveLength(2);
    const row = await db.first<{ install_id: string; notice_sha256: string }>('SELECT install_id, notice_sha256 FROM consents LIMIT 1');
    expect(row?.install_id).toBe(await meta.installId());
    expect(row?.notice_sha256).toMatch(/^[0-9a-f]{64}$/);
    db.close();
  });
});

describe('SettingsRepository', () => {
  it('returns defaults, persists typed values and ignores values of the wrong type', async () => {
    const db = await freshDb();
    const s = createSettingsRepository(db);
    expect(await s.get('units')).toBe('metric');
    await s.set('units', 'imperial');
    await s.set('batteryManualChecks', { autostart: true });
    expect(await s.get('units')).toBe('imperial');
    expect(await s.get('batteryManualChecks')).toEqual({ autostart: true });
    await db.run("UPDATE settings SET value_json = '42' WHERE key = 'units'");
    expect(await s.get('units')).toBe(SETTING_DEFAULTS.units);
    const all = await s.getAll();
    expect(all.batteryManualChecks).toEqual({ autostart: true });
    expect(all.keepScreenOnDuringRide).toBe('byPlacement');
    db.close();
  });
});

describe('feature flags', () => {
  it('resolves local override > remote > default, with the Phase 2 limits', () => {
    const rows = [
      { key: 'obd_bike_health', enabled: 1, source: 'local_override' as const },
      { key: 'crash_detection', enabled: 1, source: 'remote' as const },
      { key: 'style_insights', enabled: 0, source: 'remote' as const },
    ];
    const withDev = resolveFlags(rows, true);
    expect(withDev.find((f) => f.key === 'obd_bike_health')).toMatchObject({ enabled: true, source: 'local_override' });
    expect(withDev.find((f) => f.key === 'crash_detection')).toMatchObject({ enabled: false, source: 'default' });
    expect(withDev.find((f) => f.key === 'style_insights')).toMatchObject({ enabled: false, source: 'remote' });
    // 2026-11-04: obd_bike_health and crash_detection are experimental rider toggles (no developer mode needed),
    // and a remote value still never turns crash_detection on.
    expect(resolveFlags(rows, false).find((f) => f.key === 'obd_bike_health')).toMatchObject({ enabled: true, source: 'local_override' });
    expect(resolveFlags(rows, false).find((f) => f.key === 'crash_detection')).toMatchObject({ enabled: false, source: 'default' });
    const local = resolveFlags([{ key: 'crash_detection', enabled: 1, source: 'local_override' as const }], false);
    expect(local.find((f) => f.key === 'crash_detection')).toMatchObject({ enabled: true, source: 'local_override' });
  });

  it('seeds defaults and applies the developer override for obd_bike_health only', async () => {
    const db = await freshDb();
    const flags = createFeatureFlagService(db);
    await flags.load(false);
    expect(flags.isOn('obd_bike_health')).toBe(false);
    expect(flags.isOn('style_insights')).toBe(true);
    expect(await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM feature_flags')).toEqual({ n: FLAG_KEYS.length });
    await flags.load(true);
    await flags.setLocalOverride('obd_bike_health', true);
    expect(flags.isOn('obd_bike_health')).toBe(true);
    await flags.setLocalOverride('obd_bike_health', null);
    expect(flags.isOn('obd_bike_health')).toBe(false);
    await flags.setLocalOverride('crash_detection', true);
    expect(flags.isOn('crash_detection')).toBe(true);
    await flags.setLocalOverride('crash_detection', null);
    expect(flags.isOn('crash_detection')).toBe(false);
    await expect(flags.setLocalOverride('style_insights' as 'obd_bike_health', true)).rejects.toThrow('cannot be overridden');
    db.close();
  });
});

describe('privacy', () => {
  it('exports every table with parsed JSON and wipes everything', async () => {
    const db = await freshDb();
    const r = fixtureRideResult('pocket-twisty');
    await createRideRepository(db).saveRideResult(r, { bikeId: null, isSelfTest: false });
    await createStyleProfileRepository(db).saveRolling(fixtureRolling('ROLLING_30D'));
    await createSettingsRepository(db).set('units', 'imperial');
    const dump = await exportAllData(db, { appVersion: '0.2.0', exportedAt: '2026-10-05T00:00:00.000Z' });
    expect((dump.rides as { summary: { rideId: string } }[])[0]?.summary.rideId).toBe(r.summary.rideId);
    expect((dump.riding_style_profiles as unknown[]).length).toBe(2);
    await wipeAllData(db);
    for (const t of ['rides', 'ride_corners', 'riding_style_profiles', 'settings', 'bikes', 'consents', 'app_meta', 'feature_flags']) {
      expect((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))?.n).toBe(0);
    }
    db.close();
  });
});

describe('StyleProfileRepository', () => {
  it('keeps one rolling profile per scope and lists RIDE profiles without self-tests', async () => {
    const db = await freshDb();
    const profiles = createStyleProfileRepository(db);
    const rides = createRideRepository(db);
    await rides.saveRideResult(fixtureRideResult('pocket-twisty'), { bikeId: null, isSelfTest: false });
    await rides.saveRideResult(fixtureRideResult('mounted-twisty'), { bikeId: null, isSelfTest: true });
    await profiles.saveRolling(fixtureRolling('ROLLING_30D'));
    await profiles.saveRolling(fixtureRolling('ROLLING_30D'));
    expect((await profiles.getRolling('ROLLING_30D'))?.scope).toBe('ROLLING_30D');
    expect(await profiles.getRolling('ALL_TIME')).toBeNull();
    const entries = await profiles.listRideProfiles();
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0]?.profileJson ?? '{}')).toMatchObject({ scope: 'RIDE' });
    await expect(profiles.saveRolling(fixtureRideResult('pocket-twisty').style)).rejects.toThrow();
    db.close();
  });
});
