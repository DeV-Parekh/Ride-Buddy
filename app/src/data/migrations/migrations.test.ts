import { createTestDb } from '@/test/betterSqliteDb';
import { fixtureRideResult } from '@/test/fixtures';

import { createRideRepository } from '../repositories/rideRepository';
import { insertRideAsOlderBuild } from '@/test/olderBuild';
import { DowngradeError, getUserVersion, LATEST_VERSION, migrate, MIGRATIONS, type Migration } from './index';

describe('migrations', () => {
  it('creates the plan §2.2 schema on a fresh database', async () => {
    const db = createTestDb();
    expect(await migrate(db)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(await getUserVersion(db)).toBe(LATEST_VERSION);
    const tables = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((r) => r.name);
    expect(tables).toEqual([
      'app_meta',
      'bikes',
      'consents',
      'documents',
      'feature_flags',
      'fuel_logs',
      'maintenance_events',
      'maintenance_items',
      'odometer_readings',
      'ride_corner_traces',
      'ride_corners',
      'ride_journal',
      'ride_photos',
      'rides',
      'riding_style_profiles',
      'settings',
    ]);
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
    const v2: Migration = { version: LATEST_VERSION + 1, name: 'add', up: (t) => t.exec('CREATE TABLE extra_v2 (id TEXT PRIMARY KEY)') };
    await migrate(db, MIGRATIONS);
    expect(await migrate(db, [...MIGRATIONS, v2])).toEqual([LATEST_VERSION + 1]);
    expect(await getUserVersion(db)).toBe(LATEST_VERSION + 1);

    const broken: Migration = {
      version: LATEST_VERSION + 2,
      name: 'broken',
      up: async (t) => {
        await t.exec('CREATE TABLE half_done (id TEXT)');
        await t.exec('THIS IS NOT SQL');
      },
    };
    await expect(migrate(db, [...MIGRATIONS, v2, broken])).rejects.toThrow();
    expect(await getUserVersion(db)).toBe(LATEST_VERSION + 1);
    const half = await db.first<{ name: string }>("SELECT name FROM sqlite_master WHERE name = 'half_done'");
    expect(half).toBeNull();
    db.close();
  });

  it('upgrades a v1 database with rides and bikes to v2 without touching them (A1/A2/A9 tables)', async () => {
    const db = createTestDb();
    const v1 = MIGRATIONS.filter((m) => m.version === 1);
    await migrate(db, v1);
    const r = fixtureRideResult('pocket-twisty');
    await insertRideAsOlderBuild(db, r);
    await db.run("INSERT INTO bikes (id, make, model, is_default, created_at, updated_at) VALUES ('b1', 'RE', 'Guerrilla 450', 1, 'x', 'x')");
    expect(await migrate(db, MIGRATIONS.filter((m) => m.version <= 2))).toEqual([2]);
    expect((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM rides'))?.n).toBe(1);
    await db.run("INSERT INTO fuel_logs (id, bike_id, filled_at, litres, is_full, created_at, updated_at) VALUES ('f1', 'b1', '2026-11-01T00:00:00.000Z', 10, 1, 'x', 'x')");
    await db.run("INSERT INTO ride_journal (ride_id, notes, tags, updated_at) VALUES (?, 'n', '[\"rain\"]', 'x')", [r.summary.rideId]);
    // CHECK constraints guard the honesty rules at the storage level too.
    await expect(Promise.resolve().then(() => db.run("INSERT INTO fuel_logs (id, bike_id, filled_at, litres, is_full, created_at, updated_at) VALUES ('f2', 'b1', 'x', 0, 1, 'x', 'x')"))).rejects.toThrow();
    await expect(Promise.resolve().then(() => db.run("INSERT INTO documents (id, kind, expires_on, created_at, updated_at) VALUES ('d', 'PUC', '1 Jan', 'x', 'x')"))).rejects.toThrow();
    await expect(Promise.resolve().then(() => db.run("INSERT INTO odometer_readings (id, bike_id, read_at, meter, value_km, resolution_km, ride_role, created_at, updated_at) VALUES ('o', 'b1', 'x', 'TRIP', 1, 1, 'RIDE_START', 'x', 'x')"))).rejects.toThrow();
    // Deleting the ride cascades to its journal; deleting the bike cascades to its fuel log.
    await db.run('DELETE FROM rides WHERE id = ?', [r.summary.rideId]);
    expect((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM ride_journal'))?.n).toBe(0);
    await db.run("DELETE FROM bikes WHERE id = 'b1'");
    expect((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM fuel_logs'))?.n).toBe(0);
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
