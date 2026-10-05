-- get_group_style_cards (CONTRACTS §5.4): side-by-side style cards for a group ride. No rankings:
-- rows in join order, bands not scores, no speed, comparative highlights shared within 3 points
-- among riders with at least medium confidence, and only when 2+ riders are eligible.
begin;
set local search_path = extensions, public;
select plan(16);

select tests.remember('lead', tests.create_user('Lead'));
select tests.remember('r2', tests.create_user('Second'));
select tests.remember('r3', tests.create_user('Third'));
select tests.remember('r4', tests.create_user('Fourth'));
select tests.remember('stranger', tests.create_user('Stranger'));
select tests.remember('group', tests.uuid7());

-- Rows written in shuffled order; join_order decides the listing.
insert into public.group_rides (id, created_by, name, invite_code) values (tests.id('group'), tests.id('lead'), 'Coorg loop', 'CRG234');
insert into public.group_ride_members (group_ride_id, user_id, role, join_order) values
  (tests.id('group'), tests.id('r3'), 'MEMBER', 3),
  (tests.id('group'), tests.id('lead'), 'LEADER', 1),
  (tests.id('group'), tests.id('r4'), 'SWEEP', 4),
  (tests.id('group'), tests.id('r2'), 'MEMBER', 2);

select tests.submit_ride_as(tests.id('lead'), tests.ride_payload(tests.uuid7('2026-10-04T01:00:00Z'), jsonb_build_object(
  'groupRideId', tests.id('group'), 'movingTimeS', 9000,
  'scores', '{"brakingSmoothness": 85, "accelerationSmoothness": 70, "corneringSmoothness": 60, "cornerConsistency": 75, "overallSmoothness": 72}'::jsonb,
  'confidence', '{"corneringSmoothness": "low", "cornerConsistency": "medium"}'::jsonb,
  'deltas', '{"brakingSmoothness": 6}'::jsonb)));
-- After an app restart the leader has a second, shorter ride of the same group ride: ignored.
select tests.submit_ride_as(tests.id('lead'), tests.ride_payload(tests.uuid7('2026-10-04T04:00:00Z'), jsonb_build_object(
  'groupRideId', tests.id('group'), 'startedAt', '2026-10-04T04:00:00Z', 'movingTimeS', 600, 'elapsedS', 700,
  'scores', '{"brakingSmoothness": 20}'::jsonb)));
select tests.submit_ride_as(tests.id('r2'), tests.ride_payload(tests.uuid7('2026-10-04T01:00:00Z'), jsonb_build_object(
  'groupRideId', tests.id('group'),
  'scores', '{"brakingSmoothness": 83, "accelerationSmoothness": 50, "corneringSmoothness": 90, "cornerConsistency": 74, "overallSmoothness": 70}'::jsonb,
  'confidence', '{"corneringSmoothness": "low"}'::jsonb,
  'deltas', '{"corneringSmoothness": 9}'::jsonb)));
select tests.submit_ride_as(tests.id('r3'), tests.ride_payload(tests.uuid7('2026-10-04T01:00:00Z'), jsonb_build_object(
  'groupRideId', tests.id('group'),
  'scores', '{"brakingSmoothness": 70, "accelerationSmoothness": 72, "corneringSmoothness": 65, "cornerConsistency": 60, "overallSmoothness": 68}'::jsonb)));

select tests.authenticate_as(tests.id('r2'));
select results_eq(
  format('select user_id, join_order, role from public.get_group_style_cards(%L)', tests.id('group')),
  $$values (tests.id('lead'), 1, 'LEADER'::text), (tests.id('r2'), 2, 'MEMBER'::text),
           (tests.id('r3'), 3, 'MEMBER'::text), (tests.id('r4'), 4, 'SWEEP'::text)$$,
  'one card per member, in join order (never by performance)');
select results_eq(
  format('select display_name, highlights from public.get_group_style_cards(%L)', tests.id('group')),
  $$values ('Lead'::text, array['SMOOTHEST_BRAKING', 'SMOOTHEST_ACCELERATION', 'MOST_CONSISTENT_CORNERS', 'PERSONAL_BEST_BRAKING_SMOOTHNESS']),
           ('Second'::text, array['SMOOTHEST_BRAKING', 'MOST_CONSISTENT_CORNERS']),
           ('Third'::text, array['SMOOTHEST_ACCELERATION']),
           ('Fourth'::text, null::text[])$$,
  'highlights: ties within 3 points are shared, low-confidence traits and lone eligible riders get none');
