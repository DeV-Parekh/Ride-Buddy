-- Ride Buddy - people: profiles, bikes, consents, privacy zones, emergency contacts, devices.
-- CONTRACTS §10 names are binding; types, constraints and indexes are ours (docs/research/db.md §1.4).
-- Every user-owned row references auth.users(id) ON DELETE CASCADE (one hop, DPDP erasure).
-- Enumerations are text + CHECK, not enum types (enum values cannot be dropped in a migration).

-- =============================================================================================
-- profiles: one row per auth user, created by a trigger on auth.users.
-- =============================================================================================
create table public.profiles (
  id               uuid primary key references auth.users (id) on delete cascade,
  display_name     text not null default 'Rider'
                   check (char_length(btrim(display_name)) between 1 and 60 and display_name = btrim(display_name)),
  -- Only Google's avatar host: co-members' apps load this URL, so an arbitrary host would work as a
  -- tracking pixel revealing their IP address and when they opened a group screen.
  avatar_url       text check (avatar_url is null or (avatar_url ~ '^https://lh[3-6]\.googleusercontent\.com/[A-Za-z0-9/_=.~%+-]*$'
                                                      and char_length(avatar_url) <= 1024)),
  adult_confirmed  boolean not null default false,
  adult_confirmed_at timestamptz,
  locale           text not null default 'en-IN' check (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  units_pref       text not null default 'metric' check (units_pref in ('metric', 'imperial')),
  -- Kept so the DPDP Rules Third Schedule inactivity erasure could be applied cheaply if it ever
  -- applies to us (it currently does not: db.md §1.9).
  last_active_at   timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (adult_confirmed = (adult_confirmed_at is not null))
);
comment on table public.profiles is 'Per-user profile. Co-members see display_name/avatar_url only through definer RPCs.';

create function private.profiles_before_write() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- adult_confirmed_at records when the self-declaration (18+) was made; it cannot be forged.
  if new.adult_confirmed and (tg_op = 'INSERT' or not old.adult_confirmed) then
    new.adult_confirmed_at := now();
  elsif not new.adult_confirmed then
    new.adult_confirmed_at := null;
  else
    new.adult_confirmed_at := old.adult_confirmed_at;
  end if;
  new.display_name := btrim(new.display_name);
  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end
$$;
revoke execute on function private.profiles_before_write() from public;

create trigger profiles_before_write
  before insert or update on public.profiles
  for each row execute function private.profiles_before_write();

-- =============================================================================================
-- Closed-beta sign-up gate. Google sign-in is open to every Google account, and every account can
-- write rides, so during the beta only allow-listed e-mail addresses may sign up (free-tier
-- protection; db.md §1.7). An operator adds riders with
--   insert into private.signup_allowlist (email) values ('rider@gmail.com');
-- and opens sign-up with
--   update private.app_settings set value = 'open' where key = 'signup_mode';
-- =============================================================================================
create table private.app_settings (
  key   text primary key check (key in ('signup_mode')),
  value text not null,
  check (key <> 'signup_mode' or value in ('allowlist', 'open'))
);
revoke all on private.app_settings from public, anon, authenticated, service_role;
insert into private.app_settings (key, value) values ('signup_mode', 'allowlist');

create table private.signup_allowlist (
  email    text primary key check (email = lower(btrim(email)) and email ~ '^[^@\s]+@[^@\s]+$'),
  note     text check (note is null or char_length(note) <= 200),
  added_at timestamptz not null default now()
);
revoke all on private.signup_allowlist from public, anon, authenticated, service_role;

-- Sign-up hook. Apart from the beta gate it is kept trivial: an error here makes Supabase Auth
-- refuse the sign-up ("Database error saving new user"), which is exactly what the gate wants.
create function private.handle_new_auth_user() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(btrim(new.raw_user_meta_data ->> 'name'), ''),
    'Rider'));
  v_avatar text := new.raw_user_meta_data ->> 'avatar_url';
begin
  if coalesce((select a.value from private.app_settings a where a.key = 'signup_mode'), 'allowlist') <> 'open'
     and not exists (select 1 from private.signup_allowlist l where l.email = lower(btrim(coalesce(new.email, '')))) then
    raise exception 'sign-up is by invitation during the beta' using errcode = '42501';
  end if;
  if v_avatar is not null and (v_avatar !~ '^https://lh[3-6]\.googleusercontent\.com/[A-Za-z0-9/_=.~%+-]*$'
                               or char_length(v_avatar) > 1024) then
    v_avatar := null;
  end if;
  insert into public.profiles (id, display_name, avatar_url)
  values (new.id, btrim(left(v_name, 60)), v_avatar)
  on conflict (id) do nothing;
  return new;
