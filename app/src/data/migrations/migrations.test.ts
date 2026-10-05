import { createTestDb } from '@/test/betterSqliteDb';
import { fixtureRideResult } from '@/test/fixtures';

import { createRideRepository } from '../repositories/rideRepository';
import { DowngradeError, getUserVersion, LATEST_VERSION, migrate, MIGRATIONS, type Migration } from './index';

describe('migrations', () => {
  it('creates the plan §2.2 schema on a fresh database', async () => {
    const db = createTestDb();
    expect(await migrate(db)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(await getUserVersion(db)).toBe(LATEST_VERSION);
    const tables = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((r) => r.name);
    expect(tables).toEqual(['app_meta', 'bikes', 'consents', 'feature_flags', 'ride_corners', 'rides', 'riding_style_profiles', 'settings']);
    const fk = await db.first<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(fk?.foreign_keys).toBe(1);
    db.close();
  });

  it('is idempotent: a second run applies nothing', async () => {
    const db = createTestDb();
    await migrate(db);
    expect(await migrate(db)).toEqual([]);
    db.close();
  });

  it('fills the generated columns from the summary JSON like the Postgres columns', async () => {
    const db = createTestDb();
    await migrate(db);
    const r = fixtureRideResult('pocket-twisty');
    await createRideRepository(db).saveRideResult(r, { bikeId: null, isSelfTest: false });
    const row = await db.first<Record<string, unknown>>('SELECT * FROM rides WHERE id = ?', [r.summary.rideId]);
    expect(row).toMatchObject({
      started_at: r.summary.startedAt,
      ended_at: r.summary.endedAt,
      timezone: 'Asia/Kolkata',
      distance_m: r.summary.distanceM.value,
      moving_time_s: r.summary.durations.movingTimeS,
      corner_count: r.summary.corners.count,
      overall_confidence: r.summary.dataQuality.overallConfidence,
      lean_method: 'KINEMATIC',
      placement: 'BODY',
      schema_version: 1,
      sync_state: 'LOCAL',
    });
    db.close();
  });

  it('upgrades step by step from an older version and rolls back a failing migration', async () => {
    const db = createTestDb();
    const v2: Migration = { version: 2, name: 'add', up: (t) => t.exec('CREATE TABLE extra_v2 (id TEXT PRIMARY KEY)') };
    await migrate(db, MIGRATIONS);
    expect(await migrate(db, [...MIGRATIONS, v2])).toEqual([2]);
    expect(await getUserVersion(db)).toBe(2);

    const broken: Migration = {
      version: 3,
      name: 'broken',
      up: async (t) => {
        await t.exec('CREATE TABLE half_done (id TEXT)');
        await t.exec('THIS IS NOT SQL');
      },
    };
    await expect(migrate(db, [...MIGRATIONS, v2, broken])).rejects.toThrow();
    expect(await getUserVersion(db)).toBe(2);
    const half = await db.first<{ name: string }>("SELECT name FROM sqlite_master WHERE name = 'half_done'");
    expect(half).toBeNull();
    db.close();
  });

  it('refuses to run an older app on a newer database', async () => {
    const db = createTestDb();
    await db.exec('PRAGMA user_version = 99');
    await expect(migrate(db)).rejects.toBeInstanceOf(DowngradeError);
    db.close();
  });

  it('rejects out-of-order migration lists', async () => {
    const db = createTestDb();
    const noop = () => Promise.resolve();
    await expect(
      migrate(db, [
        { version: 2, name: 'b', up: noop },
        { version: 1, name: 'a', up: noop },
      ]),
    ).rejects.toThrow('strictly increasing');
    db.close();
  });
});
