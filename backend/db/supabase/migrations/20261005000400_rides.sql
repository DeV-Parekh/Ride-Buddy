-- Ride Buddy - rides and their analysis: rides, ride_corners, riding_style_profiles,
-- ride_raw_segments, the R2 delete outbox and privacy-zone route trimming.
--
-- * Rides are written ONLY through submit_ride() (migration 0700): owners have no INSERT grant and
--   may UPDATE only bike_id/title. Raw high-rate data never enters Postgres (R2 .rbr files).
-- * Columns derived from `summary` are STORED generated columns, so they can never drift from the
--   JSON (db.md §1.4). started_at/ended_at/timezone are plain columns because a text→timestamptz
--   cast is not immutable.
-- * Ownership is enforced by composite FKs: a ride can only reference the rider's own bike and a
--   group ride the rider is a member of (otherwise anyone could inject a style card into a
--   stranger's group analysis, db.md pitfall 15).

-- =============================================================================================
-- rides
-- =============================================================================================
create table public.rides (
  id                  uuid primary key, -- = RideSummary.rideId, UUIDv7 generated on the device
  user_id             uuid not null references auth.users (id) on delete cascade,
  bike_id             uuid,
  group_ride_id       uuid,
  title               text check (title is null or char_length(btrim(title)) between 1 and 80),
  started_at          timestamptz not null,
  ended_at            timestamptz not null,
  timezone            text not null check (char_length(timezone) between 1 and 64),
  summary             jsonb not null check (jsonb_typeof(summary) = 'object'),
  -- Owner's full simplified route (≤ 2000 points), coordinates quantised to 6 decimals.
  route               extensions.geography(LineString, 4326),
  -- Copy visible to anyone but the owner: `route` minus the owner's privacy-zone masks. Trimming
  -- usually splits the line, hence MultiLineString (CONTRACTS v1.2 change, db.md pitfall 1).
  route_shared        extensions.geography(MultiLineString, 4326),
  -- Generated from summary (CONTRACTS §5.1 paths). JSON null -> SQL null.
  schema_version      integer generated always as ((summary ->> 'schemaVersion')::integer) stored,
  distance_m          double precision generated always as ((summary #>> '{distanceM,value}')::double precision) stored,
  moving_time_s       double precision generated always as ((summary #>> '{durations,movingTimeS}')::double precision) stored,
  elapsed_s           double precision generated always as ((summary #>> '{durations,elapsedS}')::double precision) stored,
  elevation_gain_m    double precision generated always as ((summary #>> '{elevation,gainM,value}')::double precision) stored,
  max_lean_left_rad   double precision generated always as ((summary #>> '{lean,maxLeftRad,value}')::double precision) stored,
  max_lean_right_rad  double precision generated always as ((summary #>> '{lean,maxRightRad,value}')::double precision) stored,
  lean_method         text generated always as (summary #>> '{lean,method}') stored,
  corner_count        integer generated always as ((summary #>> '{corners,count}')::integer) stored,
  overall_confidence  text generated always as (summary #>> '{dataQuality,overallConfidence}') stored,
  placement           text generated always as (summary #>> '{placement,dominant}') stored,
  app_version         text generated always as (summary #>> '{device,appVersion}') stored,
  engine_version      text generated always as (summary #>> '{device,engineVersion}') stored,
  core_version        text generated always as (summary #>> '{device,coreVersion}') stored,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (ended_at >= started_at),
  check (schema_version = 1),
  check (overall_confidence in ('high', 'medium', 'low')),
  check (placement in ('MOUNTED', 'BODY', 'BAG', 'UNKNOWN')),
  check (lean_method in ('KINEMATIC', 'ATTITUDE', 'FUSED')),
  unique (id, user_id),
  foreign key (bike_id, user_id) references public.bikes (id, user_id) on delete set null (bike_id),
  foreign key (group_ride_id, user_id) references public.group_ride_members (group_ride_id, user_id)
    on delete set null (group_ride_id)
);
comment on column public.rides.route_shared is
  'route minus the owner''s privacy-zone masks; the only geometry shown to anyone else.';

create index rides_user_started_idx on public.rides (user_id, started_at desc);
create index rides_group_ride_idx on public.rides (group_ride_id, user_id) where group_ride_id is not null;
create index rides_bike_idx on public.rides (bike_id, user_id) where bike_id is not null;
create index rides_route_gist on public.rides using gist (route);

create trigger rides_touch_updated_at
  before update on public.rides
  for each row execute function private.touch_updated_at();

alter table public.rides enable row level security;
revoke all on public.rides from anon, authenticated, service_role;
grant select, delete on public.rides to authenticated;
grant update (bike_id, title) on public.rides to authenticated;
-- The Worker checks the ride exists before recording raw segments (RIDE_NOT_SYNCED).
grant select on public.rides to service_role;

create policy rides_select_own on public.rides for select to authenticated
  using (user_id = (select auth.uid()));
create policy rides_update_own on public.rides for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy rides_delete_own on public.rides for delete to authenticated
  using (user_id = (select auth.uid()));
create policy rides_no_anonymous on public.rides as restrictive for all to authenticated
  using ((select (auth.jwt() ->> 'is_anonymous')::boolean) is not true)
  with check ((select (auth.jwt() ->> 'is_anonymous')::boolean) is not true);

-- =============================================================================================
-- ride_corners: ONE row per ride holding Corner[] (CONTRACTS §5.2) in index order.
-- Measured (db.md §1.7): row-per-corner jsonb is ~2.06 KB/corner because rows under the ~2 KB
-- TOAST threshold are never compressed; one TOAST-compressed array is ~0.25 KB/corner.
-- =============================================================================================
create table public.ride_corners (
  ride_id        uuid primary key,
  user_id        uuid not null,
  schema_version smallint not null default 1 check (schema_version = 1),
  corners        jsonb not null check (jsonb_typeof(corners) = 'array'),
  corner_count   integer generated always as (jsonb_array_length(corners)) stored,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  foreign key (ride_id, user_id) references public.rides (id, user_id) on delete cascade
);
create index ride_corners_user_id_idx on public.ride_corners (user_id);

create trigger ride_corners_touch_updated_at
  before update on public.ride_corners
  for each row execute function private.touch_updated_at();

alter table public.ride_corners enable row level security;
revoke all on public.ride_corners from anon, authenticated, service_role;
grant select on public.ride_corners to authenticated;

create policy ride_corners_select_own on public.ride_corners for select to authenticated
  using (user_id = (select auth.uid()));
create policy ride_corners_no_anonymous on public.ride_corners as restrictive for all to authenticated
  using ((select (auth.jwt() ->> 'is_anonymous')::boolean) is not true);

-- =============================================================================================
-- riding_style_profiles (CONTRACTS §5.3): per ride (scope RIDE, written by submit_ride) and the
-- rider's rolling profiles (ROLLING_30D / ALL_TIME, computed on the device, upsert_style_profile).
-- =============================================================================================
create table public.riding_style_profiles (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  scope          text not null check (scope in ('RIDE', 'ROLLING_30D', 'ALL_TIME')),
  ride_id        uuid,
  computed_at    timestamptz not null,
  core_version   text check (core_version is null or char_length(core_version) between 1 and 40),
  profile        jsonb not null check (jsonb_typeof(profile) = 'object'),
  schema_version integer generated always as ((profile ->> 'schemaVersion')::integer) stored,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check ((scope = 'RIDE') = (ride_id is not null)),
  check (schema_version = 1),
  foreign key (ride_id, user_id) references public.rides (id, user_id) on delete cascade
);
create unique index riding_style_profiles_ride_uq on public.riding_style_profiles (ride_id) where scope = 'RIDE';
create unique index riding_style_profiles_rolling_uq on public.riding_style_profiles (user_id, scope) where scope <> 'RIDE';
create index riding_style_profiles_user_idx on public.riding_style_profiles (user_id, computed_at desc);
create index riding_style_profiles_ride_user_idx on public.riding_style_profiles (ride_id, user_id) where ride_id is not null;

create trigger riding_style_profiles_touch_updated_at
  before update on public.riding_style_profiles
  for each row execute function private.touch_updated_at();

alter table public.riding_style_profiles enable row level security;
revoke all on public.riding_style_profiles from anon, authenticated, service_role;
grant select, delete on public.riding_style_profiles to authenticated;

create policy riding_style_profiles_select_own on public.riding_style_profiles for select to authenticated
  using (user_id = (select auth.uid()));
create policy riding_style_profiles_delete_own on public.riding_style_profiles for delete to authenticated
  using (user_id = (select auth.uid()));
create policy riding_style_profiles_no_anonymous on public.riding_style_profiles as restrictive for all to authenticated
  using ((select (auth.jwt() ->> 'is_anonymous')::boolean) is not true);

-- =============================================================================================
-- R2 delete outbox (private). Every path that drops a reference to raw data in R2 enqueues it:
-- deleting a segment row (object), a ride (prefix raw/{user}/{ride}/, which also covers uploads
-- that were never completed) or an account (prefix raw/{user}/). The Worker drains it with
-- claim_r2_deletes()/complete_r2_deletes(). Deleting an absent R2 object is a no-op, so
-- duplicates are harmless.
-- =============================================================================================
create table private.r2_delete_outbox (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('OBJECT', 'PREFIX')),
  r2_key      text not null check (r2_key ~ '^raw/[0-9a-f-]{36}/([0-9a-f-]{36}/([0-9]{4}\.rbr)?)?$'),
  enqueued_at timestamptz not null default now(),
  claimed_at  timestamptz,
  attempts    integer not null default 0
);
create index r2_delete_outbox_pending_idx on private.r2_delete_outbox (claimed_at nulls first, id);
revoke all on private.r2_delete_outbox from public, anon, authenticated;
grant select, update, delete on private.r2_delete_outbox to service_role;

create function private.enqueue_r2_delete(p_kind text, p_key text) returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.r2_delete_outbox (kind, r2_key) values (p_kind, p_key)
$$;
revoke execute on function private.enqueue_r2_delete(text, text) from public;

create function private.rides_after_delete() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.enqueue_r2_delete('PREFIX', 'raw/' || old.user_id || '/' || old.id || '/');
  return null;
end
$$;
revoke execute on function private.rides_after_delete() from public;

create trigger rides_after_delete
  after delete on public.rides
  for each row execute function private.rides_after_delete();

-- =============================================================================================
-- ride_raw_segments: the Worker records each verified upload (CONTRACTS §6.5, §8).
-- =============================================================================================
create table public.ride_raw_segments (
  ride_id        uuid not null references public.rides (id) on delete cascade,
  segment_index  smallint not null check (segment_index between 0 and 999),
  object_key     text not null unique,
  size_bytes     integer not null check (size_bytes between 1 and 33554432),
  sha256         text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  format_version text not null check (format_version = '1.0'),
  uploaded_at    timestamptz not null default now(),
  primary key (ride_id, segment_index)
);

-- The key must be exactly raw/{ride owner}/{ride id}/{index:04d}.rbr (CONTRACTS §6.5), so a
-- Worker bug can never point a row (and later an outbox delete) at someone else's objects.
create function private.ride_raw_segments_check_key() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  select r.user_id into v_owner from public.rides r where r.id = new.ride_id;
  if v_owner is null then
    return new; -- the FK reports the missing ride (23503 -> RIDE_NOT_SYNCED)
  end if;
  if new.object_key <> 'raw/' || v_owner || '/' || new.ride_id || '/' || lpad(new.segment_index::text, 4, '0') || '.rbr' then
    raise exception 'object_key does not match raw/{userId}/{rideId}/{segmentIndex:04d}.rbr'
      using errcode = '23514';
  end if;
  return new;
end
$$;
revoke execute on function private.ride_raw_segments_check_key() from public;

create trigger ride_raw_segments_check_key
  before insert or update on public.ride_raw_segments
  for each row execute function private.ride_raw_segments_check_key();

create function private.ride_raw_segments_after_delete() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.enqueue_r2_delete('OBJECT', old.object_key);
  return null;
end
$$;
revoke execute on function private.ride_raw_segments_after_delete() from public;

create trigger ride_raw_segments_after_delete
  after delete on public.ride_raw_segments
  for each row execute function private.ride_raw_segments_after_delete();

alter table public.ride_raw_segments enable row level security;
revoke all on public.ride_raw_segments from anon, authenticated, service_role;
grant select on public.ride_raw_segments to authenticated;
grant select, insert, update, delete on public.ride_raw_segments to service_role;

create policy ride_raw_segments_select_own on public.ride_raw_segments for select to authenticated
  using (exists (select 1 from public.rides r where r.id = ride_id and r.user_id = (select auth.uid())));
create policy ride_raw_segments_no_anonymous on public.ride_raw_segments as restrictive for all to authenticated
  using ((select (auth.jwt() ->> 'is_anonymous')::boolean) is not true);

-- =============================================================================================
-- Privacy-zone trimming of shared routes (db.md §1.5).
-- ST_Buffer returns a polygon INSCRIBED in the circle (quad_segs=8 -> 32-gon), whose edges come
-- r·(1 − cos(π/32)) ≈ 0.0048·r inside it. Inflating the radius by 1/cos(π/32) puts the polygon
-- outside the circle; +1 m covers the projection used by geography buffering.
-- Measured: without inflation a kept vertex was 198.93 m from a 200 m zone centre; with it 200.89 m.
-- =============================================================================================
create function private.compute_route_shared(p_route extensions.geography, p_user_id uuid)
returns extensions.geography
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_mask extensions.geometry;
  v_trimmed extensions.geometry;
begin
  if p_route is null then
    return null;
  end if;
  select extensions.st_union(
           extensions.st_buffer(z.mask_center, z.mask_radius_m / cos(pi() / 32) + 1.0, 'quad_segs=8')::extensions.geometry)
    into v_mask
    from public.privacy_zones z
   where z.user_id = p_user_id;
  if v_mask is null then
    return extensions.st_multi(p_route::extensions.geometry)::extensions.geography;
  end if;
  v_trimmed := extensions.st_difference(p_route::extensions.geometry, v_mask);
  -- Everything inside zones: nothing to share.
  if extensions.st_isempty(v_trimmed) then
    return null;
  end if;
  -- Difference of a line and polygons is (Multi)LineString; keep only linear parts defensively.
  v_trimmed := extensions.st_collectionextract(v_trimmed, 2);
  if extensions.st_isempty(v_trimmed) then
    return null;
  end if;
  return extensions.st_multi(v_trimmed)::extensions.geography;
end
$$;
revoke execute on function private.compute_route_shared(extensions.geography, uuid) from public;

-- Editing zones re-trims every one of the owner's rides; otherwise adding a home zone after 50
-- rides would leave 50 stale shared routes (db.md pitfall 5). ~32 ms per ride (measured).
create function private.refresh_routes_shared(p_user_id uuid) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  -- During account erasure the auth row is already gone and the rides are being deleted by the
  -- same cascade; touching them would fail with "tuple already modified".
  if not exists (select 1 from auth.users u where u.id = p_user_id) then
    return 0;
  end if;
  update public.rides r
     set route_shared = private.compute_route_shared(r.route, p_user_id)
   where r.user_id = p_user_id and r.route is not null;
  get diagnostics v_count = row_count;
  return v_count;
end
$$;
revoke execute on function private.refresh_routes_shared(uuid) from public;

create function private.privacy_zones_after_change() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    perform private.refresh_routes_shared(old.user_id);
  elsif tg_op = 'INSERT' then
    perform private.refresh_routes_shared(new.user_id);
  elsif new.mask_center::text is distinct from old.mask_center::text
        or new.mask_radius_m is distinct from old.mask_radius_m then
    perform private.refresh_routes_shared(new.user_id);
  end if;
  return null;
end
$$;
revoke execute on function private.privacy_zones_after_change() from public;

create trigger privacy_zones_after_change
  after insert or update or delete on public.privacy_zones
  for each row execute function private.privacy_zones_after_change();
