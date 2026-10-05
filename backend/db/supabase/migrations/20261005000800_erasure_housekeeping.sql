-- Ride Buddy - account erasure (DPDP Act §8(7), §12) and housekeeping.
--
-- Erasure path (CONTRACTS §8 DELETE /v1/me): the Worker purges R2 and the live Durable Objects,
-- then deletes the auth user through the Supabase Admin API. Deleting the auth.users row:
--   1. fires private.erase_user_data() (BEFORE DELETE) which removes or scrubs the user's traces
--      in shared group-ride history, queues an R2 prefix delete as a safety net and writes a
--      pseudonymous erasure log entry;
--   2. cascades to every user-owned table (all user FKs are ON DELETE CASCADE), and sets the
--      shared references (group_rides.created_by, crews.created_by, event actor/subject,
--      obd_compat_reports.user_id) to NULL so other riders keep their history.
-- The same happens if an operator deletes the user from the Supabase dashboard.

-- Record that an erasure happened (DPDP Rules 6(1)(e)/8(3) appear to require one-year logs; needs
-- legal confirmation, db.md §1.9). No location, content or contact data; purged after 365 days.
-- subject_hash = HMAC-SHA256(server key, user id), not a plain hash: co-members and crew members
-- learned the user id from rosters and style cards, and with a plain sha256 anyone holding an old
-- id (or a copy of this table) could confirm the erasure. With the key only someone who can read
-- private.server_secrets can link a hash to an id, which still answers "did you erase me?".
-- It is PSEUDONYMOUS personal data, not anonymous: the DPDP notes must say so (db.md §1.9).
create table private.erasure_log (
  id           bigint generated always as identity primary key,
  subject_hash text not null check (subject_hash ~ '^[0-9a-f]{64}$'),
  erased_at    timestamptz not null default now(),
  inventory    jsonb not null default '{}'::jsonb
);
create index erasure_log_erased_at_idx on private.erasure_log (erased_at);
revoke all on private.erasure_log from public, anon, authenticated;
grant select on private.erasure_log to service_role;

create function private.erasure_subject_hash(p_user_id uuid) returns text
language sql
stable
security definer
set search_path = ''
as $$ select pg_catalog.encode(private.server_hmac('erasure:' || p_user_id::text), 'hex') $$;
revoke execute on function private.erasure_subject_hash(uuid) from public;

create function private.erase_user_data(p_user_id uuid) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inventory jsonb;
begin
  select pg_catalog.jsonb_build_object(
           'rides', (select count(*) from public.rides r where r.user_id = p_user_id),
           'rawSegments', (select count(*) from public.ride_raw_segments s join public.rides r on r.id = s.ride_id
                            where r.user_id = p_user_id),
           'groupRides', (select count(*) from public.group_ride_members m where m.user_id = p_user_id),
           'crews', (select count(*) from public.crew_members m where m.user_id = p_user_id))
    into v_inventory;

  -- Events ABOUT the user (their joins, presence, alerts, SOS locations, style cards) go entirely.
  delete from public.group_ride_events e where e.subject_user_id = p_user_id;
  -- Remaining events in rides they took part in may still mention their id inside the payload
  -- (acks, alert clears, drift component ids). The archived payload is the Worker's event object
  -- (CONTRACTS §7.4), so replace the id string with the nil UUID; actor/subject columns are set
  -- to NULL by their FKs.
  update public.group_ride_events e
     set payload = replace(e.payload::text, p_user_id::text, '00000000-0000-0000-0000-000000000000')::jsonb
   where e.group_ride_id in (select m.group_ride_id from public.group_ride_members m where m.user_id = p_user_id)
     and strpos(e.payload::text, p_user_id::text) > 0;

  -- Safety net for raw files the Worker might have missed (e.g. dashboard deletions).
  perform private.enqueue_r2_delete('PREFIX', 'raw/' || p_user_id || '/');

  -- The beta sign-up invitation holds the e-mail address: it goes too (re-joining needs a new one).
  delete from private.signup_allowlist l
   where l.email = (select lower(btrim(u.email)) from auth.users u where u.id = p_user_id);

  insert into private.erasure_log (subject_hash, inventory)
  values (private.erasure_subject_hash(p_user_id), v_inventory);
end
$$;
revoke execute on function private.erase_user_data(uuid) from public;

create function private.on_auth_user_deleted() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.erase_user_data(old.id);
  return old;
end
$$;
revoke execute on function private.on_auth_user_deleted() from public;

create trigger on_auth_user_deleted
  before delete on auth.users
  for each row execute function private.on_auth_user_deleted();

-- =============================================================================================
-- Worker-facing housekeeping (service_role only). Plain invoker functions: service_role has the
-- grants it needs on the private tables, nobody else can execute them.
-- =============================================================================================