end
$$;
revoke execute on function private.handle_new_auth_user() from public;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_auth_user();

alter table public.profiles enable row level security;
revoke all on public.profiles from anon, authenticated, service_role;
grant select on public.profiles to authenticated, service_role;
grant update (display_name, avatar_url, adult_confirmed, locale, units_pref) on public.profiles to authenticated;

create policy profiles_select_own on public.profiles for select to authenticated
  using (id = (select auth.uid()));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- =============================================================================================
-- Restrictive guard used on every user-writable table: anonymous sign-ins get nothing, even if
-- they are ever enabled by mistake (config.toml keeps them off; CONTRACTS §9).
-- =============================================================================================
create policy profiles_no_anonymous on public.profiles as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- bikes
-- =============================================================================================
create table public.bikes (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  make        text not null check (char_length(btrim(make)) between 1 and 40),
  model       text not null check (char_length(btrim(model)) between 1 and 60),
  variant     text check (variant is null or char_length(btrim(variant)) between 1 and 60),
  year        smallint check (year between 1950 and 2100),
  nickname    text check (nickname is null or char_length(btrim(nickname)) between 1 and 40),
  is_default  boolean not null default false,
  -- Optional OBD-II adapter profile learned for this bike, e.g.
  -- {"adapterName": "...", "elmProtocol": "ISO_14230_4_KWP_FAST", "supportedPids": [12, 13, 5]}.
  -- Never a full VIN (data minimisation, db.md §1.4).
  obd_profile jsonb check (obd_profile is null or (jsonb_typeof(obd_profile) = 'object' and pg_column_size(obd_profile) <= 4096)),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  -- Target of composite FKs that force rides/OBD rows to reference the owner's own bike.
  unique (id, user_id)
);
create index bikes_user_id_idx on public.bikes (user_id);
create unique index bikes_one_default_per_user on public.bikes (user_id) where is_default;

-- Setting a bike as default clears the previous default in the same statement, so clients can
-- simply `update bikes set is_default = true where id = X`.
create function private.bikes_single_default() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.is_default then
    update public.bikes set is_default = false
     where user_id = new.user_id and id <> new.id and is_default;
  end if;
  return new;
end
$$;
revoke execute on function private.bikes_single_default() from public;

create trigger bikes_single_default
  before insert or update of is_default on public.bikes
  for each row when (new.is_default) execute function private.bikes_single_default();
create trigger bikes_touch_updated_at
  before update on public.bikes
  for each row execute function private.touch_updated_at();
create trigger bikes_quota
  before insert on public.bikes
  for each row execute function private.enforce_row_quota('bikesPerUser', 'total');

alter table public.bikes enable row level security;
revoke all on public.bikes from anon, authenticated, service_role;
grant select, delete on public.bikes to authenticated;
grant insert (id, make, model, variant, year, nickname, is_default, obd_profile) on public.bikes to authenticated;
grant update (make, model, variant, year, nickname, is_default, obd_profile) on public.bikes to authenticated;

create policy bikes_select_own on public.bikes for select to authenticated
  using (user_id = (select auth.uid()));
create policy bikes_insert_own on public.bikes for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy bikes_update_own on public.bikes for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy bikes_delete_own on public.bikes for delete to authenticated
  using (user_id = (select auth.uid()));
create policy bikes_no_anonymous on public.bikes as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- consents (DPDP Act §6): append-only, one row per toggle change. Current state = latest row
-- per purpose (view my_consents_current). Proof of notice: notice_version + notice_sha256.
-- =============================================================================================
create table public.consents (
  id             uuid primary key default gen_random_uuid(),
  -- Monotonic tie-breaker: two rows inserted in one transaction share created_at.
  seq            bigint generated always as identity unique,
  user_id        uuid not null default auth.uid() references auth.users (id) on delete cascade,
  purpose        text not null check (purpose in
                   ('ride_recording', 'group_location_sharing', 'raw_upload', 'crash_detection', 'crash_reporting')),
  granted        boolean not null,
  notice_version text not null check (char_length(notice_version) between 1 and 40),
  notice_sha256  text check (notice_sha256 ~ '^[0-9a-f]{64}$'),
  app_version    text check (char_length(app_version) between 1 and 40),
  install_id     uuid,
  created_at     timestamptz not null default now()
);
create index consents_user_purpose_idx on public.consents (user_id, purpose, seq desc);

