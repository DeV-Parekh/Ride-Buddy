-- submit_ride (the only write path into rides) and upsert_style_profile: validation, idempotency,
-- ownership, consent gates, generated columns, storage rounding, cascades.
begin;
set local search_path = extensions, public;
select plan(64);

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));
select tests.remember('minor', tests.create_user('Minor', p_adult => false));
select tests.remember('noconsent', tests.create_user('NoConsent', p_consent => false));
select tests.remember('withdrawn', tests.create_user('Withdrawn'));
insert into public.consents (user_id, purpose, granted, notice_version)
values (tests.id('withdrawn'), 'ride_recording', false, 'test-1');
select tests.remember('ride', tests.uuid7('2026-10-05T01:00:00Z'));

-- ============================================================================ happy path
select is(tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.id('ride'))), tests.id('ride'),
          'submit_ride returns the ride id');
select results_eq(
  $$select user_id, started_at, ended_at, timezone, schema_version, distance_m, moving_time_s, elapsed_s,
           elevation_gain_m, max_lean_left_rad, max_lean_right_rad, lean_method, corner_count, overall_confidence,
           placement, app_version, engine_version, core_version
      from public.rides where id = tests.id('ride')$$,
  $$values (tests.id('alice'), '2026-10-05T01:00:00Z'::timestamptz, '2026-10-05T04:12:30Z'::timestamptz, 'Asia/Kolkata'::text,
            1, 182340.0::float8, 10200.0::float8, 11550.0::float8, 1240.0::float8, 0.61::float8, 0.66::float8,
            'KINEMATIC'::text, 3, 'high'::text, 'BODY'::text, '0.2.0'::text, '0.2.0'::text, '0.1.0'::text)$$,
  'summary columns are generated from the RideSummary JSON and the times are set from it');
select is((select corner_count from public.ride_corners where ride_id = tests.id('ride')), 3, 'corners are stored as one array');
select is((select corners -> 1 ->> 'headingChangeRad' from public.ride_corners where ride_id = tests.id('ride')), '0.8235',
          'corner numbers are rounded to 1e-4 in their SI unit');
select is((select corners -> 1 -> 'entry' ->> 'lat' from public.ride_corners where ride_id = tests.id('ride')), '12.971235',
          'corner coordinates are rounded to 1e-6 degrees (0.11 m)');
select results_eq(
  $$select corners #>> '{1,entry,speedMps,value}', corners #>> '{1,entry,offsetS}', corners #>> '{1,lengthM}',
           corners #>> '{1,apex,radiusM,sd}', corners #>> '{1,smoothness,score}'
      from public.ride_corners where ride_id = tests.id('ride')$$,
  $$values ('16.32'::text, '160.123'::text, '43.33'::text, '2.5'::text, '61'::text)$$,
  'speeds and lengths are kept to 1e-2, times to 1 ms, integers unchanged (MeasuredValue fields use their parent''s unit)');
select results_eq(
  $$select scope, computed_at, core_version from public.riding_style_profiles where ride_id = tests.id('ride')$$,
  $$values ('RIDE'::text, '2026-10-05T04:12:31Z'::timestamptz, '0.1.0'::text)$$, 'the per-ride style profile is stored');
select is((select extensions.st_npoints(route::extensions.geometry) from public.rides where id = tests.id('ride')), 50,
          'the route is stored with all its points');
-- Privacy by default: even without zones, others never see where a ride starts or ends (home).
select ok((select extensions.st_numgeometries(route_shared::extensions.geometry) = 1
             from public.rides where id = tests.id('ride')),
          'without privacy zones the shared route is one line');
select results_eq(
  $$select bool_and(along_m between 199 and 501)
      from public.rides r,
           lateral (values (extensions.st_startpoint(extensions.st_geometryn(r.route_shared::extensions.geometry, 1))),
                           (extensions.st_endpoint(extensions.st_geometryn(r.route_shared::extensions.geometry, 1)))) as e(pt),
           lateral (select extensions.st_linelocatepoint(r.route::extensions.geometry, e.pt) as frac) l,
           lateral (select extensions.st_length(extensions.st_linesubstring(r.route::extensions.geometry, 0, l.frac)::extensions.geography) as from_start_m,
                           extensions.st_length(extensions.st_linesubstring(r.route::extensions.geometry, l.frac, 1)::extensions.geography) as to_end_m) d,
           lateral (select least(d.from_start_m, d.to_end_m) as along_m) a
     where r.id = tests.id('ride')$$,
  array[true], 'it starts and ends 200-500 m along the route from the true start and end');
