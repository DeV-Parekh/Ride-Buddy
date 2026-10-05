import type { RidingStyleProfile } from '@/engine/types';

import type { Db } from '../db';
import { newId } from '../ids';

export interface RideProfileEntry {
  rideId: string;
  startedAt: string;
  endedAtUtcMs: number;
  profile: RidingStyleProfile;
}

export interface StyleProfileRepository {
  getRideProfile(rideId: string): Promise<RidingStyleProfile | null>;
  getRolling(scope: 'ROLLING_30D' | 'ALL_TIME'): Promise<RidingStyleProfile | null>;
  /** Input for core's StyleAggregator: every RIDE profile except self-tests, oldest first. */
  listRideProfiles(): Promise<{ endedAtUtcMs: number; profileJson: string }[]>;
  /** RIDE profiles with ride times, oldest first, for trait trends. */
  listRideProfilesDetailed(range: { from?: string | undefined; to?: string | undefined }): Promise<RideProfileEntry[]>;
  saveRolling(p: RidingStyleProfile): Promise<void>;
  clearRolling(scope: 'ROLLING_30D' | 'ALL_TIME'): Promise<void>;
}

export function createStyleProfileRepository(db: Db): StyleProfileRepository {
  return {
    async getRideProfile(rideId) {
      const row = await db.first<{ profile: string }>("SELECT profile FROM riding_style_profiles WHERE ride_id = ? AND scope = 'RIDE'", [rideId]);
      return row ? (JSON.parse(row.profile) as RidingStyleProfile) : null;
    },
    async getRolling(scope) {
      const row = await db.first<{ profile: string }>('SELECT profile FROM riding_style_profiles WHERE scope = ?', [scope]);
      return row ? (JSON.parse(row.profile) as RidingStyleProfile) : null;
    },
    async listRideProfiles() {
      const rows = await db.all<{ ended_at: string; profile: string }>(
        `SELECT r.ended_at, p.profile FROM riding_style_profiles p JOIN rides r ON r.id = p.ride_id
         WHERE p.scope = 'RIDE' AND r.is_self_test = 0 AND r.deleted_at IS NULL ORDER BY r.ended_at ASC`,
      );
      return rows.map((r) => ({ endedAtUtcMs: new Date(r.ended_at).getTime(), profileJson: r.profile }));
    },
    async listRideProfilesDetailed(range) {
      const where = ["p.scope = 'RIDE'", 'r.is_self_test = 0', 'r.deleted_at IS NULL'];
      const params: string[] = [];
      if (range.from) {
        where.push('r.started_at >= ?');
        params.push(range.from);
      }
      if (range.to) {
        where.push('r.started_at < ?');
        params.push(range.to);
      }
      const rows = await db.all<{ id: string; started_at: string; ended_at: string; profile: string }>(
        `SELECT r.id, r.started_at, r.ended_at, p.profile FROM riding_style_profiles p JOIN rides r ON r.id = p.ride_id
         WHERE ${where.join(' AND ')} ORDER BY r.started_at ASC`,
        params,
      );
      return rows.map((r) => ({
        rideId: r.id,
        startedAt: r.started_at,
        endedAtUtcMs: new Date(r.ended_at).getTime(),
        profile: JSON.parse(r.profile) as RidingStyleProfile,
      }));
    },
    async saveRolling(p) {
      if (p.scope === 'RIDE') throw new Error('saveRolling takes ROLLING_30D or ALL_TIME profiles');
      await db.tx(async (t) => {
        await t.run('DELETE FROM riding_style_profiles WHERE scope = ?', [p.scope]);
        await t.run('INSERT INTO riding_style_profiles (id, scope, ride_id, computed_at, core_version, profile) VALUES (?, ?, NULL, ?, ?, ?)', [
          newId(),
          p.scope,
          p.computedAt,
          p.coreVersion,
          JSON.stringify(p),
        ]);
      });
    },
    async clearRolling(scope) {
      await db.run('DELETE FROM riding_style_profiles WHERE scope = ?', [scope]);
    },
  };
}