-- Append-only for every role, including service_role and the table owner.
-- DELETE stays possible only through the auth.users cascade (account erasure) because no role
-- is granted DELETE.
create function private.consents_block_update() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'consents are append-only; insert a new row to change a consent'
    using errcode = '42501';
end
$$;
revoke execute on function private.consents_block_update() from public;

create trigger consents_block_update
  before update on public.consents
  for each row execute function private.consents_block_update();
-- Consents cannot be deleted, so their growth is bounded per day instead.
create trigger consents_quota
  before insert on public.consents
  for each row execute function private.enforce_row_quota('consentsPerDay', 'day');

alter table public.consents enable row level security;
revoke all on public.consents from anon, authenticated, service_role;
grant select on public.consents to authenticated;
grant insert (purpose, granted, notice_version, notice_sha256, app_version, install_id) on public.consents to authenticated;

create policy consents_select_own on public.consents for select to authenticated
  using (user_id = (select auth.uid()));
create policy consents_insert_own on public.consents for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy consents_no_anonymous on public.consents as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

create view public.my_consents_current
with (security_invoker = true)
as
select distinct on (c.purpose)
       c.purpose, c.granted, c.notice_version, c.notice_sha256, c.created_at
  from public.consents c
 where c.user_id = (select auth.uid())
 order by c.purpose, c.seq desc;
revoke all on public.my_consents_current from anon, authenticated, service_role;
grant select on public.my_consents_current to authenticated;

-- Latest decision for one purpose (false when never given).
create function private.has_consent(p_user_id uuid, p_purpose text) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select c.granted from public.consents c
     where c.user_id = p_user_id and c.purpose = p_purpose
     order by c.seq desc
     limit 1), false)
$$;
revoke execute on function private.has_consent(uuid, text) from public;

-- =============================================================================================
-- privacy_zones: home/work zones. Shared route copies are trimmed by a fixed, randomly offset and
-- enlarged mask circle that contains the true circle (db.md §1.5; Hassan et al., USENIX Sec 2018).
-- =============================================================================================
create table public.privacy_zones (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  label         text check (label is null or char_length(btrim(label)) between 1 and 40),
  center        extensions.geography(Point, 4326) not null,
  radius_m      integer not null default 200 check (radius_m between 50 and 2000),
  -- Server-chosen; clients cannot write these columns (no grant).
  mask_center   extensions.geography(Point, 4326) not null,
  mask_radius_m double precision not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (mask_radius_m >= radius_m)
);
create index privacy_zones_user_id_idx on public.privacy_zones (user_id);

-- Mask (db.md §1.5, Hassan et al., USENIX Security 2018). The true centre c is snapped to a grid
-- point g (0.0005° in lat and lon, so |c − g| ≤ 39.3 m, the half-diagonal of a cell at the
-- equator). With u1, u2, u3 = HMAC(server key, user, g, r) mapped to [0, 1):
--   e = (0.25 + 0.5·u1)·r,  c' = g moved e·√u2 along bearing 2π·u3,  mask radius R = r + e + 40 m.
-- The true circle lies inside the mask: |c − c'| ≤ |c − g| + |g − c'| ≤ 39.3 + e ≤ R − r.
-- The mask depends only on (user, g, r) and the server key, never on fresh randomness. Deleting and
-- re-creating a zone, or nudging it within its cell, reproduces the SAME mask, so a co-member who
-- watches shared routes before and after such edits cannot intersect several independent masks to
-- narrow down the true centre. The key keeps the mask unpredictable to everyone else.
create function private.privacy_zones_set_mask() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_grid_deg constant double precision := 0.0005;
  c_snap_bound_m constant double precision := 40.0;
  v_lat double precision := round(extensions.st_y(new.center::extensions.geometry) / c_grid_deg) * c_grid_deg;
  v_lon double precision := round(extensions.st_x(new.center::extensions.geometry) / c_grid_deg) * c_grid_deg;
  v_seed text := new.user_id::text || ':' || to_char(v_lat, 'FM990.0000') || ':' || to_char(v_lon, 'FM9990.0000')
                 || ':' || new.radius_m::text;
  v_extra double precision := (0.25 + 0.5 * private.keyed_unit('zone-extent:' || v_seed)) * new.radius_m;
begin
  new.mask_center := extensions.st_project(
    extensions.st_setsrid(extensions.st_makepoint(v_lon, v_lat), 4326)::extensions.geography,
    v_extra * sqrt(private.keyed_unit('zone-offset:' || v_seed)),
    2 * pi() * private.keyed_unit('zone-bearing:' || v_seed));
  new.mask_radius_m := new.radius_m + v_extra + c_snap_bound_m;
  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end
