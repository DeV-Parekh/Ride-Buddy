-- Ride Buddy - crews (persistent riding groups) and group rides (one live session each).
--
-- * group_rides / group_ride_members / group_ride_events are written ONLY by the Worker
--   (service_role, CONTRACTS §9). Members read them under RLS.
-- * crews are managed by riders through RLS + RPCs (migration 0700). An ACTIVE group ride can be
--   linked by its leader to a crew they own or administer; crew members can then see that ride's
--   metadata and roster, but never its invite code (it would let them join and receive live
--   positions), events (locations), routes or style cards, which stay with the riders who took part.
-- * Membership checks go through SECURITY DEFINER helpers in `private`; a policy on
--   group_ride_members that read group_ride_members directly would recurse (42P17).
-- * No rankings anywhere (CONTRACTS §5.4): listings are in join order.

-- =============================================================================================
-- crews
-- =============================================================================================
create table public.crews (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(btrim(name)) between 1 and 60),
  description text check (description is null or char_length(description) <= 280),
  -- Set null, not cascade: one member deleting their account must not erase the crew for others.
  created_by  uuid references auth.users (id) on delete set null,
  -- 8 characters from the unambiguous alphabet 23456789ABCDEFGHJKMNPQRSTUVWXYZ (31^8 ≈ 8.5e11).
  invite_code text not null unique check (invite_code ~ '^[2-9A-HJKMNP-Z]{8}$'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index crews_created_by_idx on public.crews (created_by) where created_by is not null;

create trigger crews_touch_updated_at
  before update on public.crews
  for each row execute function private.touch_updated_at();

create table public.crew_members (
  crew_id    uuid not null references public.crews (id) on delete cascade,
  user_id    uuid not null references auth.users (id) on delete cascade,
  role       text not null default 'MEMBER' check (role in ('OWNER', 'ADMIN', 'MEMBER')),
  joined_at  timestamptz not null default now(),
  -- Join order (rosters and ownership succession). joined_at alone ties within one transaction.
  join_seq   bigint generated always as identity,
  primary key (crew_id, user_id)
);
create index crew_members_user_id_idx on public.crew_members (user_id);
create unique index crew_members_one_owner on public.crew_members (crew_id) where role = 'OWNER';

create function private.my_crew_ids() returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select cm.crew_id from public.crew_members cm where cm.user_id = (select auth.uid())
$$;
revoke execute on function private.my_crew_ids() from public;
grant execute on function private.my_crew_ids() to authenticated;

create function private.crew_role(p_crew_id uuid) returns text
language sql
stable
security definer
set search_path = ''
as $$
  select cm.role from public.crew_members cm
   where cm.crew_id = p_crew_id and cm.user_id = (select auth.uid())
$$;
revoke execute on function private.crew_role(uuid) from public;
grant execute on function private.crew_role(uuid) to authenticated;

-- When a member leaves, is removed or erased: an ownerless crew passes ownership to the earliest
-- ADMIN, else the earliest MEMBER (join order, never any performance measure). A crew left with
-- no members is deleted.
create function private.crew_members_after_delete() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_successor uuid;
begin
  if not exists (select 1 from public.crews c where c.id = old.crew_id) then
    return null; -- the crew itself is being deleted
  end if;
  if not exists (select 1 from public.crew_members cm where cm.crew_id = old.crew_id) then
    delete from public.crews c where c.id = old.crew_id;
    return null;
  end if;
  if old.role = 'OWNER' and not exists (
       select 1 from public.crew_members cm where cm.crew_id = old.crew_id and cm.role = 'OWNER') then
    select cm.user_id into v_successor
      from public.crew_members cm
     where cm.crew_id = old.crew_id
     order by (cm.role = 'ADMIN') desc, cm.join_seq
     limit 1;
    update public.crew_members cm set role = 'OWNER'
     where cm.crew_id = old.crew_id and cm.user_id = v_successor;
  end if;
  return null;
end
$$;
revoke execute on function private.crew_members_after_delete() from public;

create trigger crew_members_after_delete
  after delete on public.crew_members
  for each row execute function private.crew_members_after_delete();

alter table public.crews enable row level security;
revoke all on public.crews from anon, authenticated, service_role;
grant select, delete on public.crews to authenticated;
grant update (name, description) on public.crews to authenticated;
-- Inserts go through create_crew() so the creator becomes OWNER atomically.

create policy crews_select_member on public.crews for select to authenticated
  using (id in (select private.my_crew_ids()));
create policy crews_update_admin on public.crews for update to authenticated
  using ((select private.crew_role(id)) in ('OWNER', 'ADMIN'))
  with check ((select private.crew_role(id)) in ('OWNER', 'ADMIN'));
create policy crews_delete_owner on public.crews for delete to authenticated
  using ((select private.crew_role(id)) = 'OWNER');
create policy crews_no_anonymous on public.crews as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

alter table public.crew_members enable row level security;
revoke all on public.crew_members from anon, authenticated, service_role;
grant select, delete on public.crew_members to authenticated;
-- Inserts via create_crew()/join_crew(); role changes via set_crew_member_role().

create policy crew_members_select_comember on public.crew_members for select to authenticated
  using (crew_id in (select private.my_crew_ids()));
-- Leave (own row), or an OWNER/ADMIN removes a non-owner. ADMINs cannot remove other ADMINs.
create policy crew_members_delete on public.crew_members for delete to authenticated
  using (
    user_id = (select auth.uid())
    or (role = 'MEMBER' and (select private.crew_role(crew_id)) in ('OWNER', 'ADMIN'))
    or (role = 'ADMIN' and (select private.crew_role(crew_id)) = 'OWNER')
  );
create policy crew_members_no_anonymous on public.crew_members as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true)
  with check (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

-- =============================================================================================
-- group_rides
-- =============================================================================================
create table public.group_rides (
  id                uuid primary key, -- UUIDv7 generated by the Worker
  -- Set null: a leader deleting their account must not erase the other riders' history.
  created_by        uuid references auth.users (id) on delete set null,
  crew_id           uuid references public.crews (id) on delete set null,
  name              text not null check (char_length(btrim(name)) between 1 and 60),
  -- 6 characters, alphabet 23456789ABCDEFGHJKMNPQRSTUVWXYZ (CONTRACTS §8), stored upper-case.
  invite_code       text not null check (invite_code ~ '^[2-9A-HJKMNP-Z]{6}$'),
  status            text not null default 'ACTIVE' check (status in ('ACTIVE', 'ENDED')),
  drift_threshold_m integer not null default 2000 check (drift_threshold_m between 500 and 20000),
  created_at        timestamptz not null default now(),
  ended_at          timestamptz,
  updated_at        timestamptz not null default now(),
  check (status = 'ACTIVE' or ended_at is not null)
);
create unique index group_rides_active_invite_code on public.group_rides (invite_code) where status = 'ACTIVE';
-- The Worker's join lookup filters by invite_code without a status predicate.
create index group_rides_invite_code_idx on public.group_rides (invite_code, created_at desc);
create index group_rides_created_by_idx on public.group_rides (created_by) where created_by is not null;
create index group_rides_crew_id_idx on public.group_rides (crew_id) where crew_id is not null;

create trigger group_rides_touch_updated_at
  before update on public.group_rides
  for each row execute function private.touch_updated_at();

create table public.group_ride_members (
  group_ride_id uuid not null references public.group_rides (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  role          text not null check (role in ('LEADER', 'SWEEP', 'MEMBER')),
  join_order    integer not null check (join_order >= 1),
  joined_at     timestamptz not null default now(),
  left_at       timestamptz,
  primary key (group_ride_id, user_id),
  unique (group_ride_id, join_order)
);
-- The composite PK does not index user_id (policy filter + auth.users cascade).
create index group_ride_members_user_id_idx on public.group_ride_members (user_id);

-- DPDP backstop for live location sharing (ARCHITECTURE §6, CONTRACTS §8): the Worker checks
-- group_ride_eligibility() before adding a rider; this refuses the row if it ever forgets. It
-- applies only to NEW members of an ACTIVE ride. An upsert of an existing member (re-join, the
-- end-of-ride archive) and the archive of an ENDED ride are left alone, so a consent withdrawn
-- after the ride can never make the archive fail and lose the other riders' history.
create function private.group_ride_members_require_eligibility() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.group_ride_members m
              where m.group_ride_id = new.group_ride_id and m.user_id = new.user_id)
     or not exists (select 1 from public.group_rides g where g.id = new.group_ride_id and g.status = 'ACTIVE') then
    return new;
  end if;
  if not coalesce((select p.adult_confirmed from public.profiles p where p.id = new.user_id), false) then
    perform private.raise_api_error('FORBIDDEN', 403, 'the rider has not confirmed they are 18 or older',
      '{"reason": "ADULT_CONFIRMATION_REQUIRED"}');
  end if;
  if not private.has_consent(new.user_id, 'group_location_sharing') then
    perform private.raise_api_error('FORBIDDEN', 403, 'the rider has not consented to live location sharing',
      '{"reason": "CONSENT_REQUIRED", "purpose": "group_location_sharing"}');
  end if;
  return new;
end
$$;
revoke execute on function private.group_ride_members_require_eligibility() from public;

create trigger group_ride_members_require_eligibility
  before insert on public.group_ride_members
  for each row execute function private.group_ride_members_require_eligibility();

create table public.group_ride_events (
  group_ride_id   uuid not null references public.group_rides (id) on delete cascade,
  sseq            bigint not null check (sseq >= 1),
  -- Event kinds come from CONTRACTS §7.4; the DB only checks the shape so it is not coupled to
  -- the protocol's list.
  kind            text not null check (kind ~ '^[a-z_]{1,40}$'),
  actor_user_id   uuid references auth.users (id) on delete set null,
  subject_user_id uuid references auth.users (id) on delete set null,
  payload         jsonb not null default '{}'::jsonb
                  check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 16384),
  created_at      timestamptz not null default now(),
  primary key (group_ride_id, sseq)
);
create index group_ride_events_actor_idx on public.group_ride_events (actor_user_id) where actor_user_id is not null;
create index group_ride_events_subject_idx on public.group_ride_events (subject_user_id) where subject_user_id is not null;
create index group_ride_events_created_at_idx on public.group_ride_events (created_at);

