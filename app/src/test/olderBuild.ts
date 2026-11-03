import type { Db } from '@/data/db';
import type { RideResult } from '@/engine/types';

/**
 * Writes a ride the way app builds before migration 3 did: the whole `extras` (including any v1.9 corner traces) in
 * `rides.extras`, corners in `ride_corners`. Used to test upgrades of databases written by older builds.
 */
export async function insertRideAsOlderBuild(db: Db, r: RideResult, opts: { createdAt?: string; isSelfTest?: boolean } = {}): Promise<void> {
  const now = opts.createdAt ?? '2026-10-05T00:00:00.000Z';
  await db.run(
    `INSERT INTO rides (id, bike_id, group_ride_id, summary, route_geojson, extras, is_self_test, created_at, updated_at) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
    [r.summary.rideId, JSON.stringify(r.summary), r.routeGeoJson ? JSON.stringify(r.routeGeoJson) : null, JSON.stringify(r.extras), opts.isSelfTest ? 1 : 0, now, now],
  );
  await db.run('INSERT INTO ride_corners (ride_id, schema_version, corners, corner_count) VALUES (?, 1, ?, ?)', [r.summary.rideId, JSON.stringify(r.corners), r.corners.length]);
}
