import type { Db } from './db';

/** Every table, children first, so a wipe never trips a foreign key. */
const TABLES = [
  'ride_photos',
  'ride_journal',
  'maintenance_events',
  'maintenance_items',
  'documents',
  'odometer_readings',
  'fuel_logs',
  'riding_style_profiles',
  'ride_corner_traces',
  'ride_corners',
  'rides',
  'bikes',
  'consents',
  'feature_flags',
  'settings',
  'app_meta',
] as const;

const JSON_COLUMNS: Record<string, readonly string[]> = {
  rides: ['summary', 'route_geojson', 'extras'],
  ride_corners: ['corners'],
  riding_style_profiles: ['profile'],
  settings: ['value_json'],
  ride_journal: ['tags'],
};

/**
 * Tables exported as row metadata only. Corner traces (migration 3) are bulky derived data (up to 1.5 MB per ride) that
 * re-analysing a ride's raw file recreates, so the export lists which corners had a trace but leaves the samples out.
 */
const METADATA_ONLY: Record<string, string> = {
  ride_corner_traces: 'SELECT ride_id, corner_index, schema_version, sample_count, bytes, pruned_at, created_at FROM ride_corner_traces',
};

export const EXPORT_NOTES: readonly string[] = [
  'Corner replay traces (ride_corner_traces) are listed without their samples: they are derived from the raw sensor files and recreated by re-analysing a ride.',
  'Raw sensor files are not included; export them per ride (Ride summary → Export debug recording).',
];

/**
 * "Export my data" (PHASE2_PLAN §2.4): every local row, with the JSON columns parsed back into objects, so the file
 * is readable and can be re-imported later. Raw sensor files are exported separately through the engine's debug
 * bundle; corner traces are exported as metadata only (`EXPORT_NOTES`).
 */
export async function exportAllData(db: Db, meta: { appVersion: string; exportedAt: string }): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {
    format: 'ride-buddy-export',
    formatVersion: 1,
    appVersion: meta.appVersion,
    exportedAt: meta.exportedAt,
    notes: EXPORT_NOTES,
  };
  for (const table of [...TABLES].reverse()) {
    const rows = await db.all<Record<string, unknown>>(METADATA_ONLY[table] ?? `SELECT * FROM ${table}`);
    const jsonCols = JSON_COLUMNS[table] ?? [];
    out[table] = rows.map((r) => {
      const copy: Record<string, unknown> = { ...r };
      for (const c of jsonCols) {
        const v = copy[c];
        if (typeof v === 'string') {
          try {
            copy[c] = JSON.parse(v);
          } catch {
            // keep the string as stored
          }
        }
      }
      return copy;
    });
  }
  return out;
}

/** "Delete all data": wipes every table in one transaction. The caller also deletes raw files in the engine. */
export async function wipeAllData(db: Db): Promise<void> {
  await db.tx(async (t) => {
    for (const table of TABLES) await t.run(`DELETE FROM ${table}`);
  });
}
