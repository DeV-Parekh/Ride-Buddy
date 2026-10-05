-- Minimal emulation of the parts of a Supabase project that our migrations depend on.
-- Applied ONLY to the throwaway local test cluster (harness/run-tests.sh), never to a real project.
--
-- Sources (docs/research/db.md §1.1, §4.1):
--   * roles: supabase/postgres migrations/db/init-scripts/00000000000000-initial-schema.sql
--     (anon/authenticated are NOLOGIN NOINHERIT, service_role is NOLOGIN NOINHERIT BYPASSRLS)
--   * auth.uid()/auth.role()/auth.jwt(): supabase/auth migrations 20220224000811 and 20220531120530
--   * default privileges: "Securing your API" guide - every new table/function/sequence in `public`
--     is granted to anon, authenticated and service_role. We reproduce that here so the tests prove
--     our first migration really revokes it.

\set ON_ERROR_STOP 1

-- Roles are cluster-wide; the harness applies this shim to more than one database.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
  -- Supabase also has `authenticator` (the PostgREST login role) that is granted the three roles.
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then
    create role authenticator noinherit login;
  end if;
end
$$;
grant anon, authenticated, service_role to authenticator;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role;

-- Only the columns our schema and tests touch. Supabase's real table has many more.
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  is_anonymous boolean not null default false,
  created_at timestamptz not null default now()
);

create function auth.uid() returns uuid
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

create function auth.role() returns text
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;

create function auth.jwt() returns jsonb
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;

grant execute on function auth.uid(), auth.role(), auth.jwt() to anon, authenticated, service_role;

-- Supabase pre-creates `extensions` and makes it usable by the API roles.
create schema extensions;
grant usage on schema extensions to anon, authenticated, service_role;
-- pgTAP is NOT created here: tests/database/000_setup.test.sql creates it after the migrations,
-- exactly as on a Supabase project, so the migrations' default-privilege changes apply to it.

-- Supabase's (legacy) default privileges on `public`.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