select is(
  (select bands from public.get_group_style_cards(tests.id('group')) where user_id = tests.id('lead')),
  '{"brakingSmoothness": "EXCELLENT", "cornerConsistency": "GOOD", "overallSmoothness": "GOOD", "corneringSmoothness": "GOOD", "accelerationSmoothness": "GOOD"}'::jsonb,
  'cards carry trait bands from the longest ride of a member who restarted mid-ride');
select is(
  (select braking_timing from public.get_group_style_cards(tests.id('group')) where user_id = tests.id('r3')),
  '{"noBrakingShare": 0.41, "beforeTurnInShare": 0.38, "trailBrakingShare": 0.17, "midCornerShare": 0.04}'::jsonb,
  'cards carry the braking-timing shares');
select is((select lean_p95_rad from public.get_group_style_cards(tests.id('group')) where user_id = tests.id('r3')), 0.44::float8,
          'cards carry lean p95');
select ok(
  (select string_agg(to_jsonb(c)::text, ' ') !~* '(score|mps|speed|rank)' from public.get_group_style_cards(tests.id('group')) c),
  'no scores, speeds or ranks appear anywhere in the cards');
select results_eq(
  format('select ride_id, bands, braking_timing, lean_p95_rad from public.get_group_style_cards(%L) where user_id = %L',
         tests.id('group'), tests.id('r4')),
  $$values (null::uuid, null::jsonb, null::jsonb, null::float8)$$,
  'a member whose ride is not synced yet gets an empty card');
select is(
  array(select column_name::text from information_schema.columns
         where table_schema = 'public' and table_name = 'rides' and column_name ~ 'speed'),
  '{}'::text[], 'no speed columns are kept outside the owner''s summary JSON');

select tests.authenticate_as(tests.id('stranger'));
select is((tests.api_error(format('select * from public.get_group_style_cards(%L)', tests.id('group')))) - 'message' - 'hint',
          '{"code": "NOT_A_MEMBER", "details": {}, "httpStatus": 403}', 'strangers get NOT_A_MEMBER');
select is_empty('select 1 from public.riding_style_profiles', 'and cannot read anyone''s style profiles directly');

select tests.as_service_role();
update public.group_ride_members set left_at = now() where user_id = tests.id('r3');
select tests.authenticate_as(tests.id('r3'));
select is((select count(*)::integer from public.get_group_style_cards(tests.id('group'))), 4,
          'a member who left can still see the group''s cards');

select tests.as_anon();
select throws_ok(format('select * from public.get_group_style_cards(%L)', tests.id('group')), '42501', null,
                 'anon cannot call get_group_style_cards');

select tests.authenticate_as(tests.id('r2'));
select is_empty($$select 1 from public.rides where user_id <> tests.id('r2')$$,
                'co-members still cannot read each other''s ride rows');

-- Withdrawing ride_recording consent stops sharing (DPDP §6(4)): the card is empty, the route is
-- gone and the rider no longer takes part in the comparative highlights.
select tests.as_postgres();
insert into public.consents (user_id, purpose, granted, notice_version) values (tests.id('r3'), 'ride_recording', false, 'test-2');
select tests.authenticate_as(tests.id('r2'));
select results_eq(
  format('select ride_id, bands, highlights from public.get_group_style_cards(%L) where user_id = %L', tests.id('group'), tests.id('r3')),
  $$values (null::uuid, null::jsonb, null::text[])$$,
  'a rider who withdrew ride_recording consent shows an empty card');
select is(
  (select highlights from public.get_group_style_cards(tests.id('group')) where user_id = tests.id('lead')),
  array['SMOOTHEST_BRAKING', 'SMOOTHEST_ACCELERATION', 'MOST_CONSISTENT_CORNERS', 'PERSONAL_BEST_BRAKING_SMOOTHNESS'],
  'the remaining riders'' highlights are computed without them');
select is((select route_shared from public.get_group_ride_routes(tests.id('group')) where user_id = tests.id('r3')), null,
          'and their route is no longer shared');

select * from finish();
rollback;
