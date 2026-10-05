-- Personal statistics and trends (the rider vs their own history) and the DPDP data inventory.
-- Invoker functions: RLS scopes them to the caller, so nobody can aggregate someone else's rides.
begin;
set local search_path = extensions, public;
select plan(16);

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));
select tests.remember('carol', tests.create_user('Carol'));
insert into public.bikes (user_id, make, model) values (tests.id('alice'), 'Royal Enfield', 'Guerrilla 450')
returning tests.remember('bike', id);

select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.uuid7('2026-09-01T01:00:00Z'), jsonb_build_object(
  'startedAt', '2026-09-01T01:00:00Z', 'distanceM', 100000, 'movingTimeS', 3600, 'elapsedS', 4000, 'corners', 3,
  'bikeId', tests.id('bike'))));
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.uuid7('2026-09-10T01:00:00Z'), jsonb_build_object(
  'startedAt', '2026-09-10T01:00:00Z', 'distanceM', 50000, 'movingTimeS', 1800, 'elapsedS', 2000, 'corners', 2,
  'overallConfidence', 'low')));
-- 20:00 UTC on Sunday 6 Sep is 01:30 IST on Monday 7 Sep: it belongs to the local week of 7 Sep.
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.uuid7('2026-09-06T20:00:00Z'), jsonb_build_object(
  'startedAt', '2026-09-06T20:00:00Z', 'distanceM', 25000, 'movingTimeS', 900, 'elapsedS', 1000, 'corners', 0,
  'scores', '{"brakingSmoothness": 80}'::jsonb, 'confidence', '{"cornerConsistency": "low"}'::jsonb)));
select tests.submit_ride_as(tests.id('bob'), tests.ride_payload(tests.uuid7('2026-09-02T01:00:00Z'),
  '{"startedAt": "2026-09-02T01:00:00Z", "distanceM": 999999}'));

-- Carol: one ride whose distance could not be estimated, one with a medium-confidence distance.
select tests.submit_ride_as(tests.id('carol'), jsonb_set(jsonb_set(tests.ride_payload(tests.uuid7('2026-07-01T01:00:00Z'),
  '{"startedAt": "2026-07-01T01:00:00Z"}'), '{summary,distanceM}', '{"value": null, "confidence": null, "sd": null}'),
  '{summary,elevation,gainM}', '{"value": 500, "confidence": "low", "sd": null}'));
select tests.submit_ride_as(tests.id('carol'), jsonb_set(tests.ride_payload(tests.uuid7('2026-07-02T01:00:00Z'),
  '{"startedAt": "2026-07-02T01:00:00Z"}'), '{summary,distanceM}', '{"value": 30000, "confidence": "medium", "sd": 600}'));

select tests.authenticate_as(tests.id('alice'));
select is(
  public.get_personal_stats() - 'firstRideAt' - 'lastRideAt',
  '{"rideCount": 3, "distanceM": {"value": 175000, "confidence": "high", "sd": 2730}, "ridesWithUnknownDistance": 0,
    "elevationGainM": {"value": 3720, "confidence": "medium", "sd": 180}, "ridesWithUnknownElevationGain": 0,
    "movingTimeS": 6300, "elapsedS": 7000, "cornerCount": 5,
    "maxLeanLeftRad": {"value": 0.61, "confidence": "high", "sd": 0.03},
    "maxLeanRightRad": {"value": 0.66, "confidence": "high", "sd": 0.03}, "leanRecordBasisRideCount": 3,
    "groupRideCount": 0, "lowConfidenceRideCount": 1, "ridesByPlacement": {"BODY": 3}}'::jsonb,
  'get_personal_stats totals the caller''s own rides, measured totals as MeasuredValues');
select is((public.get_personal_stats() #>> '{distanceM,sd}')::float8, 3 * 910.0::float8,
          'the total''s sd is the sum of the rides'' sds: an upper bound that holds when one phone''s errors are correlated');
select is((public.get_personal_stats() ->> 'firstRideAt')::timestamptz, '2026-09-01T01:00:00Z'::timestamptz, 'first ride date');
select is((public.get_personal_stats('2026-09-05T00:00:00Z', null) ->> 'rideCount')::integer, 2, 'a date range filters rides');
select is((public.get_personal_stats(null, null, tests.id('bike')) #>> '{distanceM,value}')::float8, 100000::float8, 'a bike filter works');

select results_eq(
  $$select bucket_start, ride_count, distance_m, corner_count, braking_smoothness, corner_consistency
      from public.get_personal_trends('2026-08-01T00:00:00Z', '2026-10-01T00:00:00Z', 'week')$$,
  $$values ('2026-08-31'::date, 1, 100000::float8, 3, 70.0::numeric, 70.0::numeric),
           ('2026-09-07'::date, 2, 75000::float8, 2, 75.0::numeric, 70.0::numeric)$$,
  'weekly trends bucket by local date and average only medium+ confidence trait scores');
select results_eq(
  $$select distance_sd_m, distance_confidence, rides_with_unknown_distance, trait_ride_counts
      from public.get_personal_trends('2026-08-01T00:00:00Z', '2026-10-01T00:00:00Z', 'week') where bucket_start = '2026-09-07'$$,
  $$values (1820::float8, 'high'::text, 0,
            '{"brakingSmoothness": 2, "accelerationSmoothness": 2, "corneringSmoothness": 2, "cornerConsistency": 1, "overallSmoothness": 2}'::jsonb)$$,
  'trend buckets carry the distance uncertainty and how many rides each trait average rests on');
select is((tests.api_error($$select * from public.get_personal_trends(now() - interval '1 day', now(), 'year')$$)) ->> 'code',
          'VALIDATION_FAILED', 'unknown bucket sizes are rejected');

select is(
  public.get_my_data_inventory() - 'userId' - 'rides' - 'rawSegments',
  '{"profile": 1, "bikes": 1, "consents": 3, "privacyZones": 0, "emergencyContacts": 0, "devices": 0, "corners": 5,
    "styleProfiles": 3, "crewMemberships": 0, "groupRideMemberships": 0, "groupRideEventsAboutMe": 0,
    "crashEvents": 0, "obdSnapshots": 0, "dtcEvents": 0, "obdCompatReports": 0}'::jsonb,
  'get_my_data_inventory summarises what is held about the caller (DPDP §11)');
select is((public.get_my_data_inventory() #>> '{rides,count}')::integer, 3, 'the inventory counts the caller''s rides');

select tests.authenticate_as(tests.id('bob'));
select is((public.get_personal_stats() ->> 'rideCount')::integer, 1, 'another rider''s stats contain only their own ride');
select is((public.get_personal_stats() #>> '{distanceM,value}')::float8, 999999::float8, 'and only their own distance');

select tests.authenticate_as(tests.id('carol'));
select is(public.get_personal_stats() -> 'distanceM', '{"value": 30000, "confidence": "medium", "sd": 600}'::jsonb,
          'a ride with unknown distance is left out of the total, never counted as 0; confidence is the minimum');
select is((public.get_personal_stats() ->> 'ridesWithUnknownDistance')::integer, 1, 'and the total says it is partial');
select is(public.get_personal_stats() -> 'elevationGainM', '{"value": 1740, "confidence": "low", "sd": null}'::jsonb,
          'a total with a contribution of unknown sd has no sd, and low confidence if any part is low');

select tests.as_anon();
select throws_ok('select public.get_personal_stats()', '42501', null, 'anon has no personal stats');

select * from finish();
rollback;
