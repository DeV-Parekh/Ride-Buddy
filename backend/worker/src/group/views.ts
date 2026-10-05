/** Builders for the wire shapes of CONTRACTS §7.4 and §8 from stored records. */
import { iso } from "./archive";
import type { AlertRecord, RideRecord } from "./store";
import type { Alert, GroupRideView, LivePosition, WirePosition } from "./types";

export function wirePosition(pos: LivePosition | null): WirePosition | null {
  if (!pos) return null;
  return {
    tsMs: pos.tsMs,
    lat: pos.lat,
    lon: pos.lon,
    hAccM: pos.hAccM,
    speedMps: pos.speedMps,
    courseRad: pos.courseRad,
    moving: pos.moving,
    batteryPct: pos.batteryPct,
  };
}

export function groupRideView(ride: RideRecord): GroupRideView {
  return {
    id: ride.id,
    name: ride.name,
    status: ride.status,
    leaderUserId: ride.leaderUserId,
    createdAt: iso(ride.createdAtMs),
    endedAt: ride.endedAtMs === null ? null : iso(ride.endedAtMs),
    config: { driftThresholdM: ride.config.driftThresholdM, offlineAlertAfterS: ride.config.offlineAlertAfterS },
  };
}

/** The contract's `Alert` (internal bookkeeping such as push state is not sent). */
export function publicAlert(record: AlertRecord): Alert {
  const alert: Alert = {
    alertId: record.alertId,
    kind: record.kind,
    subjectUserId: record.subjectUserId,
    raisedBy: record.raisedBy,
    raisedAtMs: record.raisedAtMs,
    details: record.details,
    ackedBy: record.ackedBy,
    active: record.active,
  };
  if (record.reason !== undefined) alert.reason = record.reason;
  if (record.note !== undefined) alert.note = record.note;
  if (record.lat !== undefined) alert.lat = record.lat;
  if (record.lon !== undefined) alert.lon = record.lon;
  return alert;
}
