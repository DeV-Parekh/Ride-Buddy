import { calibrateOdometer, fuelReport, monthSpend, type CalibrationResult, type FuelReport, type RideMeterPair } from '@/analysis/fuel';
import {
  dueStatus,
  estimateOdometer,
  newlyDueKm,
  planNotifications,
  sortDue,
  type DueStatus,
  type LastDone,
  type OdometerAnchor,
  type OdometerEstimate,
  type PlannedNotification,
} from '@/analysis/maintenance';
import type { BikeRepository } from '@/data/repositories/bikeRepository';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import type { BikeRide, FuelLog, GarageRepository, MaintenanceEvent, MaintenanceItem, OdometerReading } from '@/data/repositories/garageRepository';

/** One bike's garage view: fuel, calibration, odometer lower bound and the due list (A1 + A2), from local data only. */
export interface BikeGarage {
  bikeId: string;
  fuel: FuelLog[];
  report: FuelReport;
  calibration: CalibrationResult;
  readings: OdometerReading[];
  odometer: OdometerEstimate | null;
  items: { item: MaintenanceItem; last: LastDone | null; status: DueStatus }[];
  events: MaintenanceEvent[];
  rides: BikeRide[];
  thisMonth: { total: number; fills: number; fillsWithoutPrice: number };
}

export function meterPairs(readings: readonly OdometerReading[], rides: readonly BikeRide[]): RideMeterPair[] {
  const byRide = new Map<string, { start?: OdometerReading; end?: OdometerReading }>();
  for (const r of readings) {
    if (!r.rideId || !r.rideRole) continue;
    const e = byRide.get(r.rideId) ?? {};
    if (r.rideRole === 'RIDE_START') e.start = r;
    else e.end = r;
    byRide.set(r.rideId, e);
  }
  const out: RideMeterPair[] = [];
  for (const ride of rides) {
    const e = byRide.get(ride.id);
    if (!e?.start || !e.end || e.start.meter !== e.end.meter) continue;
    out.push({ rideId: ride.id, startKm: e.start.valueKm, endKm: e.end.valueKm, resolutionKm: Math.max(e.start.resolutionKm, e.end.resolutionKm), ride });
  }
  return out;
}

export function odometerAnchors(readings: readonly OdometerReading[], fuel: readonly FuelLog[], events: readonly MaintenanceEvent[]): OdometerAnchor[] {
  return [
    // A reading at a ride's start is taken just before that ride's distance, so it anchors 1 ms earlier.
    ...readings
      .filter((r) => r.meter === 'ODOMETER')
      .map((r) => ({ atIso: r.rideRole === 'RIDE_START' ? new Date(new Date(r.readAt).getTime() - 1).toISOString() : r.readAt, km: r.valueKm })),
    ...fuel.filter((f) => f.odometerKm != null).map((f) => ({ atIso: f.filledAt, km: f.odometerKm ?? 0 })),
    ...events.filter((e) => e.odometerKm != null).map((e) => ({ atIso: e.doneAt, km: e.odometerKm ?? 0 })),
  ];
}

export async function loadBikeGarage(repo: GarageRepository, bikeId: string, now: Date): Promise<BikeGarage> {
  const [fuel, readings, items, events, rides] = await Promise.all([repo.listFuel(bikeId), repo.listReadings(bikeId), repo.listItems(bikeId), repo.listEvents(bikeId), repo.bikeRides(bikeId)]);
  const calibration = calibrateOdometer(meterPairs(readings, rides));
  const cal = calibration.ok ? calibration.calibration : null;
  const report = fuelReport(fuel, rides, cal);
  const odometer = estimateOdometer(odometerAnchors(readings, fuel, events), rides, cal);
  const rows = items.map((item) => {
    const ev = events.find((e) => e.itemId === item.id);
    const last: LastDone | null = ev ? { doneAt: ev.doneAt, odometerKm: ev.odometerKm } : null;
    return { item, last, status: dueStatus(item, last, { odometer, rides, calibration: cal, now }) };
  });
  return {
    bikeId,
    fuel,
    report,
    calibration,
    readings,
    odometer,
    items: sortDue(rows),
    events,
    rides,
    thisMonth: monthSpend(fuel, now.getFullYear(), now.getMonth()),
  };
}

/** Local notifications: the seam over expo-notifications (`localNotifications.ts`), faked in tests. */
export interface Notifier {
  /** Replaces every scheduled Ride Buddy reminder with `plans` (idempotent). */
  sync(plans: readonly PlannedNotification[]): Promise<void>;
  /** Shows one notification now. */
  showNow(title: string, body: string): Promise<void>;
  permission(): Promise<'granted' | 'denied' | 'undetermined' | 'unavailable'>;
  request(): Promise<'granted' | 'denied' | 'undetermined' | 'unavailable'>;
}

export const NoopNotifier: Notifier = {
  sync: () => Promise.resolve(),
  showNow: () => Promise.resolve(),
  permission: () => Promise.resolve('unavailable'),
  request: () => Promise.resolve('unavailable'),
};

/**
 * Re-plans every reminder from local data and announces km items that became due (once per service cycle). Runs on
 * app start and after a ride is saved — never during recording, and failures are swallowed by the caller.
 */
export async function syncReminders(deps: { garage: GarageRepository; bikes: BikeRepository; notifier: Notifier; now: Date; announceKm: boolean }): Promise<{ planned: number; announced: number }> {
  const bikes = await deps.bikes.list();
  const docs = await deps.garage.listDocuments();
  const maint: { item: MaintenanceItem; status: DueStatus; bikeName: string }[] = [];
  let announced = 0;
  for (const b of bikes) {
    const g = await loadBikeGarage(deps.garage, b.id, deps.now);
    const name = bikeLabel(b);
    for (const r of g.items) maint.push({ item: r.item, status: r.status, bikeName: name });
    if (deps.announceKm) {
      for (const d of newlyDueKm(g.items.map((r) => ({ ...r, notifiedFor: r.item.notifiedFor })))) {
        await deps.notifier.showNow(`${d.label} due`, `${d.label} on ${name} is due by distance (from the rides you recorded).`);
        await deps.garage.setNotifiedFor(d.itemId, d.cycleKey);
        announced++;
      }
    }
  }
  const plans = planNotifications(
    docs.map((d) => ({ id: d.id, kind: d.kind, label: d.label, expiresOn: d.expiresOn, bikeName: d.bikeId ? bikeLabel(bikes.find((b) => b.id === d.bikeId)) : null })),
    maint,
    deps.now,
  );
  await deps.notifier.sync(plans);
  return { planned: plans.length, announced };
}
