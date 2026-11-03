import { createTestDb } from '@/test/betterSqliteDb';
import { fixtureRideResult, withIdAndStart } from '@/test/fixtures';

import { migrate } from '../migrations';
import { createBikeRepository } from './bikeRepository';
import { bucketStart, createRideRepository, sumMeasured } from './rideRepository';
import { createStyleProfileRepository } from './styleProfileRepository';

async function setup() {
  const db = createTestDb();
  await migrate(db);
  return { db, rides: createRideRepository(db), profiles: createStyleProfileRepository(db), bikes: createBikeRepository(db) };
}

const count = async (db: ReturnType<typeof createTestDb>, table: string) => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n;

describe('RideRepository', () => {
  it('saves a result idempotently (rides, corners and the RIDE profile in one go)', async () => {
    const { db, rides, profiles } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    expect(await count(db, 'rides')).toBe(1);
    expect(await count(db, 'ride_corners')).toBe(1);
    expect(await count(db, 'riding_style_profiles')).toBe(1);
    const back = await rides.getRide(r.summary.rideId);
    expect(back?.summary).toEqual(r.summary);
    // Traces live in ride_corner_traces (migration 3), never in rides.extras.
    const { cornerTraces: _traces, ...storedExtras } = r.extras;
    expect(back?.extras).toEqual(storedExtras);
    expect(back?.routeGeoJson).toEqual(r.routeGeoJson);
    expect(await rides.getCorners(r.summary.rideId)).toEqual(r.corners);
    expect(await profiles.getRideProfile(r.summary.rideId)).toEqual(r.style);
    db.close();
  });

  it('keeps the user title and bike when the same ride is saved again (re-analysis)', async () => {
    const { db, rides, bikes } = await setup();
    const bikeId = await bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: 2026, nickname: null, catalogId: 're-guerrilla-450' });
    const r = fixtureRideResult('mounted-twisty');
    await rides.saveRideResult(r, { bikeId, isSelfTest: false });
    await rides.setTitle(r.summary.rideId, '  Nandi Hills  ');
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    const back = await rides.getRide(r.summary.rideId);
    expect(back?.title).toBe('Nandi Hills');
    expect(back?.bikeId).toBe(bikeId);
    db.close();
  });

  it('drops an unknown bike id instead of failing the save (the result must not get stuck)', async () => {
    const { db, rides } = await setup();
    const r = fixtureRideResult('short-no-corners');
    await rides.saveRideResult(r, { bikeId: 'missing-bike', isSelfTest: false });
    expect((await rides.getRide(r.summary.rideId))?.bikeId).toBeNull();
    db.close();
  });

  it('stores a ride without GNSS (null distance, no route)', async () => {
    const { db, rides } = await setup();
    const r = fixtureRideResult('no-gnss');
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    const back = await rides.getRide(r.summary.rideId);
    expect(back?.routeGeoJson).toBeNull();
    expect(back?.summary.distanceM.value).toBeNull();
    const page = await rides.listRides({ limit: 10 });
    expect(page.items[0]?.distanceM).toEqual({ value: null, confidence: null, sd: null });
    expect(page.items[0]?.polyline).toBeNull();
    db.close();
  });

  it('lists newest first with keyset pagination, hides self-tests and filters by bike', async () => {
    const { db, rides, bikes } = await setup();
    const bikeA = await bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: null, nickname: null, catalogId: null });
    const base = fixtureRideResult('pocket-twisty');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `0192aaaa-0000-7000-8000-00000000000${i}`;
      ids.push(id);
      await rides.saveRideResult(withIdAndStart(base, id, `2026-10-0${i + 1}T03:00:00.000Z`), { bikeId: i % 2 === 0 ? bikeA : null, isSelfTest: false });
    }
    await rides.saveRideResult(withIdAndStart(base, '0192aaaa-0000-7000-8000-0000000000ff', '2026-10-09T03:00:00.000Z'), { bikeId: null, isSelfTest: true });

    const p1 = await rides.listRides({ limit: 2 });
    expect(p1.items.map((i) => i.id)).toEqual([ids[4], ids[3]]);
    const p2 = await rides.listRides({ limit: 2, before: p1.nextCursor ?? undefined });
    expect(p2.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    const p3 = await rides.listRides({ limit: 2, before: p2.nextCursor ?? undefined });
    expect(p3.items.map((i) => i.id)).toEqual([ids[0]]);
    expect(p3.nextCursor).toBeNull();

    expect((await rides.listRides({ limit: 10, includeSelfTests: true })).items).toHaveLength(6);
    expect((await rides.listRides({ limit: 10, bikeId: bikeA })).items.map((i) => i.id)).toEqual([ids[4], ids[2], ids[0]]);
    const item = p1.items[0];
    expect(item?.polyline).toBe(base.summary.route?.polyline);
    expect(item?.distanceM.confidence).toBe(base.summary.distanceM.confidence);
    db.close();
  });

  it('cascades a delete of a local ride to corners and its profile', async () => {
    const { db, rides } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    await rides.deleteRide(r.summary.rideId);
    expect(await count(db, 'rides')).toBe(0);
    expect(await count(db, 'ride_corners')).toBe(0);
    expect(await count(db, 'riding_style_profiles')).toBe(0);
    db.close();
  });

  it('tombstones a synced ride instead of deleting it (Phase 3 seam)', async () => {
    const { db, rides } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    await db.run("UPDATE rides SET sync_state = 'SYNCED'");
    await rides.deleteRide(r.summary.rideId);
    expect(await count(db, 'rides')).toBe(1);
    expect(await rides.getRide(r.summary.rideId)).toBeNull();
    expect((await rides.listRides({ limit: 5 })).items).toHaveLength(0);
    db.close();
  });

  it('sums personal stats by the MeasuredValue rule, counting rides with unknown distance', async () => {
    const { db, rides } = await setup();
    const pocket = fixtureRideResult('pocket-twisty');
    const mounted = fixtureRideResult('mounted-twisty');
    const nognss = fixtureRideResult('no-gnss');
    for (const r of [pocket, mounted, nognss]) await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    await rides.saveRideResult(withIdAndStart(pocket, '0192bbbb-0000-7000-8000-000000000001', '2026-01-01T00:00:00.000Z'), { bikeId: null, isSelfTest: true });

    const s = await rides.getPersonalStats({});
    expect(s.rideCount).toBe(3);
    expect(s.ridesWithUnknownDistance).toBe(1);
    expect(s.distanceM.value).toBeCloseTo((pocket.summary.distanceM.value ?? 0) + (mounted.summary.distanceM.value ?? 0), 6);
    expect(s.distanceM.sd).toBeCloseTo((pocket.summary.distanceM.sd ?? 0) + (mounted.summary.distanceM.sd ?? 0), 6);
    const confs = [pocket.summary.distanceM.confidence, mounted.summary.distanceM.confidence];
    expect(s.distanceM.confidence).toBe(confs.includes('low') ? 'low' : confs.includes('medium') ? 'medium' : 'high');
    expect(s.cornerCount).toBe(pocket.summary.corners.count + mounted.summary.corners.count + nognss.summary.corners.count);
    expect(s.movingTimeS).toBeCloseTo(pocket.summary.durations.movingTimeS + mounted.summary.durations.movingTimeS + nognss.summary.durations.movingTimeS, 6);
    // the lean record is one ride's own value, medium+ only
    const leftCandidates = [pocket, mounted, nognss].filter((r) => r.summary.lean.maxLeftRad.confidence === 'high' || r.summary.lean.maxLeftRad.confidence === 'medium');
    const best = leftCandidates.sort((a, b) => (b.summary.lean.maxLeftRad.value ?? 0) - (a.summary.lean.maxLeftRad.value ?? 0))[0];
    expect(s.maxLeanLeftRad).toEqual(best ? best.summary.lean.maxLeftRad : { value: null, confidence: null, sd: null });
    // ...and the record ride's own bike lean rides along with it (v1.8), never another ride's
    expect(s.recordBikeLean.left).toEqual(best?.summary.lean.bike ? best.summary.lean.bike.maxLeftRad : { value: null, confidence: null, sd: null });
    expect(s).not.toHaveProperty('maxSpeedMps');
    db.close();
  });

  it('returns {0, high, 0} totals for no rides', async () => {
    const { db, rides } = await setup();
    const s = await rides.getPersonalStats({});
    expect(s.distanceM).toEqual({ value: 0, confidence: 'high', sd: 0 });
    expect(s.rideCount).toBe(0);
    expect(s.longestRide).toBeNull();
    expect(s.longestByDistance).toBeNull();
    db.close();
  });

  it('never reports a confident 0 when rides exist but none has a GPS distance (audit H4)', async () => {
    const { db, rides } = await setup();
    await rides.saveRideResult(fixtureRideResult('no-gnss'), { bikeId: null, isSelfTest: false });
    const s = await rides.getPersonalStats({});
    expect(s.rideCount).toBe(1);
    expect(s.distanceM).toEqual({ value: null, confidence: null, sd: null });
    expect(s.ridesWithUnknownDistance).toBe(1);
    expect(s.longestByDistance).toBeNull();
    db.close();
  });

  it('longest by distance is the farthest reliable ride, separate from the longest by time (audit H2)', async () => {
    const { db, rides } = await setup();
    const pocket = fixtureRideResult('pocket-twisty');
    const mounted = fixtureRideResult('mounted-twisty');
    for (const r of [pocket, mounted, fixtureRideResult('no-gnss')]) await rides.saveRideResult(r, { bikeId: null, isSelfTest: false });
    const s = await rides.getPersonalStats({});
    const reliable = [pocket, mounted].filter((r) => r.summary.distanceM.confidence === 'high' || r.summary.distanceM.confidence === 'medium');
    const far = reliable.sort((a, b) => (b.summary.distanceM.value ?? 0) - (a.summary.distanceM.value ?? 0))[0];
    expect(s.longestByDistance?.rideId ?? null).toBe(far?.summary.rideId ?? null);
    if (far) expect(s.longestByDistance?.distanceM).toEqual(far.summary.distanceM);
    db.close();
  });

  it('trend buckets disclose rides without GPS distance and stay unknown, not 0 (audit M5)', async () => {
    const { db, rides } = await setup();
    const t0 = fixtureRideResult('no-gnss');
    await rides.saveRideResult(withIdAndStart(t0, '0192dddd-0000-7000-8000-000000000001', '2026-10-13T04:00:00.000Z'), { bikeId: null, isSelfTest: false });
    const t = await rides.getTrends({ from: '2026-10-12T00:00:00.000Z', to: '2026-10-19T00:00:00.000Z' }, 'week');
    const wk = t.find((b) => b.start === '2026-10-12');
    expect(wk?.rideCount).toBe(1);
    expect(wk?.ridesWithUnknownDistance).toBe(1);
    expect(wk?.distanceM.value).toBeNull();
    db.close();
  });

  it('buckets trends by local week (Monday start, ride timezone) and fills empty weeks', async () => {
    const { db, rides } = await setup();
    const base = fixtureRideResult('pocket-twisty');
    // 2026-10-04 20:00Z = Monday 5 Oct 01:30 IST → belongs to the week of 5 Oct, not 28 Sep.
    await rides.saveRideResult(withIdAndStart(base, '0192cccc-0000-7000-8000-000000000001', '2026-10-04T20:00:00.000Z'), { bikeId: null, isSelfTest: false });
    await rides.saveRideResult(withIdAndStart(base, '0192cccc-0000-7000-8000-000000000002', '2026-10-15T04:00:00.000Z'), { bikeId: null, isSelfTest: false });
    const t = await rides.getTrends({ from: '2026-09-28T00:00:00.000Z', to: '2026-10-20T00:00:00.000Z' }, 'week');
    expect(t.map((b) => [b.start, b.rideCount])).toEqual([
      ['2026-09-28', 0],
      ['2026-10-05', 1],
      ['2026-10-12', 1],
      ['2026-10-19', 0],
    ]);
    expect(t[1]?.distanceM.value).toBeCloseTo(base.summary.distanceM.value ?? 0, 6);
    db.close();
  });
});

describe('helpers', () => {
  it('sumMeasured uses the minimum confidence and drops sd when any is unknown', () => {
    expect(
      sumMeasured([
        { value: 10, confidence: 'high', sd: 1 },
        { value: 5, confidence: 'medium', sd: null },
        { value: null, confidence: null, sd: null },
      ]),
    ).toEqual({ total: { value: 15, confidence: 'medium', sd: null }, unknown: 1 });
    expect(sumMeasured([])).toEqual({ total: { value: 0, confidence: 'high', sd: 0 }, unknown: 0 });
    expect(sumMeasured([{ value: null, confidence: null, sd: null }])).toEqual({ total: { value: null, confidence: null, sd: null }, unknown: 1 });
  });

  it('bucketStart handles months and falls back to the device zone for an unknown timezone', () => {
    expect(bucketStart('2026-10-31T20:00:00.000Z', 'Asia/Kolkata', 'month')).toBe('2026-11-01');
    expect(bucketStart('2026-10-07T10:00:00.000Z', 'Not/AZone', 'week')).toMatch(/^2026-10-0[5-7]$/);
  });
});
