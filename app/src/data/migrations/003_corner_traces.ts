import type { Db } from '../db';

/**
 * Migration 3 (2026-11-03): corner traces (CONTRACTS §5.5, core 0.3.0) move out of `rides.extras` into their own
 * table, one row per corner (docs/research/engine.md §13.1: up to 1.4 MB of traces per 3 h ride would otherwise be
 * read back with every `getRide`). Only the replay view reads this table, one corner at a time.
 *
 * - `trace` is the corner's trace JSON exactly as core wrote it; NULL once pruned (`pruned_at` set), so the replay can
 *   say "no longer kept" instead of "not recorded".
 * - `bytes` is the stored JSON length (ASCII, so characters = bytes); `sample_count` the trace's sample count.
 * - Rides saved before this migration (an app build that already parsed v1.9 results) have their traces moved here
 *   and removed from `rides.extras`, in the same transaction as the version bump.
 *
 * Local only: never synced (CONTRACTS §5.5). Never edit a shipped migration.
 */
export async function up(db: Db): Promise<void> {
  await db.exec(`
CREATE TABLE ride_corner_traces (
  ride_id TEXT NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
  corner_index INTEGER NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  trace TEXT,
  sample_count INTEGER NOT NULL CHECK (sample_count >= 0),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  pruned_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ride_id, corner_index),
  CHECK ((trace IS NULL) = (pruned_at IS NOT NULL)));

INSERT OR REPLACE INTO ride_corner_traces (ride_id, corner_index, schema_version, trace, sample_count, bytes, pruned_at, created_at)
SELECT r.id, CAST(json_extract(je.value, '$.cornerIndex') AS INTEGER), 1, je.value,
       COALESCE(length(json_extract(je.value, '$.confidence')), 0), length(je.value), NULL, r.created_at
FROM rides r, json_each(r.extras, '$.cornerTraces') je
WHERE r.extras IS NOT NULL AND json_valid(r.extras) AND json_type(r.extras, '$.cornerTraces') = 'array'
  AND json_type(je.value, '$.cornerIndex') = 'integer';

UPDATE rides SET extras = json_remove(extras, '$.cornerTraces')
WHERE extras IS NOT NULL AND json_valid(extras) AND json_type(extras, '$.cornerTraces') IS NOT NULL;
`);
}