select set_config('tests.shared_wkt', (select extensions.st_astext(route_shared) from public.rides where id = tests.id('ride')), true);
select ok((select extensions.st_hausdorffdistance(route::extensions.geometry,
                    extensions.st_setsrid(extensions.st_geomfromgeojson(tests.route_geojson(50)::text), 4326)) * 111320 < 0.1
             from public.rides where id = tests.id('ride')),
          'quantising to 6 decimals moves the route by under 0.1 m');
select tests.authenticate_as(tests.id('alice'));
select is((select last_active_at is not null from public.profiles), true, 'submitting a ride marks the rider active');

-- ============================================================================ idempotency
select lives_ok($$select tests.submit_ride_as(tests.id('alice'),
                    tests.ride_payload(tests.id('ride'), '{"corners": 5, "distanceM": 150000.5}'))$$,
                'a re-submit with the same rideId succeeds');
select results_eq(
  $$select (select count(*) from public.rides)::integer, (select count(*) from public.ride_corners)::integer,
           (select count(*) from public.riding_style_profiles)::integer$$,
  $$values (1, 1, 1)$$, 're-submitting replaces the ride, its corners and its style profile in place');
select results_eq($$select distance_m, corner_count from public.rides where id = tests.id('ride')$$,
                  $$values (150000.5::float8, 5)$$, 'the re-submitted values win');
select is((select extensions.st_astext(route_shared) from public.rides where id = tests.id('ride')), current_setting('tests.shared_wkt'),
          'the hidden head and tail are fixed per ride (keyed by its id), so re-submits cannot average them out');
select tests.remember('short', tests.uuid7());
select lives_ok(format('select tests.submit_ride_as(%L, %L)', tests.id('alice'), tests.ride_payload(tests.id('short'), '{"routePoints": 5}')),
                'a 400 m ride is accepted');
select ok((select route is not null and route_shared is null from public.rides where id = tests.id('short')),
          'and shares no route at all (shorter than its hidden head and tail)');

-- ============================================================================ ownership
select tests.authenticate_as(tests.id('bob'));
select throws_ok(format('select public.submit_ride(%L)', tests.ride_payload(tests.id('ride'), '{"distanceM": 1}')),
                 '42501', null, 'another rider cannot overwrite a ride by reusing its rideId');
select is_empty('select 1 from public.rides', 'a stranger cannot read the ride');
select is_empty('select 1 from public.ride_corners', 'a stranger cannot read its corners');
select is_empty('select 1 from public.riding_style_profiles', 'a stranger cannot read its style profile');
select is_empty($$delete from public.rides where id = tests.id('ride') returning 1$$, 'a stranger cannot delete the ride');
select tests.as_postgres();
select is((select distance_m from public.rides where id = tests.id('ride')), 150000.5::float8, 'the ride is intact');

