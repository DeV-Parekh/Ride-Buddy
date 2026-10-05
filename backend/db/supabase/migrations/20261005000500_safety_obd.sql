-- Ride Buddy - safety and Bike Health: crash_events, obd_snapshots, dtc_events, obd_compat_reports.
--
-- * OBD: Postgres keeps only SPARSE snapshots (ride start, warm-up reached, ride end, DTC/MIL
--   change: ~3-5 rows per ride), never the 1 Hz stream, which stays in .rbr stream 8 (db.md §1.4).
-- * obd_compat_reports records which signals an adapter could read on which bike. It is the
--   community knowledge base for the `obd_bike_health` flag; it is exposed only as an aggregate
--   with no user ids (obd_compat_summary), and only for bikes reported by at least 3 riders.

-- =============================================================================================
-- crash_events (ARCHITECTURE §2.3): what happened after each crash candidate.
-- =============================================================================================
create table public.crash_events (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
  ride_id         uuid,
  detected_at     timestamptz not null,
  location        extensions.geography(Point, 4326),
  peak_accel_mps2 double precision check (peak_accel_mps2 is null or peak_accel_mps2 between 0 and 2000),
  outcome         text not null check (outcome in ('CANCELLED_BY_RIDER', 'SOS_SENT', 'FALSE_POSITIVE_REPORTED')),
  data            jsonb not null default '{}'::jsonb
                  check (jsonb_typeof(data) = 'object' and pg_column_size(data) <= 8192),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  -- The ride must be the rider's own (and already submitted).
  foreign key (ride_id, user_id) references public.rides (id, user_id) on delete set null (ride_id)
);
create index crash_events_user_idx on public.crash_events (user_id, detected_at desc);
create index crash_events_ride_idx on public.crash_events (ride_id, user_id) where ride_id is not null;

create trigger crash_events_touch_updated_at
  before update on public.crash_events
  for each row execute function private.touch_updated_at();
create trigger crash_events_quota
  before insert on public.crash_events
  for each row execute function private.enforce_row_quota('crashEventsPerDay', 'day');

alter table public.crash_events enable row level security;
revoke all on public.crash_events from anon, authenticated, service_role;
grant select, delete on public.crash_events to authenticated;
grant insert (id, ride_id, detected_at, location, peak_accel_mps2, outcome, data) on public.crash_events to authenticated;
grant update (ride_id, outcome, data) on public.crash_events to authenticated;

create policy crash_events_select_own on public.crash_events for select to authenticated
  using (user_id = (select auth.uid()));
create policy crash_events_insert_own on public.crash_events for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy crash_events_update_own on public.crash_events for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy crash_events_delete_own on public.crash_events for delete to authenticated
  using (user_id = (select auth.uid()));
create policy crash_events_no_anonymous on public.crash_events as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- obd_snapshots
-- =============================================================================================
create table public.obd_snapshots (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null default auth.uid() references auth.users (id) on delete cascade,
  bike_id           uuid,
  ride_id           uuid,
  captured_at       timestamptz not null,
  reason            text not null default 'MANUAL'
                    check (reason in ('RIDE_START', 'WARMED_UP', 'RIDE_END', 'DTC_CHANGE', 'MANUAL')),
  -- ObdSignal ids (CONTRACTS §6.4); 1..255 leaves room for later minor versions.
  supported_signals smallint[] not null default '{}'
                    check (cardinality(supported_signals) <= 255
                           and 1 <= all (supported_signals) and 255 >= all (supported_signals)),
  -- ObdLive-shaped readings with unit-suffixed keys, e.g. {"coolantTempC": 92, "batteryV": 13.9}.
  readings          jsonb not null check (jsonb_typeof(readings) = 'object' and pg_column_size(readings) <= 4096),
  created_at        timestamptz not null default now(),
  foreign key (bike_id, user_id) references public.bikes (id, user_id) on delete set null (bike_id),
  foreign key (ride_id, user_id) references public.rides (id, user_id) on delete set null (ride_id)
);
create index obd_snapshots_user_bike_idx on public.obd_snapshots (user_id, bike_id, captured_at desc);
create index obd_snapshots_bike_idx on public.obd_snapshots (bike_id, user_id) where bike_id is not null;
create index obd_snapshots_ride_idx on public.obd_snapshots (ride_id, user_id) where ride_id is not null;

create trigger obd_snapshots_quota
  before insert on public.obd_snapshots
  for each row execute function private.enforce_row_quota('obdSnapshotsPerDay', 'day');

alter table public.obd_snapshots enable row level security;
revoke all on public.obd_snapshots from anon, authenticated, service_role;
grant select, delete on public.obd_snapshots to authenticated;
grant insert (id, bike_id, ride_id, captured_at, reason, supported_signals, readings) on public.obd_snapshots to authenticated;

create policy obd_snapshots_select_own on public.obd_snapshots for select to authenticated
  using (user_id = (select auth.uid()));
