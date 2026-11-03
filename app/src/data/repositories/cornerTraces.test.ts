import { createTestDb } from '@/test/betterSqliteDb';
import { engineFixture, fixtureRideResult, withIdAndStart } from '@/test/fixtures';
import { insertRideAsOlderBuild } from '@/test/olderBuild';
import type { CornerTrace, RideResult } from '@/engine/types';

import { migrate, MIGRATIONS } from '../migrations';
import { EXPORT_NOTES, exportAllData, wipeAllData } from '../privacy';
import { createRideRepository, SAME_ROAD_MAX_PREVIOUS, TRACE_KEEP_BYTES, TRACE_KEEP_RIDES } from './rideRepository';

async function freshDb() {
  const db = createTestDb();
  await migrate(db);
  return db;
}

const count = async (db: ReturnType<typeof createTestDb>, sql: string, params: (string | number)[] = []) =>
  (await db.first<{ n: number }>(sql, params))?.n ?? -1;

/** The v1.9 engine fixture under another id and start time. */
function v19(id: string, startedAt: string): RideResult {
  return withIdAndStart(engineFixture().rideResult, id, startedAt);
}

function idN(i: number): string {
  return `01928f3e-7c1a-7b4e-9a2d-${String(i).padStart(12, '0')}`;
}

function startN(i: number): string {
  return new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString();
}

describe('corner traces: split out of rides.extras (migration 3)', () => {
  it('stores traces in ride_corner_traces in the same save, never in rides.extras, and reads one corner back', async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    const r = engineFixture().rideResult;
    expect(r.extras.cornerTraces.length).toBe(9);
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    const id = r.summary.rideId;

    const row = await db.first<{ has: string | null; len: number }>("SELECT json_type(extras, '$.cornerTraces') AS has, length(extras) AS len FROM rides WHERE id = ?", [id]);
    expect(row?.has).toBeNull();
    expect(row?.len).toBeLessThan(JSON.stringify(r.extras).length / 2);
    expect(await count(db, 'SELECT COUNT(*) AS n FROM ride_corner_traces WHERE ride_id = ? AND trace IS NOT NULL', [id])).toBe(9);

    const back = await rides.getRide(id);
    expect(back?.extras).not.toHaveProperty('cornerTraces');
    expect(back?.extras?.cornerTracesTruncated).toBe(false);
    expect(back?.extras?.analysisNotes).toEqual([]);

    const t3 = r.extras.cornerTraces[3] as CornerTrace;
    expect(await rides.getCornerTrace(id, t3.cornerIndex)).toEqual({ status: 'ok', trace: t3 });
    expect(await rides.getCornerTrace(id, 999)).toEqual({ status: 'missing' });
    const all = await rides.getCornerTraces(id);
    expect(all.traces).toEqual(r.extras.cornerTraces);
    expect(all.prunedCornerIndexes).toEqual([]);
    const meta = await db.first<{ sample_count: number; bytes: number }>('SELECT sample_count, bytes FROM ride_corner_traces WHERE ride_id = ? AND corner_index = ?', [id, t3.cornerIndex]);
    expect(meta).toEqual({ sample_count: t3.confidence.length, bytes: JSON.stringify(t3).length });
    db.close();
  });

  it('a re-analysis replaces every trace; a failed save leaves the previous traces untouched', async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    const r = engineFixture().rideResult;
    const id = r.summary.rideId;
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });

    const again = engineFixture().rideResult;
    again.extras.cornerTraces = again.extras.cornerTraces.slice(0, 2);
    await rides.saveRideResult(again, { bikeId: null, isSelfTest: false });
    expect((await rides.getCornerTraces(id)).traces.map((t) => t.cornerIndex)).toEqual([0, 1]);

    const broken = engineFixture().rideResult;
    broken.extras.cornerTraces = broken.extras.cornerTraces.slice(5);
    (broken as { corners: unknown }).corners = null; // the corners insert fails after the traces were replaced
    await expect(rides.saveRideResult(broken, { bikeId: null, isSelfTest: false })).rejects.toThrow();
    expect((await rides.getCornerTraces(id)).traces.map((t) => t.cornerIndex)).toEqual([0, 1]);
    db.close();
  });

  it('accepts results without any v1.9 keys (older engines) and stores no traces', async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    const r = fixtureRideResult('pocket-twisty');
    const old = r.extras as Partial<typeof r.extras>;
    delete old.cornerTraces;
    delete old.cornerTracesTruncated;
    delete old.analysisNotes;
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    expect(await count(db, 'SELECT COUNT(*) AS n FROM ride_corner_traces')).toBe(0);
    expect((await rides.getRide(r.summary.rideId))?.extras?.analysisNotes).toBeUndefined();
    db.close();
  });

  it('migration 3 moves traces written by an older build out of rides.extras', async () => {
    const db = createTestDb();
    await migrate(db, MIGRATIONS.filter((m) => m.version <= 2));
    const r = engineFixture().rideResult;
    await insertRideAsOlderBuild(db, r);
    const plain = fixtureRideResult('pocket-twisty'); // pre-v1.9 extras: untouched
    await insertRideAsOlderBuild(db, withIdAndStart(plain, idN(7), startN(7)));
    expect(await migrate(db)).toEqual([3]);

    const rides = createRideRepository(db);
    const id = r.summary.rideId;
    expect(await count(db, 'SELECT COUNT(*) AS n FROM ride_corner_traces WHERE ride_id = ?', [id])).toBe(9);
    expect(await count(db, "SELECT COUNT(*) AS n FROM rides WHERE json_type(extras, '$.cornerTraces') IS NOT NULL")).toBe(0);
    const t0 = r.extras.cornerTraces[0] as CornerTrace;
    expect(await rides.getCornerTrace(id, t0.cornerIndex)).toEqual({ status: 'ok', trace: t0 });
    const back = await rides.getRide(id);
    const { cornerTraces: _t, ...rest } = r.extras;
    expect(back?.extras).toEqual(rest);
    expect((await rides.getRide(idN(7)))?.extras?.brakingEvents.length).toBe(plain.extras.brakingEvents.length);
    db.close();
  });
});