-- ============================================================================ validation
select tests.authenticate_as(tests.id('alice'));
create temp table bad_payload (label text, payload jsonb, field text) on commit drop;
grant select on bad_payload to authenticated;
insert into bad_payload values
  ('payload not an object', '[]', 'payload'),
  ('rideId is a v4 UUID', tests.ride_payload(gen_random_uuid()), 'summary.rideId'),
  ('rideId more than a day in the future', tests.ride_payload(tests.uuid7(now() + interval '3 days')), 'summary.rideId'),
  ('schemaVersion 2', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,schemaVersion}', '2'), 'summary.schemaVersion'),
  ('endedAt before startedAt', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,endedAt}', '"2026-10-04T00:00:00.000Z"'), 'summary.endedAt'),
  ('unknown time zone', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,timezone}', '"Mars/Olympus"'), 'summary.timezone'),
  ('unknown placement', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,placement,dominant}', '"HELMET"'), 'summary.placement.dominant'),
  ('negative distance', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,distanceM,value}', '-5'), 'summary.distanceM'),
  ('corner count mismatch', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,corners,count}', '4'), 'corners'),
  ('corners out of order', jsonb_set(tests.ride_payload(tests.uuid7()), '{corners,1,index}', '0'), 'corners'),
  ('style scope not RIDE', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,scope}', '"ALL_TIME"'), 'style'),
  ('style for another ride', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,rideId}', to_jsonb(tests.uuid7()::text)), 'style'),
  ('longitude out of range', jsonb_set(tests.ride_payload(tests.uuid7()), '{routeGeoJson,coordinates,3}', '[200, 12.9]'), 'routeGeoJson'),
  ('route not a LineString', jsonb_set(tests.ride_payload(tests.uuid7()), '{routeGeoJson,type}', '"Polygon"'), 'routeGeoJson'),
  -- Values that used to escape validation (SQLSTATE 22003 / 500, or impossible data).
  ('distance of 1e400', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,distanceM,value}', '1e400'), 'summary.distanceM'),
  ('elapsedS of 1e400', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,durations,elapsedS}', '1e400'), 'summary.durations.elapsedS'),
  ('movingTimeS above elapsedS', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,durations,movingTimeS}', '99999'), 'summary.durations.movingTimeS'),
  ('elapsedS longer than the ride', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,durations,elapsedS}', '20000'), 'summary.durations.elapsedS'),
  ('negative sd', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,distanceM,sd}', '-1'), 'summary.distanceM'),
  ('non-numeric sd', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,distanceM,sd}', '"abc"'), 'summary.distanceM'),
  ('value without confidence', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,distanceM,confidence}', 'null'), 'summary.distanceM'),
  ('lean of 99 rad', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,lean,maxLeftRad,value}', '99'), 'summary.lean.maxLeftRad'),
  ('POSIX offset time zone', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,timezone}', '"+05:30"'), 'summary.timezone'),
  ('GMT offset time zone', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,timezone}', '"GMT+05:30"'), 'summary.timezone'),
  ('POSIX rule time zone', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,timezone}', '"IST-5:30"'), 'summary.timezone'),
  ('corner index as a string', jsonb_set(tests.ride_payload(tests.uuid7()), '{corners,0,index}', '"0"'), 'corners'),
  ('corner nested 3000 levels deep', jsonb_set(tests.ride_payload(tests.uuid7()), '{corners,0,junk}',
                                               (repeat('{"a":', 3000) || '1' || repeat('}', 3000))::jsonb), 'corners'),
  ('oversized corner', jsonb_set(tests.ride_payload(tests.uuid7()), '{corners,0,junk}', to_jsonb(repeat('x', 5000))), 'corners'),
  ('1.9 MB of junk in the summary', jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,route,polyline}',
                                             to_jsonb(repeat(md5('x'), 59000))), 'summary'),
  -- Style profiles drive what co-members see (CONTRACTS §5.3/§5.4).
  ('style score of 100000', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,traits,brakingSmoothness,score}', '100000'), 'style.traits.brakingSmoothness'),
  ('band contradicting the score', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,traits,brakingSmoothness,band}', '"DEVELOPING"'), 'style.traits.brakingSmoothness'),
  ('score without confidence', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,traits,corneringSmoothness,confidence}', 'null'), 'style.traits.corneringSmoothness'),
  ('unknown trait confidence', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,traits,cornerConsistency,confidence}', '"certain"'), 'style.traits.cornerConsistency'),
  ('negative basisCount', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,traits,overallSmoothness,basisCount}', '-1'), 'style.traits.overallSmoothness'),
  ('missing trait', tests.ride_payload(tests.uuid7()) #- '{style,traits,accelerationSmoothness}', 'style.traits.accelerationSmoothness'),
  ('braking share of 7', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,brakingTiming,noBrakingShare}', '7'), 'style.brakingTiming'),
  ('braking shares not summing to 1', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,brakingTiming,noBrakingShare}', '0.9'), 'style.brakingTiming'),
  ('lean p95 of 99 rad', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,leanUsage,p95Rad}', '99'), 'style.leanUsage'),
  ('trait delta of 500', jsonb_set(tests.ride_payload(tests.uuid7()), '{style,vsBaseline,traitDeltas,brakingSmoothness}', '500'), 'style.vsBaseline');
select is(
  array(select b.label from bad_payload b
         where coalesce(tests.api_error(format('select public.submit_ride(%L)', b.payload)), '{}') -> 'details' -> 'fields' ? b.field
               is not true
         order by 1),
  '{}'::text[], 'every invalid payload is rejected as VALIDATION_FAILED naming the offending field');
select is((tests.api_error(format('select public.submit_ride(%L)', (select payload from bad_payload where label = 'schemaVersion 2')))) ->> 'httpStatus',
          '400', 'validation errors map to HTTP 400 through PostgREST');
select is((select count(*)::integer from public.rides), 2, 'no invalid payload created a ride');
select lives_ok(format('select public.submit_ride(%L)', jsonb_set(jsonb_set(jsonb_set(tests.ride_payload(tests.uuid7()),
                  '{style,traits,brakingSmoothness}', '{"score": null, "band": null, "confidence": null, "basisCount": 0, "inputs": {}}'),
                  '{style,brakingTiming}', '{"noBrakingShare": 0.0, "beforeTurnInShare": 0.0, "trailBrakingShare": 0.0, "midCornerShare": 0.0}'),
                  '{style,leanUsage}', '{"p50Rad": null, "p95Rad": null, "maxLeftRad": null, "maxRightRad": null, "leftRightBalance": null}')),
                'a profile with an uncomputable trait, no corners and no lean data is valid (all-null / all-zero, as core emits it)');

select is((tests.api_error(format('select public.submit_ride(%L)',
            jsonb_set(tests.ride_payload(tests.uuid7()), '{summary,route,polyline}', to_jsonb(repeat('x', 2200000)))))) ->> 'code',
          'PAYLOAD_TOO_LARGE', 'payloads over 2 MiB are refused');

-- ============================================================================ routes
select tests.remember('long', tests.uuid7());
select lives_ok(format('select public.submit_ride(%L)', tests.ride_payload(tests.id('long'), '{"routePoints": 3000}')),
                'a route above the 2000-point cap is accepted');
select cmp_ok((select extensions.st_npoints(route::extensions.geometry) from public.rides where id = tests.id('long')), '<=', 2000,
              'and simplified on the server to at most 2000 points');
select tests.remember('still', tests.uuid7());
select lives_ok(format('select public.submit_ride(%L)', jsonb_set(tests.ride_payload(tests.id('still')), '{routeGeoJson}',
                  '{"type": "LineString", "coordinates": [[77.59, 12.97], [77.59, 12.97], [77.59, 12.97]]}')),
                'a ride that never moved is accepted');
select is((select route from public.rides where id = tests.id('still')), null, 'and has no route');
select tests.remember('nullgain', tests.uuid7());
select lives_ok(format('select public.submit_ride(%L)', jsonb_set(tests.ride_payload(tests.id('nullgain')),
                  '{summary,elevation,gainM}', '{"value": null, "confidence": null, "sd": null}')),
                'a metric that could not be estimated is accepted as null');
select is((select elevation_gain_m from public.rides where id = tests.id('nullgain')), null,
          'a JSON null metric becomes SQL NULL, never 0');

-- ============================================================================ bikes and group rides
select tests.as_postgres();
insert into public.bikes (user_id, make, model) values (tests.id('bob'), 'Honda', 'CB350') returning tests.remember('bobs_bike', id);
insert into public.bikes (user_id, make, model) values (tests.id('alice'), 'Royal Enfield', 'Guerrilla 450') returning tests.remember('alices_bike', id);
select tests.remember('group', tests.create_group_ride(tests.id('bob'), array[tests.id('alice')]));
select tests.remember('other_group', tests.create_group_ride(tests.id('bob')));
select tests.authenticate_as(tests.id('alice'));
select is(tests.api_error(format('select public.submit_ride(%L)',
            tests.ride_payload(tests.uuid7(), jsonb_build_object('bikeId', tests.id('bobs_bike'))))) -> 'details' -> 'fields',
          '["summary.bikeId"]', 'a ride cannot reference someone else''s bike');
select is(tests.api_error(format('select public.submit_ride(%L)',
            tests.ride_payload(tests.uuid7(), jsonb_build_object('groupRideId', tests.id('other_group'))))) - 'message' - 'hint',
          '{"code": "NOT_A_MEMBER", "details": {}, "httpStatus": 403}',
          'a ride cannot join a group ride the rider was not part of (no style-card injection)');
select tests.remember('group_ride', tests.uuid7());
select lives_ok(format('select public.submit_ride(%L)', tests.ride_payload(tests.id('group_ride'),
                  jsonb_build_object('groupRideId', tests.id('group'), 'bikeId', tests.id('alices_bike')))),
                'a member submits their ride of the group ride on their own bike');
select results_eq($$select group_ride_id, bike_id from public.rides where id = tests.id('group_ride')$$,
                  $$values (tests.id('group'), tests.id('alices_bike'))$$, 'the ride is linked to the group ride and bike');
select tests.as_postgres();
delete from public.bikes where id = tests.id('alices_bike');
select results_eq($$select group_ride_id, bike_id from public.rides where id = tests.id('group_ride')$$,
                  $$values (tests.id('group'), null::uuid)$$, 'deleting a bike keeps its rides and only clears bike_id');
delete from public.group_ride_members where group_ride_id = tests.id('group') and user_id = tests.id('alice');
select results_eq($$select group_ride_id from public.rides where id = tests.id('group_ride')$$, array[null::uuid],
                  'removing a member from a group ride detaches their ride from it');

-- ============================================================================ consent and identity gates
select tests.authenticate_as(tests.id('minor'));
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7()))) #>> '{details,reason}',
          'ADULT_CONFIRMATION_REQUIRED', 'riders who have not confirmed they are 18+ cannot submit rides');