create policy obd_snapshots_insert_own on public.obd_snapshots for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy obd_snapshots_delete_own on public.obd_snapshots for delete to authenticated
  using (user_id = (select auth.uid()));
create policy obd_snapshots_no_anonymous on public.obd_snapshots as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- dtc_events: one open episode per (bike, code); closed episodes are history.
-- =============================================================================================
create table public.dtc_events (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  bike_id       uuid,
  -- SAE J2012 format: system letter, 0-3, three hex digits.
  code          text not null check (code ~ '^[PCBU][0-3][0-9A-F]{3}$'),
  status        text not null check (status in ('ACTIVE', 'PENDING', 'CLEARED')),
  first_seen_at timestamptz not null,
  last_seen_at  timestamptz not null,
  cleared_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (last_seen_at >= first_seen_at),
  check ((status = 'CLEARED') = (cleared_at is not null)),
  foreign key (bike_id, user_id) references public.bikes (id, user_id) on delete set null (bike_id)
);
-- Null bike ids would be distinct in a plain unique index; map them to the nil UUID.
create unique index dtc_events_one_open_episode on public.dtc_events
  (user_id, coalesce(bike_id, '00000000-0000-0000-0000-000000000000'::uuid), code) where status <> 'CLEARED';
create index dtc_events_user_idx on public.dtc_events (user_id, last_seen_at desc);
create index dtc_events_bike_idx on public.dtc_events (bike_id, user_id) where bike_id is not null;

create trigger dtc_events_touch_updated_at
  before update on public.dtc_events
  for each row execute function private.touch_updated_at();
create trigger dtc_events_quota
  before insert on public.dtc_events
  for each row execute function private.enforce_row_quota('dtcEventsPerDay', 'day');

alter table public.dtc_events enable row level security;
revoke all on public.dtc_events from anon, authenticated, service_role;
grant select, delete on public.dtc_events to authenticated;
grant insert (id, bike_id, code, status, first_seen_at, last_seen_at, cleared_at) on public.dtc_events to authenticated;
grant update (status, last_seen_at, cleared_at) on public.dtc_events to authenticated;

create policy dtc_events_select_own on public.dtc_events for select to authenticated
  using (user_id = (select auth.uid()));
create policy dtc_events_insert_own on public.dtc_events for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy dtc_events_update_own on public.dtc_events for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy dtc_events_delete_own on public.dtc_events for delete to authenticated
  using (user_id = (select auth.uid()));
