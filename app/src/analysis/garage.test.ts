import {
  calibrateOdometer,
  FILL_LEVEL_SD_L,
  fuelReport,
  gnssCoverage,
  haversineM,
  monthSpend,
  pool,
  spanDistance,
  type Calibration,
  type FuelFill,
  type RideForDistance,
  type RideMeterPair,
} from './fuel';
import {
  dueStatus,
  documentState,
  estimateOdometer,
  kmSinceLowerBound,
  newlyDueKm,
  planNotifications,
  sortDue,
  UNCALIBRATED_LOWER_FACTOR,
  type MaintenanceItemLike,
  type RideDistance,
} from './maintenance';

const P0 = { lat: 13.0827, lon: 80.2707 };
/** A point `m` metres north of P0. */
const north = (m: number) => ({ lat: P0.lat + m / 111_195, lon: P0.lon });

function ride(id: string, startedAt: string, km: number | null, opts: { conf?: 'high' | 'medium' | 'low'; sdM?: number; start?: { lat: number; lon: number } | null; end?: { lat: number; lon: number } | null; minutes?: number } = {}): RideForDistance {
  const endedAt = new Date(new Date(startedAt).getTime() + (opts.minutes ?? 30) * 60_000).toISOString();
  return {
    id,
    startedAt,
    endedAt,
    distanceM: km == null ? { value: null, confidence: null, sd: null } : { value: km * 1000, confidence: opts.conf ?? 'high', sd: opts.sdM ?? km * 3 },
    start: opts.start === undefined ? P0 : opts.start,
    end: opts.end === undefined ? P0 : opts.end,
  };
}

function fill(id: string, at: string, litres: number, isFull: boolean, odo: number | null = null, price: number | null = null): FuelFill {
  return { id, filledAt: at, litres, priceTotal: price, isFull, odometerKm: odo, odometerResolutionKm: odo == null ? null : 1 };
}

