import { migrate } from '@/data/migrations';
import { createMetaRepository } from '@/data/repositories/metaRepository';
import { createTestDb } from '@/test/betterSqliteDb';
import { fixtureRideResult, withIdAndStart } from '@/test/fixtures';
import { createRideRepository } from '@/data/repositories/rideRepository';

import { bundledDtcCount, dtcKind, explainDtc, isDtc } from './dtc';
import { GearEstimator } from './gear';
import { addDtcRead, loadDtcReads, loadGears, loadObdTrend, saveGears, trendNotes, type RideObdPoint } from './health';

describe('fault codes', () => {
  it('classifies generic and manufacturer codes by SAE J2012 structure', () => {
    expect(dtcKind('P0115')).toBe('generic');
    expect(dtcKind('P2135')).toBe('generic');
    expect(dtcKind('P1234')).toBe('manufacturer');
    expect(dtcKind('P3000')).toBe('manufacturer');
    expect(dtcKind('P33FF')).toBe('manufacturer');
    expect(dtcKind('P3400')).toBe('generic');
    expect(dtcKind('U0100')).toBe('generic');
    expect(dtcKind('C1234')).toBe('manufacturer');
    expect(dtcKind('B3001')).toBe('reserved');
    expect(isDtc('p0115')).toBe(true);
    expect(isDtc('P0G15')).toBe(false);
  });

  it('explains every bundled generic P0 code and marks manufacturer codes', () => {
    expect(bundledDtcCount()).toBeGreaterThan(3000);
    const ect = explainDtc('p0115');
    expect(ect.title).toBe('Engine Coolant Temperature Sensor 1 Circuit');
    expect(ect.summary).toMatch(/coolant temperature sensor/i);
    expect(ect.causes.length).toBeGreaterThan(0);
    const misfire = explainDtc('P0301');
    expect(misfire.title).toMatch(/Cylinder 1 Misfire/);
    const maker = explainDtc('P1693');
    expect(maker.kind).toBe('manufacturer');
    expect(maker.title).toBeNull();
    expect(maker.headline).toMatch(/Manufacturer code/);
    expect(explainDtc('U0100').headline).toMatch(/Generic code/);
    expect(explainDtc('XYZ').headline).toBe('Not a standard trouble code');
  });
});

/** A 5-speed bike: rpm per m/s per gear (≈ 1st 600 … 5th 190). */
const RATIOS = [600, 400, 300, 235, 190];

function rideGears(est: GearEstimator, seconds: number, gears: number[], noise = 0.005, seed = 1) {
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647 - 0.5;
  };
  let t = 0;
  for (const g of gears) {
    const k = RATIOS[g - 1] as number;
    for (let i = 0; i < seconds * 2; i++) {
      const v = 6 + (i % 20) * 0.6; // 6–17 m/s
      est.add(t, k * v * (1 + noise * rnd()), v);
      t += 500;
    }
    // a shift: clutch in, ratio jumps (not learned)
    est.add(t, 900, 8);
    t += 500;
  }
}

describe('gear from RPM vs speed', () => {
  it('learns the gears used and names the gear with honest confidence', () => {
    const est = new GearEstimator();
    expect(est.estimate(3000, 10, true)).toBeNull(); // nothing learned yet
    rideGears(est, 30, [1, 2, 3, 4, 5, 4, 3]);
    const g = est.learned();
    expect(g.ratios.length).toBe(5);
    g.ratios.forEach((r, i) => expect(Math.abs(r / (RATIOS[i] as number) - 1)).toBeLessThan(0.02));
    const third = est.estimate(300 * 12, 12, true);
    expect(third).toMatchObject({ gear: 3, gearsSeen: 5, confidence: 'high' });
    expect(est.estimate(300 * 12, 12, false)?.confidence).toBe('medium'); // GPS speed lags RPM
    expect(est.estimate(5000, 12, true)).toBeNull(); // between gears: clutch slipping / shifting
    expect(est.estimate(3000, 2, true)).toBeNull(); // too slow
    expect(est.estimate(null, 12, true)).toBeNull();
  });

  it('says how many gears it has seen and stays low with few', () => {
    const est = new GearEstimator();
    rideGears(est, 30, [3, 4]);
    const e = est.estimate(235 * 10, 10, true);
    expect(e).toMatchObject({ gear: 2, gearsSeen: 2, confidence: 'low' }); // really 4th: honest "of 2 seen", low
  });

  it('restores learned gears from a previous session', () => {
    const a = new GearEstimator();
    rideGears(a, 30, [1, 2, 3, 4, 5]);
    const b = new GearEstimator(a.learned());
    expect(b.learned().ratios.length).toBe(5);
    expect(b.estimate(400 * 9, 9, true)?.gear).toBe(2);
  });
});

