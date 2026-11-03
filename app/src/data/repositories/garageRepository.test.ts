import type { PlannedNotification } from '@/analysis/maintenance';
import { createTestDb } from '@/test/betterSqliteDb';
import { fixtureRideResult, withIdAndStart } from '@/test/fixtures';
import { loadBikeGarage, syncReminders, type Notifier } from '@/services/garageService';

import { migrate } from '../migrations';
import { exportAllData, wipeAllData } from '../privacy';
import { createBikeRepository } from './bikeRepository';
import { createGarageRepository } from './garageRepository';
import { createJournalRepository } from './journalRepository';
import { createRideRepository } from './rideRepository';

async function setup() {
  const db = createTestDb();
  await migrate(db);
  const bikes = createBikeRepository(db);
  const bikeId = await bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: 2026, nickname: null, catalogId: 're-guerrilla-450' });
  return { db, bikes, bikeId, garage: createGarageRepository(db), journal: createJournalRepository(db), rides: createRideRepository(db) };
}

class FakeNotifier implements Notifier {
  synced: PlannedNotification[][] = [];
  shown: string[] = [];
  sync(plans: readonly PlannedNotification[]) {
    this.synced.push([...plans]);
    return Promise.resolve();
  }
  showNow(title: string) {
    this.shown.push(title);
    return Promise.resolve();
  }
  permission() {
    return Promise.resolve('granted' as const);
  }
  request() {
    return Promise.resolve('granted' as const);
  }
}

