-- Crews (persistent riding groups) and group rides: who can see and change what.
-- Group-ride tables are written only by the Worker (service_role); members read them under RLS
-- through the private membership helpers (no 42P17 recursion).
begin;
set local search_path = extensions, public;
select plan(56);

select tests.remember('leader', tests.create_user('Leader'));
select tests.remember('member', tests.create_user('Member'));
select tests.remember('stranger', tests.create_user('Stranger'));
select tests.remember('crewmate', tests.create_user('Crewmate'));
select tests.remember('minor', tests.create_user('Minor', p_adult => false));
select tests.remember('noshare', tests.create_user('NoShare', p_consent => false));

-- ============================================================================ crews
select tests.authenticate_as(tests.id('leader'));
select set_config('tests.crew_code', x ->> 'inviteCode', true), tests.remember('crew', (x ->> 'crewId')::uuid)
  from public.create_crew('  Bangalore Weekend Riders ', 'Sunday breakfast rides') as x;
select matches(current_setting('tests.crew_code'), '^[2-9A-HJKMNP-Z]{8}$', 'create_crew returns an 8-character unambiguous invite code');
select results_eq($$select name from public.crews$$, array['Bangalore Weekend Riders'], 'the creator sees the crew, name trimmed');
select results_eq($$select user_id, role from public.crew_members$$, $$values (tests.id('leader'), 'OWNER'::text)$$,
                  'the creator becomes OWNER');
select throws_ok($$insert into public.crews (name, invite_code) values ('x', 'ABCDEFGH')$$, '42501', null,
                 'crews are created only through create_crew');
select is((tests.api_error($$select public.create_crew('')$$)) ->> 'code', 'VALIDATION_FAILED', 'a crew needs a name');

select tests.authenticate_as(tests.id('member'));
select is(public.join_crew(lower(current_setting('tests.crew_code'))), tests.id('crew'), 'join_crew accepts a lower-case code');
select is(public.join_crew(current_setting('tests.crew_code')), tests.id('crew'), 'join_crew is idempotent');
select is((tests.api_error($$select public.join_crew('ZZZZZZZZ')$$)) ->> 'code', 'INVITE_NOT_FOUND', 'an unknown code is INVITE_NOT_FOUND');
select is_empty($$update public.crews set name = 'Mine now' where id = tests.id('crew') returning 1$$,
                'a plain MEMBER cannot rename the crew');
select is((tests.api_error(format('select public.set_crew_member_role(%L, %L, %L)', tests.id('crew'), tests.id('member'), 'OWNER'))) ->> 'code',
          'FORBIDDEN', 'a MEMBER cannot change roles');
select throws_ok($$insert into public.crew_members (crew_id, user_id, role) values (tests.id('crew'), tests.id('member'), 'OWNER')$$,
                 '42501', null, 'crew membership cannot be written directly');

select tests.authenticate_as(tests.id('crewmate'));
select lives_ok(format('select public.join_crew(%L)', current_setting('tests.crew_code')), 'a third rider joins');

select tests.authenticate_as(tests.id('stranger'));
select is_empty('select 1 from public.crews', 'a stranger cannot see the crew');
select is_empty('select 1 from public.crew_members', 'a stranger cannot see the roster');
select is((tests.api_error(format('select * from public.get_crew_members(%L)', tests.id('crew')))) ->> 'code', 'NOT_A_MEMBER',
          'a stranger cannot list the crew');
select is_empty($$delete from public.crew_members where crew_id = tests.id('crew') returning 1$$,
                'a stranger cannot remove crew members');

select tests.authenticate_as(tests.id('leader'));
select lives_ok(format('select public.set_crew_member_role(%L, %L, %L)', tests.id('crew'), tests.id('member'), 'ADMIN'),
                'the OWNER promotes a member to ADMIN');
select results_eq(format('select user_id, role from public.get_crew_members(%L)', tests.id('crew')),
                  $$values (tests.id('leader'), 'OWNER'::text), (tests.id('member'), 'ADMIN'::text), (tests.id('crewmate'), 'MEMBER'::text)$$,
                  'get_crew_members lists the roster in join order');
select results_eq($$update public.crews set description = 'Sunday rides' where id = tests.id('crew') returning description$$,
                  array['Sunday rides'], 'the OWNER edits the crew');

