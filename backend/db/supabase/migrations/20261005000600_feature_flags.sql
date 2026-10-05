-- Ride Buddy - remote feature flags (CONTRACTS §11, ARCHITECTURE §8).
-- Readable by everyone (the app reads them before sign-in), writable only by service_role.
-- The default rows are configuration, so they live in the migration, not in seed.sql.

create table public.feature_flags (
  key         text primary key check (key ~ '^[a-z_]{1,40}$'),
  enabled     boolean not null,
  -- Optional staged rollout, interpreted by the app, e.g. {"minAppVersion": "0.3.0", "percent": 10}
  -- (the app enables the flag when hash(userId + key) mod 100 < percent). The table is readable
  -- without sign-in, so it must never list user ids or e-mail addresses (CHECK below).
  rollout     jsonb not null default '{}'::jsonb
              check (jsonb_typeof(rollout) = 'object' and pg_column_size(rollout) <= 4096
                     and rollout::text !~* '(userids|emails|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|@)'),
  description text check (description is null or char_length(description) <= 200),
  updated_at  timestamptz not null default now()
);

create trigger feature_flags_touch_updated_at
  before update on public.feature_flags
  for each row execute function private.touch_updated_at();

alter table public.feature_flags enable row level security;
revoke all on public.feature_flags from anon, authenticated, service_role;
grant select on public.feature_flags to anon, authenticated;
grant select, insert, update on public.feature_flags to service_role;

-- Intentionally public: flags carry no personal data.
create policy feature_flags_select_all on public.feature_flags for select to anon, authenticated
  using (true);

insert into public.feature_flags (key, enabled, description) values
  ('obd_bike_health', false, 'Bike Health over BLE OBD-II; off until validated on a real bike (RE Guerrilla 450).'),
  ('crash_detection', false, 'Crash detection + SOS; off until validated on recorded rides and drop tests.'),
  ('group_rides',     true,  'Live group rides.'),
  ('raw_upload',      true,  'Raw .rbr upload to R2 (also needs the raw_upload consent).'),
  ('style_insights',  true,  'Riding-style profile and insights.'),
  ('sentry',          true,  'Crash reporting (also needs the crash_reporting consent).')
on conflict (key) do nothing;
