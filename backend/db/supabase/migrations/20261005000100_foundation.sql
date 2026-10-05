-- Ride Buddy - foundation: extensions, schemas, privileges, shared helpers.
--
-- Security model (docs/research/db.md §1.2-§1.3):
--   * Nothing in `public` is reachable by anon/authenticated/service_role unless a later migration
--     grants it explicitly. We revoke Supabase's default grants instead of relying on project
--     settings, because those defaults are changing.
--   * `private` is NOT in the PostgREST exposed schemas (config.toml api.schemas). It holds
--     SECURITY DEFINER implementations, RLS helpers and internal queues.
--   * Every function: `set search_path = ''` and fully-qualified names; EXECUTE revoked from PUBLIC.

-- ---------------------------------------------------------------------------------------------
-- Default privileges: deny by default.
-- ---------------------------------------------------------------------------------------------
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated, service_role;
-- Postgres itself also grants EXECUTE on every new function to PUBLIC. That built-in default
-- can only be removed globally (not per schema), which would also strip PUBLIC EXECUTE from
-- extensions created later (PostGIS, pgTAP) and break them for the API roles. So instead every
-- function below and in later migrations carries an explicit `revoke execute ... from public`,
-- and tests/database/010_schema_guards.test.sql fails if one is missing.

-- ---------------------------------------------------------------------------------------------
-- Extensions (never in `public`: spatial_ref_sys would be exposed through the API).
-- ---------------------------------------------------------------------------------------------
create schema if not exists extensions;
create extension if not exists postgis with schema extensions;

-- ---------------------------------------------------------------------------------------------
-- Private schema.
-- ---------------------------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
-- USAGE lets RLS policies (evaluated as the caller) call the few helpers granted below, and lets
-- the Worker reach the R2 outbox. It grants nothing on the objects inside by itself.
grant usage on schema private to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- Shared helpers.
-- ---------------------------------------------------------------------------------------------

-- Keeps updated_at honest without depending on the moddatetime extension.
create function private.touch_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end
$$;
revoke execute on function private.touch_updated_at() from public;

-- Raises an error that PostgREST turns into an HTTP response with our CONTRACTS §12 code.
-- PostgREST: SQLSTATE 'PGRST' + JSON message {code,message,details,hint} + JSON detail {status}.
-- supabase-js surfaces it as error.code / error.message / error.details.
create function private.raise_api_error(p_code text, p_status integer, p_message text, p_details jsonb default '{}'::jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise sqlstate 'PGRST' using
    message = pg_catalog.jsonb_build_object(
      'code', p_code, 'message', p_message, 'details', coalesce(p_details, '{}'::jsonb), 'hint', null)::text,
    detail = pg_catalog.jsonb_build_object('status', p_status, 'headers', '{}'::jsonb)::text;
end
$$;
revoke execute on function private.raise_api_error(text, integer, text, jsonb) from public;

-- The caller's user id, refusing missing and anonymous identities (CONTRACTS §9:
-- anonymous JWTs are never accepted). Used by every RPC.
create function private.require_user() returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    raise exception 'anonymous users cannot use this function' using errcode = '42501';
  end if;
  return v_uid;
end
$$;
revoke execute on function private.require_user() from public;

-- True when `p` is a JSON number (used by payload validation).
create function private.is_json_number(p jsonb) returns boolean
language sql
immutable
set search_path = ''
as $$ select p is not null and pg_catalog.jsonb_typeof(p) = 'number' $$;
revoke execute on function private.is_json_number(jsonb) from public;