select tests.authenticate_as(tests.id('member'));
select matches(public.rotate_crew_invite_code(tests.id('crew')), '^[2-9A-HJKMNP-Z]{8}$', 'an ADMIN rotates the invite code');
select is((tests.api_error(format('select public.join_crew(%L)', current_setting('tests.crew_code')))) ->> 'code', 'INVITE_NOT_FOUND',
          'the old invite code stops working');

-- ============================================================================ group rides
select tests.authenticate_as(tests.id('leader'));
select throws_ok($$insert into public.group_rides (id, name, invite_code) values (gen_random_uuid(), 'x', 'ABCDEF')$$,
                 '42501', null, 'riders cannot create group rides directly (Worker only)');

select tests.as_service_role();
select tests.remember('ride', tests.uuid7());
select lives_ok($$insert into public.group_rides (id, created_by, name, invite_code)
                  values (tests.id('ride'), tests.id('leader'), 'Nandi Hills sunrise', 'K7M2QX')$$,
                'the Worker creates a group ride');
select lives_ok($$insert into public.group_ride_members (group_ride_id, user_id, role, join_order) values
                  (tests.id('ride'), tests.id('leader'), 'LEADER', 1), (tests.id('ride'), tests.id('member'), 'MEMBER', 2)$$,
                'the Worker adds members');
select lives_ok($$insert into public.group_ride_events (group_ride_id, sseq, kind, actor_user_id, payload) values
                  (tests.id('ride'), 1, 'stop_requested', tests.id('member'), '{"reason": "fuel"}')$$,
                'the Worker archives an event');
select throws_ok($$insert into public.group_rides (id, name, invite_code) values (gen_random_uuid(), 'Clash', 'K7M2QX')$$,
                 '23505', null, 'an invite code is unique among active rides');
select throws_ok($$insert into public.group_rides (id, name, invite_code) values (gen_random_uuid(), 'Bad', 'ABC10O')$$,
                 '23514', null, 'invite codes use the unambiguous alphabet only');
select throws_ok($$insert into public.group_rides (id, name, invite_code, drift_threshold_m) values (gen_random_uuid(), 'x', 'ABCDEF', 100)$$,
                 '23514', null, 'drift threshold is 500..20000 m');

select tests.authenticate_as(tests.id('member'));
select results_eq($$select name from public.group_rides$$, array['Nandi Hills sunrise'], 'a member sees the group ride');
select results_eq($$select user_id from public.group_ride_members order by join_order$$,
                  array[tests.id('leader'), tests.id('member')], 'a member sees co-members, without policy recursion');
select results_eq($$select kind from public.group_ride_events$$, array['stop_requested'], 'a member reads the archived events');
select throws_ok($$update public.group_rides set name = 'x'$$, '42501', null, 'members cannot change group rides directly');

select tests.authenticate_as(tests.id('stranger'));
select is_empty('select 1 from public.group_rides', 'a stranger cannot see the group ride');
select is_empty('select 1 from public.group_ride_members', 'a stranger cannot see its members');
select is_empty('select 1 from public.group_ride_events', 'a stranger cannot see its events');

-- The invite code admits anyone to the live positions: only current participants get it.
select tests.authenticate_as(tests.id('member'));
select throws_ok($$select invite_code from public.group_rides$$, '42501', null,
                 'invite_code is not readable from the table, even by a participant');
select lives_ok($$select id, name, status, crew_id, created_by, drift_threshold_m, created_at, ended_at from public.group_rides$$,
                'every other group_rides column is readable');
select is(public.get_group_ride_invite_code(tests.id('ride')), 'K7M2QX', 'a current participant gets the code to share it');

-- Linking to a crew: crew members who were not on the ride see its metadata and roster, never
-- events or the invite code.
select is((tests.api_error(format('select public.link_group_ride_to_crew(%L, %L)', tests.id('ride'), tests.id('crew')))) ->> 'code',
          'NOT_LEADER', 'only the leader links a group ride to a crew');
select tests.authenticate_as(tests.id('leader'));
select lives_ok(format('select public.link_group_ride_to_crew(%L, %L)', tests.id('ride'), tests.id('crew')),
                'the leader links the active ride to the crew they own');
select tests.authenticate_as(tests.id('crewmate'));
select results_eq($$select name from public.group_rides$$, array['Nandi Hills sunrise'], 'a crew member sees a crew-linked ride');
select is_empty('select 1 from public.group_ride_events', 'but not its events (they can hold locations)');
select throws_ok($$select invite_code from public.group_rides$$, '42501', null,
                 'nor its invite code (it would let them join and receive every rider''s live position)');