describe('bike health records', () => {
  it('reads per-ride OBD figures of one bike and keeps code reads and gears in app_meta', async () => {
    const db = createTestDb();
    await migrate(db);
    const meta = createMetaRepository(db);
    const rides = createRideRepository(db);
    await db.run("INSERT INTO bikes (id, make, model, is_default, created_at, updated_at) VALUES ('b1', 'Royal Enfield', 'Guerrilla 450', 1, 'x', 'x')");
    const base = fixtureRideResult('pocket-twisty');
    for (let i = 0; i < 3; i++) {
      const r = withIdAndStart(base, `01928f3e-7c1a-7b4e-9a2d-3f5e6a7b9c0${i}`, `2026-11-0${i + 1}T08:00:00.000Z`);
      const withObd = { ...r, summary: { ...r.summary, obd: i === 1 ? null : { signalsRecorded: ['ENGINE_RPM'], coolantMaxC: 90 + i, batteryMinV: 13.1, dtcsSeen: i === 2 ? ['P0115'] : [] } } };
      await rides.saveRideResult(withObd, { bikeId: 'b1', isSelfTest: false });
    }
    const trend = await loadObdTrend(db, 'b1');
    expect(trend.map((p) => p.coolantMaxC)).toEqual([92, 90]);
    expect(trend[0]?.dtcsSeen).toEqual(['P0115']);
    expect(await loadObdTrend(db, null)).toEqual([]);
    expect(trendNotes(trend).map((n) => n.text).join(' ')).toMatch(/Learning your bike’s usual coolant.*P0115/s);

    await addDtcRead(meta, 'b1', { atIso: '2026-11-04T08:00:00Z', stored: ['P0115'], pending: [] });
    expect((await loadDtcReads(meta, 'b1')).length).toBe(1);
    expect(await loadDtcReads(meta, 'b2')).toEqual([]);
    await saveGears(meta, 'b1', { ratios: [600, 400], samples: 40 });
    expect(await loadGears(meta, 'b1')).toEqual({ ratios: [600, 400], samples: 40 });
    await meta.set('obd_gears:b1', '{"ratios":["x"]}');
    expect(await loadGears(meta, 'b1')).toBeNull();
    db.close();
  });

  it('flags a hot ride and a low voltage only against the bike’s own history', () => {
    const p = (c: number | null, v: number | null): RideObdPoint => ({ rideId: 'r', startedAt: '', coolantMaxC: c, batteryMinV: v, dtcsSeen: [], signalsRecorded: [] });
    const hot = trendNotes([p(104, 11.5), p(92, 13), p(93, 13), p(91, 13), p(92, 13), p(94, 13)]);
    expect(hot.find((n) => n.tone === 'warn' && /12 °C above your usual 92 °C/.test(n.text))).toBeTruthy();
    expect(hot.find((n) => n.tone === 'warn' && /11.5 V/.test(n.text))).toBeTruthy();
    const usual = trendNotes([p(93, 13.4), p(92, 13), p(93, 13), p(91, 13), p(92, 13), p(94, 13)]);
    expect(usual.every((n) => n.tone !== 'warn')).toBe(true);
    expect(trendNotes([])[0]?.text).toMatch(/No ride with engine data yet/);
  });
});