describe('A1 mileage (tank to tank)', () => {
  it('needs two full fills; fills before the first full tank are unused; a single span is at most medium', () => {
    const fills = [fill('p0', '2026-10-01T08:00:00Z', 3, false, 1000), fill('f1', '2026-10-02T08:00:00Z', 8, true, 1100), fill('f2', '2026-10-10T08:00:00Z', 10, true, 1450, 1050)];
    const r = fuelReport(fills, [], null);
    expect(r.unusedLeadingFills).toBe(1);
    expect(r.spans).toHaveLength(1);
    const s = r.spans[0];
    expect(s?.litres).toBe(10);
    // Uncalibrated odometer: 350 km / 10 L, ± from fill level and the 3 % odometer allowance.
    expect(s?.kmPerL.value).toBeCloseTo(35, 6);
    const rel = Math.hypot((Math.SQRT2 * FILL_LEVEL_SD_L) / 10, Math.hypot(0.03, Math.hypot(0.3, 0.3) / 350));
    expect((s?.kmPerL.sd ?? 0) / 35).toBeCloseTo(rel, 6);
    expect(s?.kmPerL.confidence).toBe('medium');
    expect(s?.costPerKm.value).toBeCloseTo(1050 / 350, 6);
    expect(s?.distance?.source).toBe('ODOMETER');
  });

  it('partial fills add litres but never close a span (telescoping)', () => {
    const fills = [
      fill('f1', '2026-10-01T08:00:00Z', 10, true, 1000),
      fill('p1', '2026-10-03T08:00:00Z', 4, false, 1150),
      fill('p2', '2026-10-05T08:00:00Z', 3, false, 1250),
      fill('f2', '2026-10-07T08:00:00Z', 5, true, 1400),
    ];
    const r = fuelReport(fills, [], null);
    expect(r.spans).toHaveLength(1);
    expect(r.spans[0]?.litres).toBe(12);
    expect(r.spans[0]?.kmPerL.value).toBeCloseTo(400 / 12, 6);
    // Only the opening and closing fill levels count: √2·0.25 L, not √4·0.25 L.
    const fillRel = (Math.SQRT2 * 0.25) / 12;
    const distRel = Math.hypot(0.03, Math.hypot(0.3, 0.3) / 400);
    expect((r.spans[0]?.kmPerL.sd ?? 0) / (r.spans[0]?.kmPerL.value ?? 1)).toBeCloseTo(Math.hypot(fillRel, distRel), 6);
  });

  it('an open tank (partials after the last full) shows no number and says what closes it', () => {
    const r = fuelReport([fill('f1', '2026-10-01T08:00:00Z', 10, true, 1000), fill('p1', '2026-10-03T08:00:00Z', 4, false)], [], null);
    expect(r.spans).toHaveLength(0);
    expect(r.recent.value).toBeNull();
    expect(r.open).toEqual({ sinceFillId: 'f1', sinceAt: '2026-10-01T08:00:00Z', litresSince: 4, partialFills: 1 });
  });

  it('without odometer readings it uses GNSS only when the recorded rides cover the span', () => {
    const fills = [fill('f1', '2026-10-01T08:00:00Z', 10, true), fill('f2', '2026-10-09T08:00:00Z', 10, true)];
    const covered = [ride('r1', '2026-10-02T08:00:00Z', 150, { end: north(300) }), ride('r2', '2026-10-05T08:00:00Z', 200, { start: north(500), end: P0 })];
    const r = fuelReport(fills, covered, null);
    const s = r.spans[0];
    expect(s?.distance?.source).toBe('GNSS');
    // 350 km + the 200 m gap between the rides; sd = 1 % floor per ride (core sd 0.3 %) + half the gap.
    expect(s?.distance?.m).toBeCloseTo(350_000 + haversineM(north(300), north(500)), 0);
    expect(s?.distance?.sdM).toBeCloseTo(1500 + 2000 + haversineM(north(300), north(500)) / 2, 0);
    expect(s?.kmPerL.confidence).toBe('medium');

    const gap = [ride('r1', '2026-10-02T08:00:00Z', 150, { end: north(0) }), ride('r2', '2026-10-05T08:00:00Z', 200, { start: north(5000) })];
    const g = fuelReport(fills, gap, null).spans[0];
    expect(g?.kmPerL.value).toBeNull();
    expect(g?.reason).toMatch(/not recorded/);

    const lowRide = fuelReport(fills, [ride('r1', '2026-10-02T08:00:00Z', 150, { conf: 'low' })], null).spans[0];
    expect(lowRide?.kmPerL.value).toBeNull();
    expect(lowRide?.reason).toMatch(/no reliable GPS distance/);

    expect(fuelReport(fills, [], null).spans[0]?.reason).toMatch(/no distance/);
  });

  it('a ride that runs past the closing fill makes GNSS coverage unusable', () => {
    const fills = [fill('f1', '2026-10-01T08:00:00Z', 10, true), fill('f2', '2026-10-02T08:10:00Z', 10, true)];
    const r = fuelReport(fills, [ride('r1', '2026-10-02T08:00:00Z', 30, { minutes: 60 })], null);
    expect(r.spans[0]?.distance).toBeNull();
  });

  it('picks the more precise distance source and applies the calibration factor to odometer distance', () => {
    const cal: Calibration = { factor: 0.97, factorSd: 0.0097, odometerError: { value: 1 / 0.97 - 1, confidence: 'high', sd: 0.01 }, spanCount: 3, totalGnssKm: 80 };
    const a = fill('f1', '2026-10-01T08:00:00Z', 10, true, 1000);
    const b = fill('f2', '2026-10-09T08:00:00Z', 10, true, 1300);
    const d = spanDistance(a, b, [], cal).best;
    expect(d?.source).toBe('ODOMETER_CALIBRATED');
    expect(d?.m).toBeCloseTo(300 * 0.97 * 1000, 6);
    // With both a calibrated odometer (≈1.0 %) and full GNSS (1 %), the smaller relative sd wins.
    const both = spanDistance(a, b, [ride('r', '2026-10-02T08:00:00Z', 291, { sdM: 100 })], cal).best;
    expect(both?.source).toBe('GNSS');
    expect(spanDistance(fill('x', '2026-10-01T00:00:00Z', 5, true, 500), fill('y', '2026-10-02T00:00:00Z', 5, true, 400), [], null).reason).toMatch(/do not increase/);
  });

  it('hides spans with ± over 15 % (too little fuel) instead of showing a confident number', () => {
    const r = fuelReport([fill('f1', '2026-10-01T08:00:00Z', 10, true, 1000), fill('f2', '2026-10-01T09:00:00Z', 1.5, true, 1050)], [], null);
    expect(r.spans[0]?.kmPerL.value).toBeNull();
    expect(r.spans[0]?.reason).toMatch(/too little fuel/);
    expect(r.recent.value).toBeNull();
  });

  it('pools ≥ 3 GNSS/calibrated spans to high confidence with the fill error counted once per unbroken chain', () => {
    const fills = [
      fill('f1', '2026-10-01T08:00:00Z', 10, true, null, 1000),
      fill('f2', '2026-10-05T08:00:00Z', 12, true, null, 1200),
      fill('f3', '2026-10-09T08:00:00Z', 12, true, null, 1200),
      fill('f4', '2026-10-13T08:00:00Z', 12, true, null, 1200),
    ];
    const rides = [ride('r1', '2026-10-02T08:00:00Z', 420, { sdM: 300 }), ride('r2', '2026-10-06T08:00:00Z', 420, { sdM: 300 }), ride('r3', '2026-10-10T08:00:00Z', 420, { sdM: 300 })];
    const r = fuelReport(fills, rides, null);
    expect(r.spans.every((s) => s.kmPerL.confidence === 'medium')).toBe(true);
    expect(r.lifetime.spanCount).toBe(3);
    expect(r.lifetime.value).toBeCloseTo(1260 / 36, 6);
    const rel = Math.hypot((Math.SQRT2 * 0.25) / 36, (3 * 4200) / 1_260_000);
    expect((r.lifetime.sd ?? 0) / (r.lifetime.value ?? 1)).toBeCloseTo(rel, 6);
    expect(r.lifetime.confidence).toBe('high');
    expect(r.lifetime.costPerKm.value).toBeCloseTo(3600 / 1260, 6);
    // A broken chain (span 2 missing) counts the fill-level error twice.
    const broken = pool([r.spans[0], r.spans[2]].filter((s): s is NonNullable<typeof s> => s !== undefined));
    expect((broken.sd ?? 0) / (broken.value ?? 1)).toBeCloseTo(Math.hypot((2 * 0.25) / 24, 8400 / 840_000), 6);
    expect(broken.confidence).toBe('medium');
  });

  it('a raw (uncalibrated) odometer never reaches high, even pooled', () => {
    const fills = [0, 1, 2, 3].map((i) => fill(`f${i}`, `2026-10-0${i + 1}T08:00:00Z`, 30, true, 1000 + i * 1000));
    expect(fuelReport(fills, [], null).lifetime.confidence).toBe('medium');
  });

  it('sums the month spend from rider prices and counts fills without a price', () => {
    const fills = [fill('a', '2026-11-01T08:00:00', 5, true, null, 500), fill('b', '2026-11-20T08:00:00', 5, false, null, null), fill('c', '2026-10-31T08:00:00', 5, true, null, 400)];
    expect(monthSpend(fills, 2026, 10)).toEqual({ total: 500, fills: 2, fillsWithoutPrice: 1 });
  });
});

