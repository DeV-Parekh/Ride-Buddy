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

-- Uniform double in [0, 1) from the CSPRNG behind gen_random_uuid() (pg_strong_random), unlike
-- random(), whose xoshiro state is predictable from its outputs. Used where an attacker must not
-- guess the value (privacy-zone masks). A v4 UUID's first 48 bits are random.
create function private.random_unit() returns double precision
language sql
volatile
set search_path = ''
as $$
  select ('x' || left(replace(pg_catalog.gen_random_uuid()::text, '-', ''), 12))::bit(48)::bigint
         / 281474976710656.0::double precision
$$;
revoke execute on function private.random_unit() from public;
-- Called by the (invoker) privacy-zone trigger, which runs as the inserting user.
grant execute on function private.random_unit() to authenticated;