$$;
revoke execute on function private.privacy_zones_set_mask() from public;

create trigger privacy_zones_set_mask
  before insert or update on public.privacy_zones
  for each row execute function private.privacy_zones_set_mask();

-- At most 10 zones per user (bounds the cost of trimming each route).
create function private.privacy_zones_limit() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('privacy_zones:' || new.user_id::text));
  if (select count(*) from public.privacy_zones where user_id = new.user_id) >= 10 then
    raise exception 'at most 10 privacy zones per user' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke execute on function private.privacy_zones_limit() from public;

create trigger privacy_zones_limit
  before insert on public.privacy_zones
  for each row execute function private.privacy_zones_limit();

alter table public.privacy_zones enable row level security;
revoke all on public.privacy_zones from anon, authenticated, service_role;
grant select, delete on public.privacy_zones to authenticated;
grant insert (id, label, center, radius_m) on public.privacy_zones to authenticated;
grant update (label, center, radius_m) on public.privacy_zones to authenticated;

create policy privacy_zones_select_own on public.privacy_zones for select to authenticated
  using (user_id = (select auth.uid()));
create policy privacy_zones_insert_own on public.privacy_zones for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy privacy_zones_update_own on public.privacy_zones for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy privacy_zones_delete_own on public.privacy_zones for delete to authenticated
  using (user_id = (select auth.uid()));
create policy privacy_zones_no_anonymous on public.privacy_zones as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- emergency_contacts: third-party personal data; name, phone and relation only. Max 5.
-- =============================================================================================
create table public.emergency_contacts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 60),
  -- E.164: '+', country code 1-9, total 8..15 digits.
  phone_e164  text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  relation    text check (relation is null or char_length(btrim(relation)) between 1 and 30),
  priority    smallint not null default 1 check (priority between 1 and 5),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (user_id, phone_e164)
);

create function private.emergency_contacts_limit() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('emergency_contacts:' || new.user_id::text));
  if (select count(*) from public.emergency_contacts where user_id = new.user_id) >= 5 then
    raise exception 'at most 5 emergency contacts per user' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke execute on function private.emergency_contacts_limit() from public;

create trigger emergency_contacts_limit
  before insert on public.emergency_contacts
  for each row execute function private.emergency_contacts_limit();
create trigger emergency_contacts_touch_updated_at
  before update on public.emergency_contacts
  for each row execute function private.touch_updated_at();

alter table public.emergency_contacts enable row level security;
revoke all on public.emergency_contacts from anon, authenticated, service_role;
grant select, delete on public.emergency_contacts to authenticated;
grant insert (id, name, phone_e164, relation, priority) on public.emergency_contacts to authenticated;
grant update (name, phone_e164, relation, priority) on public.emergency_contacts to authenticated;

create policy emergency_contacts_select_own on public.emergency_contacts for select to authenticated
  using (user_id = (select auth.uid()));
create policy emergency_contacts_insert_own on public.emergency_contacts for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy emergency_contacts_update_own on public.emergency_contacts for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy emergency_contacts_delete_own on public.emergency_contacts for delete to authenticated
  using (user_id = (select auth.uid()));
create policy emergency_contacts_no_anonymous on public.emergency_contacts as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- devices: one row per app install (push token for FCM). Registration goes through
-- register_device() because an install can change hands between accounts.
-- =============================================================================================
create table public.devices (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  install_id  uuid not null unique,
  platform    text not null check (platform in ('android', 'ios')),
  model       text check (model is null or char_length(model) between 1 and 80),
  app_version text check (app_version is null or char_length(app_version) between 1 and 40),
  push_token  text unique check (push_token is null or char_length(push_token) between 1 and 4096),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index devices_user_id_idx on public.devices (user_id);

create trigger devices_touch_updated_at
  before update on public.devices
  for each row execute function private.touch_updated_at();

alter table public.devices enable row level security;
revoke all on public.devices from anon, authenticated, service_role;
grant select, delete on public.devices to authenticated;
grant update (model, app_version, push_token) on public.devices to authenticated;
grant select on public.devices to service_role;

create policy devices_select_own on public.devices for select to authenticated
  using (user_id = (select auth.uid()));
create policy devices_update_own on public.devices for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy devices_delete_own on public.devices for delete to authenticated
  using (user_id = (select auth.uid()));
create policy devices_no_anonymous on public.devices as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);