-- Group rides the caller takes or took part in (left members keep read access to the history).
create function private.my_group_ride_ids() returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.group_ride_id from public.group_ride_members m where m.user_id = (select auth.uid())
$$;
revoke execute on function private.my_group_ride_ids() from public;
grant execute on function private.my_group_ride_ids() to authenticated;

-- ... plus rides linked to one of the caller's crews (metadata and roster only).
create function private.my_visible_group_ride_ids() returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.group_ride_id from public.group_ride_members m where m.user_id = (select auth.uid())
  union
  select g.id from public.group_rides g
    join public.crew_members cm on cm.crew_id = g.crew_id
   where cm.user_id = (select auth.uid())
$$;
revoke execute on function private.my_visible_group_ride_ids() from public;
grant execute on function private.my_visible_group_ride_ids() to authenticated;

alter table public.group_rides enable row level security;
revoke all on public.group_rides from anon, authenticated, service_role;
-- Every column except invite_code: RLS also lets members of a linked crew read the row, and the
-- Worker's join endpoint needs only the code. Current participants get the code through
-- get_group_ride_invite_code() (migration 0700). Clients must select explicit columns.
grant select (id, created_by, crew_id, name, status, drift_threshold_m, created_at, ended_at, updated_at)
  on public.group_rides to authenticated;
