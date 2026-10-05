-- Structural guards that keep holding as the schema grows: RLS everywhere, deny-by-default
-- grants, definer functions only in `private`, fixed search_path, indexed foreign keys and the
-- no-rankings rule (CONTRACTS §5.4). Discovered from the catalogs, so new objects are covered.
begin;
set local search_path = extensions, public;
select plan(20);

select is(
  array(select c.relname::text from pg_class c
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity
         order by 1),
  '{}'::text[], 'every table in public has row level security enabled');

select is(
  array(select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('public', 'private') and c.relkind in ('r', 'p')
           and not exists (select 1 from pg_constraint k where k.conrelid = c.oid and k.contype = 'p')
         order by 1),
  '{}'::text[], 'every table in public and private has a primary key');

select is(
  array(select p.oid::regprocedure::text from pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.prosecdef order by 1),
  '{}'::text[], 'no SECURITY DEFINER function in the exposed public schema (splinter 0029)');

select is(
  array(select p.oid::regprocedure::text from pg_proc p
         where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
           and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%')
         order by 1),
  '{}'::text[], 'every function in public and private pins its search_path (splinter 0011)');

select is(
  array(select p.oid::regprocedure::text from pg_proc p
         where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
           and has_function_privilege('public', p.oid, 'execute')
         order by 1),
  '{}'::text[], 'no function in public or private is executable by PUBLIC');

select is(
  array(select p.oid::regprocedure::text from pg_proc p
         where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
           and has_function_privilege('anon', p.oid, 'execute')
         order by 1),
  array['private.obd_compat_aggregate()'],
  'anon can execute nothing except the anonymous OBD compatibility aggregate');

select is(
  array(select c.relname || ':' || priv
          from pg_class c, unnest(array['select', 'insert', 'update', 'delete']) as priv
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'p')
           and (has_table_privilege('anon', c.oid, priv) or (priv <> 'delete' and has_any_column_privilege('anon', c.oid, priv)))
         order by 1),
  array['feature_flags:select', 'obd_compat_summary:select'],
  'anon can only read feature flags and the OBD compatibility summary');

select is(
  array(select c.relname::text from pg_class c
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
           and has_any_column_privilege('authenticated', c.oid, 'insert')
         order by 1),
  array['bikes', 'consents', 'crash_events', 'dtc_events', 'emergency_contacts',
        'obd_compat_reports', 'obd_snapshots', 'privacy_zones'],
  'authenticated may INSERT only into owner-managed tables (rides go through submit_ride, group data through the Worker)');

select is(
  array(select c.relname || ':' || priv
          from pg_class c, unnest(array['select', 'insert', 'update', 'delete']) as priv
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
           and (has_table_privilege('service_role', c.oid, priv) or (priv <> 'delete' and has_any_column_privilege('service_role', c.oid, priv)))
         order by 1),
  array['devices:select', 'feature_flags:insert', 'feature_flags:select', 'feature_flags:update',
        'group_ride_events:delete', 'group_ride_events:insert', 'group_ride_events:select', 'group_ride_events:update',
        'group_ride_members:delete', 'group_ride_members:insert', 'group_ride_members:select', 'group_ride_members:update',
        'group_rides:delete', 'group_rides:insert', 'group_rides:select', 'group_rides:update',
        'profiles:select',
        'ride_raw_segments:delete', 'ride_raw_segments:insert', 'ride_raw_segments:select', 'ride_raw_segments:update',
        'rides:select'],
  'the Worker (service_role) has exactly the table grants CONTRACTS §9 lists');

select ok(not has_column_privilege('authenticated', 'public.group_rides', 'invite_code', 'select'),
          'riders cannot read group-ride invite codes from the table (crew members could join live rides)');

select is(
  array(select c.relname || '.' || c2::text from pg_class c, unnest(array['server_secrets', 'signup_allowlist', 'app_settings',
                                                                          'quota_limits', 'usage_counters']) c2
         where c.relname = c2 and c.relnamespace = 'private'::regnamespace
           and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('authenticated', c.oid, 'select')
                or has_table_privilege('service_role', c.oid, 'select'))),
  '{}'::text[], 'the server secret, sign-up allowlist and quota tables are readable by no API role');

select is(
  array(select c.relname::text from pg_class c
         where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
           and not coalesce(c.reloptions @> array['security_invoker=true'], false)
         order by 1),
  '{}'::text[], 'every view in public is security_invoker, so RLS applies to the caller (splinter 0010)');

-- An FK is covered when an index starts with exactly its columns (any order), or a unique index
-- uses only FK columns (e.g. ride_corners: PK ride_id covers the (ride_id, user_id) FK).
select is(
  array(select k.conrelid::regclass || '(' || k.conname || ')'
          from pg_constraint k
         where k.contype = 'f'
           and k.connamespace in ('public'::regnamespace, 'private'::regnamespace)
           and not exists (
             select 1 from pg_index i
              where i.indrelid = k.conrelid
                and ((select array_agg(x order by x) from unnest((i.indkey::int2[])[0:cardinality(k.conkey) - 1]) x)
                       = (select array_agg(x order by x) from unnest(k.conkey) x)
                     or (i.indisunique and (i.indkey::int2[]) <@ k.conkey)))
         order by 1),
  '{}'::text[], 'every foreign key has a covering index (cascades and RLS filters never seq-scan)');

select is(
  array(select k.conrelid::regclass || '.' || a.attname
          from pg_constraint k
          join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
         where k.contype = 'f' and k.confrelid = 'auth.users'::regclass and k.confdeltype not in ('c', 'n')
         order by 1),
  '{}'::text[], 'every reference to auth.users cascades or sets null, so account deletion can never be blocked');

select is(
  array(select n.nspname || '.' || c.relname || '.' || a.attname
          from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('public', 'private') and a.attnum > 0 and not a.attisdropped
           and a.attname ~* '(rank|leaderboard|position)'
         order by 1),
  '{}'::text[], 'no rank / leaderboard / position columns anywhere (CONTRACTS §5.4)');

select is(
  array(select p.oid::regprocedure::text from pg_proc p
         where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
           and p.proname ~* '(rank|leaderboard|top_)'
         order by 1),
  '{}'::text[], 'no ranking functions (CONTRACTS §5.4)');

select is(
  (select n.nspname::text from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'postgis'),
  'extensions', 'PostGIS lives in the extensions schema');

select hasnt_table('public', 'spatial_ref_sys', 'spatial_ref_sys is not exposed through public');

select is(
  (select array_agg(key order by key) from public.feature_flags),
  array['crash_detection', 'group_rides', 'obd_bike_health', 'raw_upload', 'sentry', 'style_insights'],
  'the CONTRACTS §11 feature flags are seeded by the migration');

select results_eq(
  $$select key, enabled from public.feature_flags where key in ('obd_bike_health', 'crash_detection') order by key$$,
  $$values ('crash_detection'::text, false), ('obd_bike_health'::text, false)$$,
  'OBD Bike Health and crash detection default to OFF');

select * from finish();
rollback;