describe('GarageRepository (A1/A2)', () => {
  it('saves, edits and lists fill-ups in time order and validates input', async () => {
    const { db, garage, bikeId } = await setup();
    const id = await garage.saveFuel({ bikeId, filledAt: '2026-10-05T08:00:00Z', litres: 10, priceTotal: 1050, isFull: true, odometerKm: 4120, odometerResolutionKm: 1 });
    await garage.saveFuel({ bikeId, filledAt: '2026-10-01T08:00:00Z', litres: 8, priceTotal: null, isFull: true, odometerKm: 3800.4, odometerResolutionKm: 0.1 });
    await garage.saveFuel({ id, bikeId, filledAt: '2026-10-05T08:00:00Z', litres: 10.5, priceTotal: 1100, isFull: true, odometerKm: 4120, odometerResolutionKm: 1 });
    const list = await garage.listFuel(bikeId);
    expect(list.map((f) => f.litres)).toEqual([8, 10.5]);
    expect(list[0]?.odometerResolutionKm).toBe(0.1);
    await expect(garage.saveFuel({ bikeId, filledAt: '2026-10-05T08:00:00Z', litres: 0, priceTotal: null, isFull: true, odometerKm: null, odometerResolutionKm: null })).rejects.toThrow(/Litres/);
    await expect(garage.saveFuel({ bikeId, filledAt: 'nope', litres: 5, priceTotal: null, isFull: true, odometerKm: null, odometerResolutionKm: null })).rejects.toThrow(/date/);
    await garage.deleteFuel(id);
    expect(await garage.listFuel(bikeId)).toHaveLength(1);
    db.close();
  });

  it('seeds the generic maintenance items once, labelled GENERIC, and marks edited intervals RIDER', async () => {
    const { db, garage, bikeId } = await setup();
    const first = await garage.listItems(bikeId);
    const again = await garage.listItems(bikeId);
    expect(first.length).toBe(8);
    expect(again.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.every((i) => i.intervalSource === 'GENERIC')).toBe(true);
    expect(first.find((i) => i.kind === 'COOLANT')?.enabled).toBe(false);
    const oil = first.find((i) => i.kind === 'ENGINE_OIL');
    if (!oil) throw new Error('no oil item');
    await garage.updateItem(oil.id, { intervalKm: 10000, intervalDays: 365, enabled: true });
    expect((await garage.listItems(bikeId)).find((i) => i.id === oil.id)).toMatchObject({ intervalKm: 10000, intervalSource: 'RIDER' });
    await expect(garage.updateItem(oil.id, { intervalKm: null, intervalDays: null, enabled: true })).rejects.toThrow(/distance or a time/);
    await expect(garage.recordDone({ itemId: oil.id, bikeId, doneAt: '2099-01-01T00:00:00Z', odometerKm: null })).rejects.toThrow(/future/);
    const custom = await garage.addCustomItem(bikeId, 'Fork oil', 20000, null);
    expect((await garage.listItems(bikeId)).find((i) => i.id === custom)?.kind).toBe('CUSTOM');
    db.close();
  });

  it('keeps one start and one end reading per ride (replace / clear)', async () => {
    const { db, garage, bikeId, rides } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await rides.saveRideResult(r, { bikeId, isSelfTest: false });
    const base = { rideId: r.summary.rideId, bikeId, meter: 'TRIP' as const, resolutionKm: 0.1 };
    await garage.setRideReading({ ...base, role: 'RIDE_START', readAt: r.summary.startedAt, valueKm: 12.3 });
    await garage.setRideReading({ ...base, role: 'RIDE_START', readAt: r.summary.startedAt, valueKm: 12.4 });
    await garage.setRideReading({ ...base, role: 'RIDE_END', readAt: r.summary.endedAt, valueKm: 18.5 });
    expect((await garage.listReadings(bikeId)).map((x) => [x.rideRole, x.valueKm])).toEqual([
      ['RIDE_START', 12.4],
      ['RIDE_END', 18.5],
    ]);
    await garage.setRideReading({ ...base, role: 'RIDE_END', readAt: r.summary.endedAt, valueKm: null });
    expect(await garage.listReadings(bikeId)).toHaveLength(1);
    db.close();
  });

  it('bikeRides returns this bike’s non-self-test rides with start/end and journal tags', async () => {
    const { db, garage, bikeId, rides, journal } = await setup();
    const a = fixtureRideResult('pocket-twisty');
    await rides.saveRideResult(a, { bikeId, isSelfTest: false });
    await rides.saveRideResult(withIdAndStart(fixtureRideResult('mounted-twisty'), '00000000-0000-4000-8000-0000000000aa', '2026-10-06T08:00:00.000Z'), { bikeId, isSelfTest: true });
    await rides.saveRideResult(withIdAndStart(fixtureRideResult('no-gnss'), '00000000-0000-4000-8000-0000000000bb', '2026-10-07T08:00:00.000Z'), { bikeId: null, isSelfTest: false });
    await journal.save(a.summary.rideId, 'wet ghat', ['rain', 'unknown']);
    const list = await garage.bikeRides(bikeId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: a.summary.rideId, tags: ['rain'], start: a.summary.route?.start, end: a.summary.route?.end });
    expect(list[0]?.distanceM).toEqual(a.summary.distanceM);
    db.close();
  });

  it('loadBikeGarage puts it together: odometer lower bound from the last reading + recorded rides', async () => {
    const { db, garage, bikeId, rides } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await garage.addReading({ bikeId, readAt: '2025-01-01T00:00:00.000Z', meter: 'ODOMETER', valueKm: 4000, resolutionKm: 1, rideId: null, rideRole: null });
    await rides.saveRideResult(r, { bikeId, isSelfTest: false });
    const g = await loadBikeGarage(garage, bikeId, new Date());
    expect(g.odometer?.anchorKm).toBe(4000);
    expect(g.odometer?.atLeastKm).toBeGreaterThan(4000);
    expect(g.odometer?.atLeastKm).toBeLessThan(4000 + (r.summary.distanceM.value ?? 0) / 1000);
    expect(g.calibration.ok).toBe(false);
    expect(g.items[0]?.status.state).toBe('NOT_SET');
    db.close();
  });

  it('documents: validated date, listed by expiry', async () => {
    const { db, garage, bikeId } = await setup();
    await garage.saveDocument({ bikeId, kind: 'PUC', label: null, expiresOn: '2027-02-01' });
    await garage.saveDocument({ bikeId: null, kind: 'LICENCE', label: null, expiresOn: '2026-12-01' });
    await expect(garage.saveDocument({ bikeId, kind: 'RC', label: null, expiresOn: '1/2/27' })).rejects.toThrow(/YYYY-MM-DD/);
    expect((await garage.listDocuments()).map((d) => d.kind)).toEqual(['LICENCE', 'PUC']);
    db.close();
  });
});