describe('corner traces: retention', () => {
  it(`keeps traces of the newest ${TRACE_KEEP_RIDES} rides, marks older ones pruned, and a re-analysed ride keeps its own`, async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    const n = TRACE_KEEP_RIDES + 2;
    for (let i = 0; i < n; i++) await rides.saveRideResult(v19(idN(i), startN(i)), { bikeId: null, isSelfTest: false });
    // Rides 0 and 1 are the oldest by start time.
    expect(await rides.getCornerTrace(idN(0), 0)).toEqual({ status: 'pruned' });
    expect(await rides.getCornerTrace(idN(1), 0)).toEqual({ status: 'pruned' });
    expect((await rides.getCornerTrace(idN(2), 0)).status).toBe('ok');
    expect((await rides.getCornerTraces(idN(0))).prunedCornerIndexes).toHaveLength(9);
    expect(await count(db, 'SELECT COUNT(DISTINCT ride_id) AS n FROM ride_corner_traces WHERE trace IS NOT NULL')).toBe(TRACE_KEEP_RIDES);
    // The ride and its summary are untouched by pruning.
    expect((await rides.getRide(idN(0)))?.summary.rideId).toBe(idN(0));

    // Re-analysing an old ride brings its replay back; it is the one the rider is looking at.
    await rides.saveRideResult(v19(idN(0), startN(0)), { bikeId: null, isSelfTest: false });
    expect((await rides.getCornerTrace(idN(0), 0)).status).toBe('ok');
    expect(await count(db, 'SELECT COUNT(DISTINCT ride_id) AS n FROM ride_corner_traces WHERE trace IS NOT NULL')).toBe(TRACE_KEEP_RIDES + 1);
    // The next ordinary save applies the rule again.
    await rides.saveRideResult(v19(idN(n), startN(n)), { bikeId: null, isSelfTest: false });
    expect(await rides.getCornerTrace(idN(0), 0)).toEqual({ status: 'pruned' });
    expect(await count(db, 'SELECT COUNT(DISTINCT ride_id) AS n FROM ride_corner_traces WHERE trace IS NOT NULL')).toBe(TRACE_KEEP_RIDES);
    db.close();
  });

  it(`caps the kept total at ${TRACE_KEEP_BYTES / 1e6} MB, newest first (cap scaled down for the test)`, async () => {
    const db = await freshDb();
    const one = JSON.stringify(engineFixture().rideResult.extras.cornerTraces).length; // bytes per ride, ± separators
    const rides = createRideRepository(db, { traceLimits: { keepRides: 50, keepBytes: Math.floor(one * 2.5) } });
    for (let i = 0; i < 4; i++) await rides.saveRideResult(v19(idN(i), startN(i)), { bikeId: null, isSelfTest: false });
    const kept = await db.all<{ ride_id: string }>('SELECT DISTINCT ride_id FROM ride_corner_traces WHERE trace IS NOT NULL ORDER BY ride_id');
    expect(kept.map((k) => k.ride_id)).toEqual([idN(2), idN(3)]);
    expect(await rides.pruneCornerTraces(null)).toBe(0);
    db.close();
  });
});