select tests.authenticate_as(tests.id('noconsent'));
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7()))) #>> '{details,reason}',
          'CONSENT_REQUIRED', 'ride_recording consent is required');
select tests.authenticate_as(tests.id('withdrawn'));
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7()))) ->> 'code',
          'FORBIDDEN', 'a withdrawn consent blocks submission');
select tests.authenticate_as_anonymous(tests.id('alice'));
select throws_ok(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7())), '42501', null,
                 'anonymous sign-ins cannot submit rides');
select tests.as_anon();
select throws_ok(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7())), '42501', null,
                 'anon cannot call submit_ride');

-- ============================================================================ direct writes
select tests.authenticate_as(tests.id('alice'));
select throws_ok($$insert into public.rides (id, user_id, started_at, ended_at, timezone, summary)
                   values (gen_random_uuid(), tests.id('alice'), now(), now(), 'UTC', '{}')$$,
                 '42501', null, 'rides cannot be inserted directly');
select throws_ok($$update public.rides set summary = '{}' where id = tests.id('ride')$$, '42501', null,
                 'the summary cannot be edited directly');
select throws_ok($$insert into public.ride_corners (ride_id, user_id, corners) values (tests.id('ride'), tests.id('alice'), '[]')$$,
                 '42501', null, 'corners cannot be written directly');