select is((tests.api_error(format('select public.get_group_ride_invite_code(%L)', tests.id('ride')))) ->> 'code',
          'NOT_A_MEMBER', 'get_group_ride_invite_code refuses crew members who are not on the ride');
-- A leader who is only a plain MEMBER of a crew cannot expose their ride to it.
select tests.remember('ride2', tests.create_group_ride(tests.id('crewmate')));
select is((tests.api_error(format('select public.link_group_ride_to_crew(%L, %L)', tests.id('ride2'), tests.id('crew')))) ->> 'code',
          'FORBIDDEN', 'only a crew OWNER or ADMIN can link a ride to the crew');

-- DPDP backstop: the Worker checks group_ride_eligibility() before adding a rider; the table
-- refuses a new member of an active ride without 18+ confirmation or location-sharing consent.
select tests.as_service_role();
select is((tests.api_error(format($$insert into public.group_ride_members (group_ride_id, user_id, role, join_order)
                                    values (%L, %L, 'MEMBER', 3)$$, tests.id('ride'), tests.id('noshare')))) #>> '{details,reason}',
          'CONSENT_REQUIRED', 'a rider without live-location consent cannot be added to an active ride');
select is((tests.api_error(format($$insert into public.group_ride_members (group_ride_id, user_id, role, join_order)
                                    values (%L, %L, 'MEMBER', 3)$$, tests.id('ride'), tests.id('minor')))) #>> '{details,reason}',
          'ADULT_CONFIRMATION_REQUIRED', 'a rider who has not confirmed 18+ cannot be added to an active ride');
select tests.as_postgres();
insert into public.consents (user_id, purpose, granted, notice_version) values (tests.id('member'), 'group_location_sharing', false, 'v2');
select tests.as_service_role();
select lives_ok(format($$insert into public.group_ride_members (group_ride_id, user_id, role, join_order)
                         values (%L, %L, 'MEMBER', 2)
                         on conflict (group_ride_id, user_id) do update set role = excluded.role$$, tests.id('ride'), tests.id('member')),
                'an upsert of an existing member (re-join, end-of-ride archive) is never blocked by a later withdrawal');

-- A member who left keeps read access to the history of a ride they took part in.
select tests.as_service_role();
update public.group_ride_members set left_at = now() where group_ride_id = tests.id('ride') and user_id = tests.id('member');
update public.group_rides set status = 'ENDED', ended_at = now() where id = tests.id('ride');
select lives_ok($$insert into public.group_rides (id, name, invite_code) values (gen_random_uuid(), 'Reuse', 'K7M2QX')$$,
                'an ended ride frees its invite code');
select lives_ok(format($$insert into public.group_ride_members (group_ride_id, user_id, role, join_order, left_at)
                         values (%L, %L, 'MEMBER', 3, now())$$, tests.id('ride'), tests.id('noshare')),
                'the archive of an ENDED ride is not blocked (membership was checked live by the Worker)');
select tests.authenticate_as(tests.id('member'));
select results_eq($$select count(*)::integer from public.group_ride_events$$, array[1], 'a member who left still reads the history');

-- Linked after the ride ended: the leader may only unlink.
select tests.authenticate_as(tests.id('leader'));
select is((tests.api_error(format('select public.link_group_ride_to_crew(%L, %L)', tests.id('ride'), tests.id('crew')))) ->> 'code',
          'RIDE_ENDED', 'an ended ride cannot be linked to a crew afterwards (its riders never agreed to share it)');
select lives_ok(format('select public.link_group_ride_to_crew(%L, null)', tests.id('ride')), 'the leader can still unlink it');
select tests.authenticate_as(tests.id('member'));
select is((tests.api_error(format('select public.get_group_ride_invite_code(%L)', tests.id('ride')))) ->> 'code',
          'NOT_A_MEMBER', 'a rider who left no longer gets the invite code');

-- Ownership succession: the OWNER leaves, the earliest ADMIN takes over; the last one out deletes the crew.
select tests.authenticate_as(tests.id('leader'));
delete from public.crew_members where crew_id = tests.id('crew') and user_id = tests.id('leader');
select tests.as_postgres();
select results_eq($$select user_id from public.crew_members where crew_id = tests.id('crew') and role = 'OWNER'$$,
                  array[tests.id('member')], 'when the OWNER leaves, the ADMIN becomes OWNER');
delete from public.crew_members where crew_id = tests.id('crew');
select is_empty($$select 1 from public.crews where id = tests.id('crew')$$, 'a crew with no members is deleted');

select * from finish();
rollback;
