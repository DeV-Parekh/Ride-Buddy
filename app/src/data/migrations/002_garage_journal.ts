import type { Db } from '../db';

/**
 * Migration 2 (2026-11-03): A1 fuel log + odometer readings, A2 maintenance + documents, A9 ride journal + photos
 * (docs/research/features.md §5). Names follow CONTRACTS §10 (snake_case plural tables, `user_id` NULL until the
 * Phase 3 sign-in claims local rows, `sync_state`), so the tables in CONTRACTS §10.1 can sync 1:1 later.
 * `ride_photos` is device-only (photo files never leave the phone in v1). Never edit a shipped migration.
 */
export async function up(db: Db): Promise<void> {
  await db.exec(`
CREATE TABLE fuel_logs (
  id TEXT PRIMARY KEY, user_id TEXT, bike_id TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  filled_at TEXT NOT NULL,
  litres REAL NOT NULL CHECK (litres > 0 AND litres <= 100),
  price_total REAL CHECK (price_total IS NULL OR (price_total >= 0 AND price_total <= 1000000)),
  currency TEXT NOT NULL DEFAULT 'INR',
  is_full INTEGER NOT NULL CHECK (is_full IN (0, 1)),
  odometer_km REAL CHECK (odometer_km IS NULL OR (odometer_km >= 0 AND odometer_km < 10000000)),
  odometer_resolution_km REAL CHECK (odometer_resolution_km IS NULL OR odometer_resolution_km IN (0.1, 1)),
  note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE INDEX fuel_logs_bike_time ON fuel_logs (bike_id, filled_at) WHERE deleted_at IS NULL;

CREATE TABLE odometer_readings (
  id TEXT PRIMARY KEY, user_id TEXT, bike_id TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  read_at TEXT NOT NULL,
  meter TEXT NOT NULL CHECK (meter IN ('ODOMETER','TRIP')),
  value_km REAL NOT NULL CHECK (value_km >= 0 AND value_km < 10000000),
  resolution_km REAL NOT NULL CHECK (resolution_km IN (0.1, 1)),
  ride_id TEXT REFERENCES rides(id) ON DELETE CASCADE,
  ride_role TEXT CHECK (ride_role IS NULL OR ride_role IN ('RIDE_START','RIDE_END')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL',
  CHECK ((ride_id IS NULL) = (ride_role IS NULL)));
CREATE INDEX odometer_readings_bike_time ON odometer_readings (bike_id, read_at) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX odometer_readings_ride_role ON odometer_readings (ride_id, ride_role) WHERE ride_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE maintenance_items (
  id TEXT PRIMARY KEY, user_id TEXT, bike_id TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('CHAIN_LUBE','ENGINE_OIL','AIR_FILTER','TYRES','BRAKE_PADS','BRAKE_FLUID','COOLANT','GENERAL_SERVICE','CUSTOM')),
  label TEXT NOT NULL,
  interval_km REAL CHECK (interval_km IS NULL OR (interval_km > 0 AND interval_km <= 200000)),
  interval_days INTEGER CHECK (interval_days IS NULL OR (interval_days > 0 AND interval_days <= 3650)),
  interval_source TEXT NOT NULL CHECK (interval_source IN ('GENERIC','RIDER')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  notified_for TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE INDEX maintenance_items_bike ON maintenance_items (bike_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX maintenance_items_bike_kind ON maintenance_items (bike_id, kind) WHERE kind <> 'CUSTOM' AND deleted_at IS NULL;

CREATE TABLE maintenance_events (
  id TEXT PRIMARY KEY, user_id TEXT,
  item_id TEXT NOT NULL REFERENCES maintenance_items(id) ON DELETE CASCADE,
  bike_id TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  done_at TEXT NOT NULL,
  odometer_km REAL CHECK (odometer_km IS NULL OR (odometer_km >= 0 AND odometer_km < 10000000)),
  note TEXT,
  created_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE INDEX maintenance_events_item_time ON maintenance_events (item_id, done_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE documents (
  id TEXT PRIMARY KEY, user_id TEXT, bike_id TEXT REFERENCES bikes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('INSURANCE','PUC','RC','LICENCE','OTHER')),
  label TEXT,
  expires_on TEXT NOT NULL CHECK (expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE INDEX documents_expiry ON documents (expires_on) WHERE deleted_at IS NULL;

CREATE TABLE ride_journal (
  ride_id TEXT PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE, user_id TEXT,
  notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 4000),
  tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  updated_at TEXT NOT NULL, sync_state TEXT NOT NULL DEFAULT 'LOCAL');

CREATE TABLE ride_photos (
  id TEXT PRIMARY KEY, ride_id TEXT NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  width INTEGER, height INTEGER,
  taken_at TEXT,
  offset_s REAL,
  created_at TEXT NOT NULL);
CREATE INDEX ride_photos_ride ON ride_photos (ride_id, created_at);
`);
}