select results_eq($$update public.rides set title = 'Nandi Hills' where id = tests.id('ride') returning title$$,
                  array['Nandi Hills'], 'the owner can title a ride');

-- ============================================================================ free-tier quotas
-- The daily counters are pre-loaded instead of submitting hundreds of rides.
select tests.as_postgres();
insert into private.usage_counters (user_id, quota, day, used)
values (tests.id('alice'), 'ridesPerDay', (now() at time zone 'UTC')::date, 30)
on conflict (user_id, quota, day) do update set used = 30;
select tests.authenticate_as(tests.id('alice'));
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7()))) #>> '{details,limit}',
          'ridesPerDay', 'a 31st new ride in one UTC day is refused');
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7()))) ->> 'httpStatus',
          '429', 'as RATE_LIMITED (HTTP 429)');
select lives_ok(format('select public.submit_ride(%L)', tests.ride_payload(tests.id('ride'), '{"corners": 5, "distanceM": 150000.5}')),
                'a re-submit of an existing ride is not a new ride');
select tests.as_postgres();
update private.usage_counters set used = 0 where user_id = tests.id('alice') and quota = 'ridesPerDay';
insert into private.usage_counters (user_id, quota, day, used)
values (tests.id('alice'), 'rideSubmitBytesPerDay', (now() at time zone 'UTC')::date, 16777216 - 1000)
on conflict (user_id, quota, day) do update set used = excluded.used;
select tests.authenticate_as(tests.id('alice'));
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.id('ride')))) #>> '{details,limit}',
          'rideSubmitBytesPerDay', 're-submits are bounded by bytes per day (each rewrite leaves dead tuples until vacuum)');