grant select, insert, update, delete on public.group_rides to service_role;

create policy group_rides_select_visible on public.group_rides for select to authenticated
  using (id in (select private.my_visible_group_ride_ids()));
create policy group_rides_no_anonymous on public.group_rides as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

alter table public.group_ride_members enable row level security;
revoke all on public.group_ride_members from anon, authenticated, service_role;
grant select on public.group_ride_members to authenticated;
grant select, insert, update, delete on public.group_ride_members to service_role;

create policy group_ride_members_select_visible on public.group_ride_members for select to authenticated
  using (group_ride_id in (select private.my_visible_group_ride_ids()));
create policy group_ride_members_no_anonymous on public.group_ride_members as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);

alter table public.group_ride_events enable row level security;
revoke all on public.group_ride_events from anon, authenticated, service_role;
grant select on public.group_ride_events to authenticated;
grant select, insert, update, delete on public.group_ride_events to service_role;

-- Events can carry locations (SOS, offline last position): participants only, not crew-wide.
create policy group_ride_events_select_participant on public.group_ride_events for select to authenticated
  using (group_ride_id in (select private.my_group_ride_ids()));
create policy group_ride_events_no_anonymous on public.group_ride_events as restrictive for all to authenticated
  using (((select auth.jwt()) ->> 'is_anonymous')::boolean is not true);