describe('syncReminders (A2 notifications)', () => {
  it('plans document reminders, announces a km item once per service cycle, and re-plans idempotently', async () => {
    const { db, garage, bikeId, bikes, rides } = await setup();
    const n = new FakeNotifier();
    const now = new Date();
    const exp = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 20);
    const p = (x: number) => String(x).padStart(2, '0');
    await garage.saveDocument({ bikeId, kind: 'INSURANCE', label: null, expiresOn: `${exp.getFullYear()}-${p(exp.getMonth() + 1)}-${p(exp.getDate())}` });
    const items = await garage.listItems(bikeId);
    const chain = items.find((i) => i.kind === 'CHAIN_LUBE');
    if (!chain) throw new Error('no chain item');
    await garage.updateItem(chain.id, { intervalKm: 1, intervalDays: null, enabled: true });
    await garage.recordDone({ itemId: chain.id, bikeId, doneAt: '2025-01-01T00:00:00.000Z', odometerKm: null });
    await rides.saveRideResult(fixtureRideResult('pocket-twisty'), { bikeId, isSelfTest: false });

    const r1 = await syncReminders({ garage, bikes, notifier: n, now, announceKm: true });
    expect(r1.announced).toBe(1);
    expect(n.shown).toEqual(['Chain clean & lube due']);
    expect(n.synced[0]?.map((x) => x.id)).toEqual([expect.stringMatching(/^doc-.*-7$/), expect.stringMatching(/^doc-.*-1$/), expect.stringMatching(/^doc-.*-0$/)]);
    const r2 = await syncReminders({ garage, bikes, notifier: n, now, announceKm: true });
    expect(r2.announced).toBe(0);
    expect(n.synced[1]).toEqual(n.synced[0]);
    db.close();
  });
});

describe('JournalRepository (A9) and privacy', () => {
  it('saves notes/tags, caps photos, cascades with the ride, and is part of export and wipe', async () => {
    const { db, journal, rides, garage, bikeId } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await rides.saveRideResult(r, { bikeId, isSelfTest: false });
    const id = r.summary.rideId;
    expect(await journal.get(id)).toEqual({ rideId: id, notes: '', tags: [], updatedAt: null });
    await journal.save(id, 'Nandi hills', ['pillion', 'rain', 'x']);
    expect((await journal.get(id)).tags).toEqual(['rain', 'pillion']);
    await expect(journal.save(id, 'x'.repeat(4001), [])).rejects.toThrow(/4000/);
    await journal.addPhoto({ rideId: id, fileName: 'a.jpg', width: 4000, height: 3000, takenAt: null, offsetS: 120 });
    await expect(journal.addPhoto({ rideId: id, fileName: '../evil.jpg', width: null, height: null, takenAt: null, offsetS: null })).rejects.toThrow(/file name/);
    for (let i = 1; i < 20; i++) await journal.addPhoto({ rideId: id, fileName: `p${i}.jpg`, width: null, height: null, takenAt: null, offsetS: null });
    await expect(journal.addPhoto({ rideId: id, fileName: 'p21.jpg', width: null, height: null, takenAt: null, offsetS: null })).rejects.toThrow(/20 photos/);
    await garage.saveFuel({ bikeId, filledAt: '2026-10-01T08:00:00Z', litres: 8, priceTotal: null, isFull: true, odometerKm: null, odometerResolutionKm: null });

    const dump = await exportAllData(db, { appVersion: 't', exportedAt: 'now' });
    expect((dump.ride_journal as { tags: unknown }[])[0]?.tags).toEqual(['rain', 'pillion']);
    expect(dump.fuel_logs as unknown[]).toHaveLength(1);
    expect(dump.ride_photos as unknown[]).toHaveLength(20);

    await rides.deleteRide(id);
    expect(await journal.listPhotos(id)).toEqual([]);
    expect(await journal.rideIdsWithPhotos()).toEqual([]);
    await wipeAllData(db);
    for (const t of ['fuel_logs', 'odometer_readings', 'maintenance_items', 'maintenance_events', 'documents', 'ride_journal', 'ride_photos']) {
      expect((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))?.n).toBe(0);
    }
    db.close();
  });
});