-- True when `p` is an ISO 8601 UTC/offset timestamp string that Postgres can parse.
create function private.is_iso_timestamp(p jsonb) returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  if p is null or pg_catalog.jsonb_typeof(p) <> 'string' then
    return false;
  end if;
  if (p #>> '{}') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$' then
    return false;
  end if;
  perform (p #>> '{}')::timestamptz;
  return true;
exception when others then
  return false;
end
$$;
revoke execute on function private.is_iso_timestamp(jsonb) from public;

-- True when `p` is a JSON string holding a canonical lowercase UUID.
create function private.is_uuid_text(p jsonb) returns boolean
language sql
immutable
set search_path = ''
as $$
  select p is not null and pg_catalog.jsonb_typeof(p) = 'string'
     and (p #>> '{}') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$$;
revoke execute on function private.is_uuid_text(jsonb) from public;

-- ---------------------------------------------------------------------------------------------
-- Server secret and keyed pseudo-random values.
-- ---------------------------------------------------------------------------------------------
-- pgcrypto supplies hmac() and gen_random_bytes() (preinstalled in `extensions` on Supabase).
create extension if not exists pgcrypto with schema extensions;

-- One random 256-bit key per database, generated when this migration runs, so it is never in git
-- and differs between projects. Only the table owner (postgres) can read it: no role is granted
-- anything here and `private` is not exposed through the API.
create table private.server_secrets (
  name       text primary key check (name ~ '^[a-z_]{1,40}$'),
  key        bytea not null check (octet_length(key) >= 32),
  created_at timestamptz not null default now()
);
revoke all on private.server_secrets from public, anon, authenticated, service_role;
insert into private.server_secrets (name, key) values ('hmac', extensions.gen_random_bytes(32));

-- HMAC-SHA256 (RFC 2104) of p_message under the server key. Deterministic, so it is used where a
-- value must look random to others but stay the same when recomputed: privacy-zone masks, the
-- trimmed head/tail of shared routes and the erasure log's pseudonymous subject hash.
create function private.server_hmac(p_message text) returns bytea
language sql
stable
security definer
set search_path = ''
as $$
  select extensions.hmac(pg_catalog.convert_to(p_message, 'UTF8'), s.key, 'sha256')
    from private.server_secrets s
   where s.name = 'hmac'
$$;
revoke execute on function private.server_hmac(text) from public;

-- Uniform double in [0, 1) from the first 48 bits of HMAC(server key, p_message). Without the key
-- the value cannot be predicted; with the same message it is always the same.
create function private.keyed_unit(p_message text) returns double precision
language sql
stable
security definer
set search_path = ''
as $$
  select ('x' || pg_catalog.left(pg_catalog.encode(private.server_hmac(p_message), 'hex'), 12))::bit(48)::bigint
         / 281474976710656.0::double precision
$$;
revoke execute on function private.keyed_unit(text) from public;

-- ---------------------------------------------------------------------------------------------
-- Per-user quotas (free-tier protection, db.md §1.7). One rider, or one buggy client, must never
-- be able to fill the 500 MB database: Supabase then makes the whole project read-only for
-- everyone. The limits live in a table so an operator can tune them without a migration.
-- ---------------------------------------------------------------------------------------------
create table private.quota_limits (
  name        text primary key check (name ~ '^[a-zA-Z]{1,60}$'),
  max_value   bigint not null check (max_value >= 0),
  description text not null
);
revoke all on private.quota_limits from public, anon, authenticated, service_role;
insert into private.quota_limits (name, max_value, description) values
  ('ridesPerDay',               30,       'new rides per rider per UTC day'),
  ('rideSubmitsPerDay',         200,      'submit_ride calls per rider per UTC day, re-submits included'),
  ('rideSubmitBytesPerDay',     16777216, 'submit_ride payload bytes per rider per UTC day (every re-write leaves dead tuples until vacuum)'),
  ('rideStorageBytesPerUser',   25165824, 'stored bytes of a rider''s rides, corners and style profiles (24 MiB, about 280 long rides)'),
  ('styleProfileUpsertsPerDay', 50,       'upsert_style_profile calls per rider per UTC day'),
  ('privacyZoneChangesPerDay',  30,       'privacy-zone inserts, moves and deletes per rider per UTC day (each re-trims every ride)'),
  ('bikesPerUser',              20,       'bikes per rider'),
  ('devicesPerUser',            10,       'registered installs per rider (register_device evicts the oldest)'),
  ('consentsPerDay',            100,      'consent decisions per rider per rolling 24 h'),
  ('crashEventsPerDay',         20,       'crash events per rider per rolling 24 h'),
  ('obdSnapshotsPerDay',        100,      'OBD snapshots per rider per rolling 24 h'),
  ('dtcEventsPerDay',           100,      'DTC episodes per rider per rolling 24 h');

create function private.quota_limit(p_name text) returns bigint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_max bigint;
begin
  select q.max_value into v_max from private.quota_limits q where q.name = p_name;
  if v_max is null then
    raise exception 'unknown quota %', p_name using errcode = '22023';
  end if;
  return v_max;
end
$$;
revoke execute on function private.quota_limit(text) from public;

-- Usage per rider, quota and UTC day. purge_expired() removes rows older than a week.
create table private.usage_counters (
  user_id uuid not null references auth.users (id) on delete cascade,
  quota   text not null references private.quota_limits (name) on delete cascade,
  day     date not null,
  used    bigint not null check (used >= 0),
  primary key (user_id, quota, day)
);
create index usage_counters_quota_idx on private.usage_counters (quota);
create index usage_counters_day_idx on private.usage_counters (day);
revoke all on private.usage_counters from public, anon, authenticated, service_role;

-- Seconds until the next UTC midnight, when the daily counters start again.
create function private.seconds_to_utc_midnight() returns integer
language sql
stable
set search_path = ''
as $$
  select ceil(extract(epoch from (((now() at time zone 'UTC')::date + 1)::timestamp - (now() at time zone 'UTC'))))::integer
$$;
revoke execute on function private.seconds_to_utc_midnight() from public;

-- Adds p_amount to the rider's usage of p_quota for the current UTC day and raises RATE_LIMITED
-- (HTTP 429, CONTRACTS §12) when that takes it over the limit. The raise rolls the increment back
-- with the rest of the transaction, so refused calls do not use up the quota. The upsert locks
-- the counter row, so concurrent calls by one rider are counted exactly.
create function private.consume_quota(p_user_id uuid, p_quota text, p_amount bigint default 1) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit bigint := private.quota_limit(p_quota);
  v_used bigint;
begin
  insert into private.usage_counters as u (user_id, quota, day, used)
  values (p_user_id, p_quota, (now() at time zone 'UTC')::date, p_amount)
  on conflict (user_id, quota, day) do update set used = u.used + excluded.used
  returning u.used into v_used;
  if v_used > v_limit then
    perform private.raise_api_error('RATE_LIMITED', 429, 'daily limit reached: ' || p_quota,
      pg_catalog.jsonb_build_object('limit', p_quota, 'max', v_limit, 'retryAfterS', private.seconds_to_utc_midnight()));
  end if;
end
$$;
revoke execute on function private.consume_quota(uuid, text, bigint) from public;

-- Row-count trigger for rider-owned tables with a user_id column.
--   TG_ARGV[0] quota name; TG_ARGV[1] 'total' (rows owned) or 'day' (rows created in the last 24 h,
--   using created_at). An advisory lock per (table, rider) serialises concurrent inserts so the
--   count cannot be raced. Definer, so RLS cannot hide rows from the count.
create function private.enforce_row_quota() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quota text := tg_argv[0];
  v_limit bigint := private.quota_limit(tg_argv[0]);
  v_count bigint;
  v_oldest timestamptz;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(tg_table_schema || '.' || tg_table_name || ':' || new.user_id::text));
  if tg_argv[1] = 'day' then
    execute pg_catalog.format(
      'select count(*), min(created_at) from %I.%I where user_id = $1 and created_at > now() - interval ''1 day''',
      tg_table_schema, tg_table_name)
      into v_count, v_oldest using new.user_id;
    if v_count >= v_limit then
      -- The window frees a slot when its oldest row turns 24 h old.
      perform private.raise_api_error('RATE_LIMITED', 429, 'daily limit reached: ' || v_quota,
        pg_catalog.jsonb_build_object('limit', v_quota, 'max', v_limit,
          'retryAfterS', greatest(1, ceil(extract(epoch from v_oldest + interval '1 day' - now())))::integer));
    end if;
  else
    execute pg_catalog.format('select count(*) from %I.%I where user_id = $1', tg_table_schema, tg_table_name)
      into v_count using new.user_id;
    if v_count >= v_limit then
      raise exception 'at most % rows per user in % (%)', v_limit, tg_table_name, v_quota using errcode = '23514';
    end if;
  end if;
  return new;
end
$$;
revoke execute on function private.enforce_row_quota() from public;