-- Claims up to p_limit pending R2 deletions. A claim expires after 15 minutes, so a Worker that
-- crashes mid-batch does not lose work. SKIP LOCKED lets concurrent drains split the queue.
create function public.claim_r2_deletes(p_limit integer default 100)
returns table (id bigint, kind text, r2_key text, attempts integer)
language sql
volatile
security invoker
set search_path = ''
as $$
  update private.r2_delete_outbox o
     set claimed_at = now(), attempts = o.attempts + 1
   where o.id in (
     select x.id from private.r2_delete_outbox x
      where x.claimed_at is null or x.claimed_at < now() - interval '15 minutes'
      order by x.id
      limit least(greatest(coalesce(p_limit, 100), 1), 1000)
      for update skip locked)
  returning o.id, o.kind, o.r2_key, o.attempts
$$;
revoke execute on function public.claim_r2_deletes(integer) from public;
grant execute on function public.claim_r2_deletes(integer) to service_role;

create function public.complete_r2_deletes(p_ids bigint[]) returns integer
language sql
volatile
security invoker
set search_path = ''
as $$
  with d as (delete from private.r2_delete_outbox o where o.id = any (p_ids) returning 1)
  select count(*)::integer from d
$$;
revoke execute on function public.complete_r2_deletes(bigint[]) from public;
grant execute on function public.complete_r2_deletes(bigint[]) to service_role;

-- DPDP gates the Worker enforces (ARCHITECTURE §6): before adding a rider to a group ride it
-- checks the 18+ self-declaration and the latest group_location_sharing consent (a trigger on
-- group_ride_members is the backstop); before presigning a raw upload it checks raw_upload
-- (the ride_raw_segments trigger is the backstop). The Worker has no grant on consents, so a
-- definer function answers just these booleans.
create function private.group_ride_eligibility(p_user_id uuid) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'adultConfirmed', coalesce((select p.adult_confirmed from public.profiles p where p.id = p_user_id), false),
    'groupLocationSharingConsent', private.has_consent(p_user_id, 'group_location_sharing'),
    'rawUploadConsent', private.has_consent(p_user_id, 'raw_upload'))
$$;
revoke execute on function private.group_ride_eligibility(uuid) from public;
grant execute on function private.group_ride_eligibility(uuid) to service_role;

create function public.group_ride_eligibility(p_user_id uuid) returns jsonb
language sql stable security invoker set search_path = ''
as $$ select private.group_ride_eligibility(p_user_id) $$;
revoke execute on function public.group_ride_eligibility(uuid) from public;
grant execute on function public.group_ride_eligibility(uuid) to service_role;

-- Retention: erasure log 365 days; archived group-ride events 365 days (they can hold SOS and
-- last-known locations); quota usage counters 7 days. Returns what was removed.
create function private.purge_expired() returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_erasure integer;
  v_events integer;
  v_counters integer;
begin
  delete from private.erasure_log l where l.erased_at < now() - interval '365 days';
  get diagnostics v_erasure = row_count;
  delete from public.group_ride_events e where e.created_at < now() - interval '365 days';
  get diagnostics v_events = row_count;
  delete from private.usage_counters u where u.day < (now() at time zone 'UTC')::date - 7;
  get diagnostics v_counters = row_count;
  return pg_catalog.jsonb_build_object('erasureLog', v_erasure, 'groupRideEvents', v_events, 'usageCounters', v_counters);
end
$$;
revoke execute on function private.purge_expired() from public;
grant execute on function private.purge_expired() to service_role;

create function public.purge_expired() returns jsonb
language sql volatile security invoker set search_path = ''
as $$ select private.purge_expired() $$;
revoke execute on function public.purge_expired() from public;
grant execute on function public.purge_expired() to service_role;

-- Free-tier guard (db.md §1.7): database size and the largest relations. Alert at 350 MB
-- (500 MB limit minus project baseline, PostGIS and 20 % headroom). Also a cheap daily
-- keep-alive query against free-plan pausing.
create function private.db_budget() returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'databaseBytes', pg_catalog.pg_database_size(pg_catalog.current_database()),
    'alertAtBytes', 350 * 1024 * 1024,
    'limitBytes', 500 * 1024 * 1024,
    'largestRelations', (
      select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('relation', t.rel, 'bytes', t.bytes)
                                           order by t.bytes desc), '[]'::jsonb)
        from (select n.nspname || '.' || c.relname as rel, pg_catalog.pg_total_relation_size(c.oid) as bytes
                from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
               where c.relkind in ('r', 'm') and n.nspname in ('public', 'private', 'extensions')
               order by bytes desc limit 15) t))
$$;
revoke execute on function private.db_budget() from public;
grant execute on function private.db_budget() to service_role;

create function public.db_budget() returns jsonb
language sql stable security invoker set search_path = ''
as $$ select private.db_budget() $$;
revoke execute on function public.db_budget() from public;
grant execute on function public.db_budget() to service_role;

-- Schedule the purge daily with pg_cron where the extension exists (Supabase); locally it does
-- not, and the tests call private.purge_expired() directly.
do $$
begin
  if exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform cron.schedule('ridebuddy_purge_expired', '17 3 * * *', 'select private.purge_expired()');
  end if;
end
$$;