describe('A1 GNSS coverage', () => {
  it('requires every ride to have a start/end point once there is more than one ride', () => {
    expect(gnssCoverage([ride('a', '2026-10-01T00:00:00Z', 10, { end: null }), ride('b', '2026-10-02T00:00:00Z', 10)], 1000).covered).toBe(false);
    expect(gnssCoverage([ride('a', '2026-10-01T00:00:00Z', 10, { start: null, end: null })], 1000).covered).toBe(true);
    expect(gnssCoverage([], 1000).reason).toMatch(/no recorded rides/);
  });
});

describe('A1 odometer calibration', () => {
  const pair = (id: string, gnssKm: number, meterKm: number, sdM?: number): RideMeterPair => ({
    rideId: id,
    startKm: 100,
    endKm: 100 + meterKm,
    resolutionKm: 0.1,
    ride: ride(id, '2026-10-01T00:00:00Z', gnssKm, sdM === undefined ? {} : { sdM }),
  });

  it('shows nothing below 2 rides / 50 km and says how much is missing', () => {
    const one = calibrateOdometer([pair('a', 60, 62)]);
    expect(one.ok).toBe(false);
    if (!one.ok) {
      expect(one.spanCount).toBe(1);
      expect(one.reason).toMatch(/at least 2 rides/);
    }
    const short = calibrateOdometer([pair('a', 20, 20.6), pair('b', 20, 20.6)]);
    expect(short.ok).toBe(false);
    // Rides under 5 km are not used at all (reading resolution dominates).
    expect(calibrateOdometer([pair('a', 4, 4.1), pair('b', 60, 62)]).ok).toBe(false);
  });

  it('pools agreeing rides: a 3 % over-reading odometer reads +3 % ± ≈1 %', () => {
    const r = calibrateOdometer([pair('a', 30, 30.9), pair('b', 40, 41.2)]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.calibration.factor).toBeCloseTo(70 / 72.1, 6);
    expect(r.calibration.odometerError.value).toBeCloseTo(72.1 / 70 - 1, 6);
    const rel = Math.hypot(700 / 70_000, Math.sqrt(2 * (Math.SQRT2 * 0.1) ** 2) / 72.1);
    expect(r.calibration.factorSd / r.calibration.factor).toBeCloseTo(rel, 6);
    expect(r.calibration.odometerError.confidence).toBe('high');
  });

  it('refuses a number when the rides disagree (a typo in a reading)', () => {
    const r = calibrateOdometer([pair('a', 30, 30.9), pair('b', 40, 48)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/disagree/);
  });

  it('ignores rides whose GPS distance is low confidence', () => {
    const lowRide = { ...pair('b', 40, 41.2), ride: ride('b', '2026-10-01T00:00:00Z', 40, { conf: 'low' }) };
    expect(calibrateOdometer([pair('a', 30, 30.9), lowRide]).ok).toBe(false);
  });
});

describe('A2 odometer lower bound and due logic', () => {
  const rides = [
    { id: 'r1', startedAt: '2026-10-02T08:00:00Z', distanceM: { value: 100_000, confidence: 'high' as const, sd: 300 } },
    { id: 'r2', startedAt: '2026-10-04T08:00:00Z', distanceM: { value: null, confidence: null, sd: null } },
    { id: 'r3', startedAt: '2026-10-06T08:00:00Z', distanceM: { value: 50_000, confidence: 'medium' as const, sd: 100 }, tags: ['rain'] },
  ];

  it('is the last reading + GPS km since, reduced to a lower bound, and counts rides without distance', () => {
    const est = estimateOdometer([{ atIso: '2026-09-30T00:00:00Z', km: 4000 }, { atIso: '2026-10-01T00:00:00Z', km: 4010 }], rides, null);
    // (100 km − 2·1 km) + (50 km − 2·0.5 km), × 0.94 for an unchecked odometer.
    expect(est?.atLeastKm).toBeCloseTo(4010 + (98 + 49) * UNCALIBRATED_LOWER_FACTOR, 6);
    expect(est?.anchorKm).toBe(4010);
    expect(est?.ridesSince).toBe(3);
    expect(est?.ridesWithoutDistance).toBe(1);
    expect(estimateOdometer([], rides, null)).toBeNull();
    const cal: Calibration = { factor: 0.97, factorSd: 0.01, odometerError: { value: 0.03, confidence: 'high', sd: 0.01 }, spanCount: 2, totalGnssKm: 60 };
    expect(kmSinceLowerBound(rides, '2026-10-01T00:00:00Z', cal).km).toBeCloseTo((98 + 49) / 0.99, 6);
  });

  const item = (over: Partial<MaintenanceItemLike> = {}): MaintenanceItemLike => ({ id: 'i', kind: 'ENGINE_OIL', label: 'Oil', intervalKm: 5000, intervalDays: 365, enabled: true, ...over });

  it('is NOT_SET until the rider records when it was last done (never guessed)', () => {
    const s = dueStatus(item(), null, { odometer: null, rides, calibration: null, now: new Date('2026-10-10T00:00:00Z') });
    expect(s.state).toBe('NOT_SET');
    expect(s.kmLeftAtMost).toBeNull();
  });

  it('km part: due once the lower bound passes the interval; "km left" is an upper bound', () => {
    const now = new Date('2026-10-10T00:00:00Z');
    const odometer = { atLeastKm: 9000, anchorKm: 8900, anchorAt: '2026-10-05T00:00:00Z', ridesSince: 1, ridesWithoutDistance: 0 };
    const ok = dueStatus(item({ intervalDays: null }), { doneAt: '2026-09-01T00:00:00Z', odometerKm: 5000 }, { odometer, rides: [], calibration: null, now });
    expect(ok.state).toBe('OK');
    expect(ok.kmLeftAtMost).toBe(1000);
    const soon = dueStatus(item({ intervalDays: null }), { doneAt: '2026-09-01T00:00:00Z', odometerKm: 4500 }, { odometer, rides: [], calibration: null, now });
    expect(soon.state).toBe('SOON');
    const due = dueStatus(item({ intervalDays: null }), { doneAt: '2026-09-01T00:00:00Z', odometerKm: 3900 }, { odometer, rides: [], calibration: null, now });
    expect(due.state).toBe('DUE');
    expect(due.kmLeftAtMost).toBe(-100);
    // Without a done-at km, the GPS km since the done date is the lower bound.
    const gps = dueStatus(item({ intervalKm: 100, intervalDays: null }), { doneAt: '2026-10-01T00:00:00Z', odometerKm: null }, { odometer: null, rides, calibration: null, now });
    expect(gps.kmSinceAtLeast).toBeCloseTo(147 * UNCALIBRATED_LOWER_FACTOR, 6);
    expect(gps.state).toBe('DUE');
  });

  it('time part: exact days, SOON within 10 % / 7 days, DUE on the date (fake clock)', () => {
    const last = { doneAt: '2026-01-01T00:00:00.000Z', odometerKm: null };
    const at = (iso: string) => dueStatus(item({ intervalKm: null }), last, { odometer: null, rides: [], calibration: null, now: new Date(iso) });
    expect(at('2026-06-01T00:00:00Z').state).toBe('OK');
    expect(at('2026-12-01T00:00:00Z').state).toBe('SOON');
    expect(at('2026-12-01T00:00:00Z').daysLeft).toBe(31);
    expect(at('2027-01-01T00:00:00Z').state).toBe('DUE');
    expect(at('2026-06-01T00:00:00Z').dueAtIso).toBe('2027-01-01T00:00:00.000Z');
  });

  it('rain tag pulls the chain lube forward once ≥ 150 km are ridden since', () => {
    const chain = item({ kind: 'CHAIN_LUBE', intervalKm: 500, intervalDays: null });
    const now = new Date('2026-10-10T00:00:00Z');
    const wetRides: RideDistance[] = [
      { id: 'r1', startedAt: '2026-10-02T08:00:00Z', distanceM: { value: 100_000, confidence: 'high', sd: 300 } },
      { id: 'r3', startedAt: '2026-10-06T08:00:00Z', distanceM: { value: 80_000, confidence: 'high', sd: 100 }, tags: ['rain'] },
    ];
    const wet = dueStatus(chain, { doneAt: '2026-10-01T00:00:00Z', odometerKm: null }, { odometer: null, rides: wetRides, calibration: null, now });
    expect(wet.kmSinceAtLeast).toBeGreaterThanOrEqual(150);
    expect(wet.state).toBe('DUE');
    expect(wet.reasons).toContain('rode in rain since the last lube');
    const fewKm = dueStatus(chain, { doneAt: '2026-10-03T00:00:00Z', odometerKm: null }, { odometer: null, rides: wetRides, calibration: null, now });
    expect(fewKm.kmSinceAtLeast).toBeLessThan(150);
    expect(fewKm.state).toBe('OK');
  });

  it('sorts by how due, then by share of the interval used', () => {
    const mk = (id: string, state: 'DUE' | 'SOON' | 'OK' | 'NOT_SET', used: number) => ({ id, status: { itemId: id, state, used, kmLeftAtMost: null, kmSinceAtLeast: null, daysLeft: null, dueAtIso: null, reasons: [] } });
    expect(sortDue([mk('a', 'OK', 0.5), mk('b', 'NOT_SET', -1), mk('c', 'DUE', 1.2), mk('d', 'OK', 0.8), mk('e', 'SOON', 0.95)]).map((x) => x.id)).toEqual(['c', 'e', 'd', 'a', 'b']);
  });

  it('announces a km item once per service cycle', () => {
    const it1 = item({ id: 'x', intervalDays: null, intervalKm: 100 });
    const status = dueStatus(it1, { doneAt: '2026-10-01T00:00:00Z', odometerKm: null }, { odometer: null, rides, calibration: null, now: new Date('2026-10-10T00:00:00Z') });
    const row = { item: it1, status, last: { doneAt: '2026-10-01T00:00:00Z', odometerKm: null } };
    expect(newlyDueKm([{ ...row, notifiedFor: null }])).toEqual([{ itemId: 'x', cycleKey: '2026-10-01T00:00:00Z', label: 'Oil' }]);
    expect(newlyDueKm([{ ...row, notifiedFor: '2026-10-01T00:00:00Z' }])).toEqual([]);
  });
});

describe('A2 documents and notification planning', () => {
  it('classifies expiry by local calendar day', () => {
    const now = new Date(2026, 10, 3, 15, 0);
    expect(documentState('2026-11-02', now)).toBe('DUE');
    expect(documentState('2026-11-03', now)).toBe('SOON');
    expect(documentState('2026-12-03', now)).toBe('SOON');
    expect(documentState('2026-12-04', now)).toBe('OK');
    expect(documentState('2026-02-30', now)).toBe('NOT_SET');
  });

  it('plans 30/7/1/0-day document reminders at 09:00 local, only in the future, with stable ids', () => {
    const doc = [{ id: 'd1', kind: 'PUC' as const, label: null, expiresOn: '2026-11-10', bikeName: 'Guerrilla' }];
    const early = planNotifications(doc, [], new Date(2026, 10, 3, 8, 0));
    expect(early.map((p) => p.id)).toEqual(['doc-d1-7', 'doc-d1-1', 'doc-d1-0']);
    expect(early[0]?.at).toEqual(new Date(2026, 10, 3, 9, 0));
    expect(early[0]?.title).toBe('PUC certificate expires in 7 days');
    expect(early[2]?.title).toBe('PUC certificate expires today');
    // At 10:00 the 7-day reminder (09:00 today) is in the past and is not planned.
    const late = planNotifications(doc, [], new Date(2026, 10, 3, 10, 0));
    expect(late.map((p) => p.id)).toEqual(['doc-d1-1', 'doc-d1-0']);
  });

  it('time-based maintenance gets one reminder on its due date', () => {
    const now = new Date(2026, 0, 1, 8, 0);
    const it1: MaintenanceItemLike = { id: 'bf', kind: 'BRAKE_FLUID', label: 'Brake fluid', intervalKm: null, intervalDays: 730, enabled: true };
    const status = dueStatus(it1, { doneAt: new Date(2026, 0, 1, 7, 0).toISOString(), odometerKm: null }, { odometer: null, rides: [], calibration: null, now });
    const plans = planNotifications([], [{ item: it1, status, bikeName: 'Guerrilla' }], now);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.at).toEqual(new Date(2028, 0, 1, 9, 0));
  });
});
