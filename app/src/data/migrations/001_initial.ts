import type { Db } from '../db';

/**
 * Migration 1: the local schema of PHASE2_PLAN §2.2. Table and column names match CONTRACTS §10 so Phase 3 sync
 * maps 1:1. Never edit a shipped migration; add a new one.
 */
export async function up(db: Db): Promise<void> {
  await db.exec(`
CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE feature_flags (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('default','local_override','remote')), updated_at TEXT NOT NULL);
CREATE TABLE consents (
  id TEXT PRIMARY KEY, user_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('ride_recording','group_location_sharing','raw_upload','crash_detection','crash_reporting')),
  granted INTEGER NOT NULL, notice_version TEXT NOT NULL, notice_sha256 TEXT, app_version TEXT, install_id TEXT,
  created_at TEXT NOT NULL, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE INDEX consents_purpose_created ON consents (purpose, created_at DESC);
CREATE TABLE bikes (
  id TEXT PRIMARY KEY, user_id TEXT, make TEXT NOT NULL, model TEXT NOT NULL, variant TEXT, year INTEGER,
  nickname TEXT, is_default INTEGER NOT NULL DEFAULT 0, obd_profile TEXT, catalog_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE UNIQUE INDEX bikes_one_default ON bikes (is_default) WHERE is_default = 1 AND deleted_at IS NULL;
CREATE TABLE rides (
  id TEXT PRIMARY KEY, user_id TEXT, bike_id TEXT REFERENCES bikes(id) ON DELETE SET NULL, group_ride_id TEXT,
  title TEXT, summary TEXT NOT NULL, route_geojson TEXT, extras TEXT,
  is_self_test INTEGER NOT NULL DEFAULT 0, raw_state TEXT NOT NULL DEFAULT 'ON_DEVICE' CHECK (raw_state IN ('ON_DEVICE','DELETED')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL', synced_at TEXT,
  started_at TEXT GENERATED ALWAYS AS (json_extract(summary,'$.startedAt')) STORED,
  ended_at TEXT GENERATED ALWAYS AS (json_extract(summary,'$.endedAt')) STORED,
  timezone TEXT GENERATED ALWAYS AS (json_extract(summary,'$.timezone')) STORED,
  distance_m REAL GENERATED ALWAYS AS (json_extract(summary,'$.distanceM.value')) STORED,
  moving_time_s REAL GENERATED ALWAYS AS (json_extract(summary,'$.durations.movingTimeS')) STORED,
  elapsed_s REAL GENERATED ALWAYS AS (json_extract(summary,'$.durations.elapsedS')) STORED,
  max_lean_left_rad REAL GENERATED ALWAYS AS (json_extract(summary,'$.lean.maxLeftRad.value')) STORED,
  max_lean_right_rad REAL GENERATED ALWAYS AS (json_extract(summary,'$.lean.maxRightRad.value')) STORED,
  corner_count INTEGER GENERATED ALWAYS AS (json_extract(summary,'$.corners.count')) STORED,
  overall_confidence TEXT GENERATED ALWAYS AS (json_extract(summary,'$.dataQuality.overallConfidence')) STORED,
  elevation_gain_m REAL GENERATED ALWAYS AS (json_extract(summary,'$.elevation.gainM.value')) STORED,
  lean_method TEXT GENERATED ALWAYS AS (json_extract(summary,'$.lean.method')) STORED,
  placement TEXT GENERATED ALWAYS AS (json_extract(summary,'$.placement.dominant')) STORED,
  app_version TEXT GENERATED ALWAYS AS (json_extract(summary,'$.device.appVersion')) STORED,
  engine_version TEXT GENERATED ALWAYS AS (json_extract(summary,'$.device.engineVersion')) STORED,
  core_version TEXT GENERATED ALWAYS AS (json_extract(summary,'$.device.coreVersion')) STORED,
  schema_version INTEGER GENERATED ALWAYS AS (json_extract(summary,'$.schemaVersion')) STORED);
CREATE INDEX rides_started_at ON rides (started_at DESC) WHERE deleted_at IS NULL;
CREATE TABLE ride_corners (ride_id TEXT PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE, user_id TEXT,
  schema_version INTEGER NOT NULL, corners TEXT NOT NULL, corner_count INTEGER NOT NULL);
CREATE TABLE riding_style_profiles (
  id TEXT PRIMARY KEY, user_id TEXT, scope TEXT NOT NULL CHECK (scope IN ('RIDE','ROLLING_30D','ALL_TIME')),
  ride_id TEXT REFERENCES rides(id) ON DELETE CASCADE, computed_at TEXT NOT NULL, core_version TEXT NOT NULL,
  profile TEXT NOT NULL, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE UNIQUE INDEX rsp_ride ON riding_style_profiles (ride_id) WHERE scope = 'RIDE';
CREATE UNIQUE INDEX rsp_rolling ON riding_style_profiles (scope) WHERE scope <> 'RIDE';
`);
}