describe('corner traces: delete, wipe and export', () => {
  it('deleting a ride removes its traces, both for a hard delete and for a synced tombstone', async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    await rides.saveRideResult(v19(idN(1), startN(1)), { bikeId: null, isSelfTest: false });
    await rides.saveRideResult(v19(idN(2), startN(2)), { bikeId: null, isSelfTest: false });
    await rides.deleteRide(idN(1));
    expect(await count(db, 'SELECT COUNT(*) AS n FROM ride_corner_traces WHERE ride_id = ?', [idN(1)])).toBe(0);
    await db.run("UPDATE rides SET sync_state = 'SYNCED' WHERE id = ?", [idN(2)]);
    await rides.deleteRide(idN(2));
    expect(await count(db, 'SELECT COUNT(*) AS n FROM rides WHERE id = ? AND deleted_at IS NOT NULL', [idN(2)])).toBe(1);
    expect(await count(db, 'SELECT COUNT(*) AS n FROM ride_corner_traces')).toBe(0);
    db.close();
  });

  it('delete-all wipes the table; export lists traces as metadata only and says so', async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    const r = engineFixture().rideResult;
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    const dump = await exportAllData(db, { appVersion: 't', exportedAt: 'now' });
    expect(dump.notes).toEqual(EXPORT_NOTES);
    expect(EXPORT_NOTES.join(' ')).toMatch(/corner replay traces/i);
    const rows = dump.ride_corner_traces as Record<string, unknown>[];
    expect(rows).toHaveLength(9);
    expect(rows[0]).not.toHaveProperty('trace');
    expect(rows[0]).toMatchObject({ ride_id: r.summary.rideId, corner_index: 0 });
    expect(JSON.stringify(dump)).not.toContain('"speedMps":[');
    await wipeAllData(db);
    expect(await count(db, 'SELECT COUNT(*) AS n FROM ride_corner_traces')).toBe(0);
    db.close();
  });
});

describe('same-road inputs', () => {
  it('passes the stored JSON as text: earlier own rides with an overlapping bbox, newest first, no self-checks', async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    const base = engineFixture().rideResult;
    const save = (r: RideResult, isSelfTest = false) => rides.saveRideResult(r, { bikeId: null, isSelfTest });
    await save(v19(idN(1), startN(1)));
    await save(v19(idN(2), startN(2)));
    await save(v19(idN(3), startN(3)), true); // self-check: never compared
    const far = v19(idN(4), startN(4));
    if (far.summary.route) far.summary.route.bbox = { minLat: 28.5, minLon: 77.1, maxLat: 28.6, maxLon: 77.2 };
    await save(far);
    await save(v19(idN(5), startN(5)));
    await save(v19(idN(6), startN(6))); // later than the current ride: not "earlier"
    await rides.deleteRide(idN(2));

    const inputs = await rides.getSameRoadInputs(idN(5));
    expect(inputs).not.toBeNull();
    const cur = JSON.parse(inputs?.current ?? '') as { summary: { rideId: string }; corners: unknown[]; extras?: unknown };
    expect(cur.summary.rideId).toBe(idN(5));
    expect(cur.corners).toHaveLength(base.corners.length);
    expect(cur).not.toHaveProperty('extras');
    const prev = (inputs?.previous ?? []).map((p) => (JSON.parse(p) as { summary: { rideId: string } }).summary.rideId);
    expect(prev).toEqual([idN(1)]);

    expect(await rides.getSameRoadInputs(idN(3))).toBeNull(); // a self-check is never the current ride either
    const noRoute = withIdAndStart(fixtureRideResult('no-gnss'), idN(9), startN(9));
    await save(noRoute);
    expect(await rides.getSameRoadInputs(idN(9))).toBeNull();
    db.close();
  });

  it(`sends at most ${SAME_ROAD_MAX_PREVIOUS} earlier rides, the newest`, async () => {
    const db = await freshDb();
    const rides = createRideRepository(db);
    for (let i = 0; i < SAME_ROAD_MAX_PREVIOUS + 3; i++) await rides.saveRideResult(v19(idN(i), startN(i)), { bikeId: null, isSelfTest: false });
    const last = SAME_ROAD_MAX_PREVIOUS + 2;
    const inputs = await rides.getSameRoadInputs(idN(last));
    const prev = (inputs?.previous ?? []).map((p) => (JSON.parse(p) as { summary: { rideId: string } }).summary.rideId);
    expect(prev).toHaveLength(SAME_ROAD_MAX_PREVIOUS);
    expect(prev[0]).toBe(idN(last - 1));
    expect(prev[prev.length - 1]).toBe(idN(last - SAME_ROAD_MAX_PREVIOUS));
    db.close();
  });
});