create policy dtc_events_no_anonymous on public.dtc_events as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- obd_compat_reports: "this adapter read these PIDs on this bike". The reporter's id is kept only
-- to let them see/delete their own reports and to count distinct reporters; erasing the account
-- unlinks the report (SET NULL) and the remaining row carries no personal data.
-- =============================================================================================
create table public.obd_compat_reports (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid default auth.uid() references auth.users (id) on delete set null,
  -- Make/model/variant end up in a public aggregate, so they are restricted to the characters
  -- bike names use (letters, digits, space and . ' + & / ( ) -): no URLs, e-mail addresses or markup.
  make           text not null check (char_length(btrim(make)) between 1 and 40 and make ~ '^[[:alnum:] .''+&/()-]+$'),
  model          text not null check (char_length(btrim(model)) between 1 and 60 and model ~ '^[[:alnum:] .''+&/()-]+$'),
  year           smallint check (year between 1950 and 2100),
  variant        text check (variant is null or (char_length(btrim(variant)) between 1 and 60 and variant ~ '^[[:alnum:] .''+&/()-]+$')),
  -- Diagnostic connector on the bike, upper-case token, e.g. OBD2_16PIN, RE_6PIN, OTHER.
  connector      text not null check (connector ~ '^[A-Z0-9_]{2,40}$'),
  -- ELM327 protocol actually negotiated (ATDPN mapping).
  elm_protocol   text not null check (elm_protocol in (
                   'SAE_J1850_PWM', 'SAE_J1850_VPW', 'ISO_9141_2', 'ISO_14230_4_KWP_5BAUD',
                   'ISO_14230_4_KWP_FAST', 'ISO_15765_4_CAN_11_500', 'ISO_15765_4_CAN_29_500',
                   'ISO_15765_4_CAN_11_250', 'ISO_15765_4_CAN_29_250', 'SAE_J1939_CAN', 'USER_CAN', 'UNKNOWN')),
  adapter_name   text check (adapter_name is null or char_length(adapter_name) between 1 and 60),
  elm_version    text check (elm_version is null or char_length(elm_version) between 1 and 20),
  -- Mode 01 PIDs that answered (0x00-0xFF).
  supported_pids smallint[] not null
                 check (cardinality(supported_pids) <= 256 and 0 <= all (supported_pids) and 255 >= all (supported_pids)),
  dtc_read_ok    boolean,
  -- At most the 3-character World Manufacturer Identifier; never a full VIN (data minimisation).
  vin_wmi        text check (vin_wmi is null or vin_wmi ~ '^[A-HJ-NPR-Z0-9]{3}$'),
  app_version    text check (app_version is null or char_length(app_version) between 1 and 40),
  created_at     timestamptz not null default now()
);
create index obd_compat_reports_bike_idx on public.obd_compat_reports (lower(btrim(make)), lower(btrim(model)), year);
create index obd_compat_reports_user_idx on public.obd_compat_reports (user_id) where user_id is not null;

alter table public.obd_compat_reports enable row level security;
revoke all on public.obd_compat_reports from anon, authenticated, service_role;
grant select, delete on public.obd_compat_reports to authenticated;
grant insert (id, make, model, year, variant, connector, elm_protocol, adapter_name, elm_version,
              supported_pids, dtc_read_ok, vin_wmi, app_version) on public.obd_compat_reports to authenticated;

create policy obd_compat_reports_select_own on public.obd_compat_reports for select to authenticated
  using (user_id = (select auth.uid()));
create policy obd_compat_reports_insert_own on public.obd_compat_reports for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy obd_compat_reports_delete_own on public.obd_compat_reports for delete to authenticated
  using (user_id = (select auth.uid()));
create policy obd_compat_reports_no_anonymous on public.obd_compat_reports as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- At most 20 reports per user per day: enough for adapter experiments, bounded against spam.
create function private.obd_compat_reports_limit() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.user_id is not null and (
       select count(*) from public.obd_compat_reports r
        where r.user_id = new.user_id and r.created_at > now() - interval '1 day') >= 20 then
    raise exception 'too many OBD compatibility reports today' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke execute on function private.obd_compat_reports_limit() from public;

create trigger obd_compat_reports_limit
  before insert on public.obd_compat_reports
  for each row execute function private.obd_compat_reports_limit();

-- Aggregate over everyone's reports, without user ids. A definer function in `private` does the
-- cross-user read; the public view is security_invoker (splinter 0010 forbids definer views).
-- k-anonymity: a bike/protocol/connector group is published only once at least 3 distinct riders
-- reported it (a rare bike reported by one rider, plus a date, could identify them), and the last
-- report date is coarsened to its month.
create function private.obd_compat_aggregate()
returns table (
  make text, model text, year smallint, elm_protocol text, connector text,
  report_count integer, reporter_count integer, pid_support jsonb, dtc_read_ok_count integer,
  last_reported_on date)
language sql
stable
security definer
set search_path = ''
as $$
  with base as (
    select r.*, lower(btrim(r.make)) as make_key, lower(btrim(r.model)) as model_key
      from public.obd_compat_reports r
  ),
  grouped as (
    select b.make_key, b.model_key, b.year, b.elm_protocol, b.connector,
           mode() within group (order by btrim(b.make)) as make,
           mode() within group (order by btrim(b.model)) as model,
           count(*)::integer as report_count,
           count(distinct b.user_id)::integer as reporter_count,
           count(*) filter (where b.dtc_read_ok)::integer as dtc_read_ok_count,
           date_trunc('month', max(b.created_at))::date as last_reported_on
      from base b
     group by b.make_key, b.model_key, b.year, b.elm_protocol, b.connector
    having count(distinct b.user_id) >= 3
  ),
  pids as (
    select x.make_key, x.model_key, x.year, x.elm_protocol, x.connector,
           jsonb_object_agg(x.pid::text, x.n) as pid_support
      from (
        select b.make_key, b.model_key, b.year, b.elm_protocol, b.connector, u.pid, count(*)::integer as n
          from base b, unnest(b.supported_pids) as u(pid)
         group by b.make_key, b.model_key, b.year, b.elm_protocol, b.connector, u.pid
      ) x
     group by x.make_key, x.model_key, x.year, x.elm_protocol, x.connector
  )
  select g.make, g.model, g.year, g.elm_protocol, g.connector,
         g.report_count, g.reporter_count, coalesce(p.pid_support, '{}'::jsonb), g.dtc_read_ok_count,
         g.last_reported_on
    from grouped g
    left join pids p
      on p.make_key = g.make_key and p.model_key = g.model_key and p.year is not distinct from g.year
     and p.elm_protocol = g.elm_protocol and p.connector = g.connector
   order by g.make_key, g.model_key, g.year nulls last, g.elm_protocol, g.connector
$$;
revoke execute on function private.obd_compat_aggregate() from public;
grant execute on function private.obd_compat_aggregate() to anon, authenticated;

create view public.obd_compat_summary
with (security_invoker = true)
as
select * from private.obd_compat_aggregate();
comment on view public.obd_compat_summary is
  'Per bike/protocol/connector: report counts and how many reports saw each Mode 01 PID (pid_support). No user ids.';
revoke all on public.obd_compat_summary from anon, authenticated, service_role;
-- Public read: the aggregate carries no personal data, and the app can show "known to work on your
-- bike" before sign-in. anon needs USAGE on `private` for the invoker view to reach the function;
-- nothing else in `private` is granted to anon.
grant usage on schema private to anon;
grant select on public.obd_compat_summary to anon, authenticated;