select tests.as_postgres();
delete from private.usage_counters where user_id = tests.id('alice');
update private.quota_limits set max_value = private.ride_storage_bytes(tests.id('alice')) + 500 where name = 'rideStorageBytesPerUser';
create temp table rides_before on commit drop as select count(*) as n from public.rides;
select tests.authenticate_as(tests.id('alice'));
select is(tests.api_error(format('select public.submit_ride(%L)', tests.ride_payload(tests.uuid7()))) #>> '{details,reason}',
          'STORAGE_QUOTA_EXCEEDED', 'a rider over their storage quota cannot add rides');
select tests.as_postgres();
select is((select count(*) from public.rides), (select n from rides_before), 'and the refused ride left nothing behind');
update private.quota_limits set max_value = 25165824 where name = 'rideStorageBytesPerUser';

-- ============================================================================ rolling style profiles
select tests.authenticate_as(tests.id('alice'));
select isnt(public.upsert_style_profile(jsonb_set(jsonb_set(tests.ride_payload(tests.id('ride')) -> 'style',
              '{scope}', '"ROLLING_30D"'), '{rideId}', 'null')), null, 'upsert_style_profile stores a rolling profile');
select lives_ok($$select public.upsert_style_profile(jsonb_set(jsonb_set(jsonb_set(tests.ride_payload(tests.id('ride')) -> 'style',
                   '{scope}', '"ROLLING_30D"'), '{rideId}', 'null'), '{computedAt}', '"2026-10-06T00:00:00.000Z"'))$$,
                'and updates it in place');
select results_eq($$select count(*)::integer, max(computed_at) from public.riding_style_profiles where scope = 'ROLLING_30D'$$,
                  $$values (1, '2026-10-06T00:00:00Z'::timestamptz)$$, 'one rolling profile per scope');
select is(tests.api_error(format('select public.upsert_style_profile(%L)', tests.ride_payload(tests.id('ride')) -> 'style')) ->> 'code',
          'VALIDATION_FAILED', 'RIDE profiles only come with their ride through submit_ride');
select is(tests.api_error(format('select public.upsert_style_profile(%L)', jsonb_set(jsonb_set(jsonb_set(tests.ride_payload(tests.id('ride')) -> 'style',
            '{scope}', '"ALL_TIME"'), '{rideId}', 'null'), '{traits,brakingSmoothness,score}', '100000'))) -> 'details' -> 'fields',
          '["traits.brakingSmoothness"]', 'rolling profiles are validated like per-ride ones');

-- ============================================================================ delete
select results_eq($$delete from public.rides where id = tests.id('ride') returning id$$, array[tests.id('ride')],
                  'the owner deletes a ride');
select tests.as_postgres();
select results_eq(
  $$select (select count(*) from public.ride_corners where ride_id = tests.id('ride'))::integer,
           (select count(*) from public.riding_style_profiles where ride_id = tests.id('ride'))::integer$$,
  $$values (0, 0)$$, 'its corners and style profile go with it');
select is((select count(*)::integer from private.r2_delete_outbox
            where kind = 'PREFIX' and r2_key = 'raw/' || tests.id('alice') || '/' || tests.id('ride') || '/'), 1,
          'its raw files in R2 are queued for deletion');

select * from finish();
rollback;
