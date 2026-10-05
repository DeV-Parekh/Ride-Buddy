-- Ride Buddy - LOCAL DEVELOPMENT seed data. Applied by `supabase db reset` (config.toml
-- [db.seed]) and by harness/run-tests.sh. Never applied to the hosted project: `supabase db push`
-- does not run seeds. Every person, ride and report below is fictional sample data.
--
-- Rides are written through submit_ride() as their rider, exactly like the app, so the seed also
-- exercises validation, rounding and privacy-zone trimming.
begin;

-- --------------------------------------------------------------------------------------------
-- Payload builder (session-temporary; not part of the schema)
-- --------------------------------------------------------------------------------------------
create function pg_temp.mv(v double precision, c text, sd double precision) returns jsonb
language sql immutable as $$ select jsonb_build_object('value', v, 'confidence', c, 'sd', sd) $$;

-- A ride from (lon0, lat0) to (lon1, lat1): n-point route with gentle bends, k corners, and a
-- style profile whose trait scores are given in p_scores.
create function pg_temp.ride(p_id uuid, p_started timestamptz, p_elapsed_s double precision, p_moving_s double precision,
                             p_lon0 double precision, p_lat0 double precision, p_lon1 double precision, p_lat1 double precision,
                             p_points integer, p_corners integer, p_scores jsonb, p_group uuid, p_bike uuid)
returns jsonb
language plpgsql stable as $$
declare
  v_route jsonb;
  v_corners jsonb;
  v_distance double precision;
  v_traits jsonb := '{}';
  v_trait text;
  v_score double precision;
begin
  select jsonb_agg(jsonb_build_array(
           p_lon0 + (p_lon1 - p_lon0) * i / (p_points - 1) + 0.004 * sin(i / 9.0),
           p_lat0 + (p_lat1 - p_lat0) * i / (p_points - 1) + 0.003 * sin(i / 13.0)) order by i)
    into v_route from generate_series(0, p_points - 1) i;
  v_distance := extensions.st_length(extensions.st_geomfromgeojson(
                  jsonb_build_object('type', 'LineString', 'coordinates', v_route)::text)::extensions.geography);

  select coalesce(jsonb_agg(jsonb_build_object(
           'index', k,
           'direction', case when k % 3 = 0 then 'LEFT' else 'RIGHT' end,
           'headingChangeRad', 0.6 + 0.9 * abs(sin(k * 1.7)),
           'durationS', 3.0 + 2.5 * abs(sin(k * 0.9)),
           'lengthM', 45.0 + 60.0 * abs(sin(k * 1.3)),
           'entry', jsonb_build_object('offsetS', 300.0 + k * 250.0, 'lat', (v_route -> (k * 10 + 5) ->> 1)::float8,
                      'lon', (v_route -> (k * 10 + 5) ->> 0)::float8, 'speedMps', pg_temp.mv(14.0 + 3.0 * sin(k), 'high', 0.2),
                      'leanRad', pg_temp.mv(0.06, 'high', 0.02)),
           'apex', jsonb_build_object('offsetS', 302.0 + k * 250.0, 'lat', (v_route -> (k * 10 + 6) ->> 1)::float8,
                      'lon', (v_route -> (k * 10 + 6) ->> 0)::float8, 'speedMps', pg_temp.mv(11.0 + 2.0 * sin(k), 'high', 0.2),
                      'leanRad', pg_temp.mv((case when k % 3 = 0 then -1 else 1 end) * (0.35 + 0.15 * abs(cos(k))), 'high', 0.03),
                      'radiusM', pg_temp.mv(40.0 + 30.0 * abs(sin(k * 2.1)), 'medium', 3.0)),
           'exit', jsonb_build_object('offsetS', 304.5 + k * 250.0, 'lat', (v_route -> (k * 10 + 7) ->> 1)::float8,
                      'lon', (v_route -> (k * 10 + 7) ->> 0)::float8, 'speedMps', pg_temp.mv(13.5 + 2.0 * sin(k), 'high', 0.2),
                      'leanRad', pg_temp.mv(0.08, 'high', 0.02)),
           'maxLeanRad', pg_temp.mv(0.37 + 0.15 * abs(cos(k)), 'high', 0.03),
           'minSpeedMps', pg_temp.mv(10.9 + 2.0 * sin(k), 'high', 0.2),
           'braking', jsonb_build_object(
                      'pattern', (array['NONE', 'BEFORE_TURN_IN', 'TRAIL_BRAKING', 'BEFORE_TURN_IN'])[k % 4 + 1],
                      'brakedInCorner', k % 4 = 2,
                      'maxDecelMps2', case when k % 4 = 0 then pg_temp.mv(null, null, null) else pg_temp.mv(2.5 + abs(sin(k)), 'high', 0.2) end,
                      'decelAtEntryMps2', case when k % 4 = 2 then 1.8 else 0.0 end,
                      'brakeReleaseOffsetS', case when k % 4 = 2 then 301.2 + k * 250.0 end),
           'exitAccelMps2', pg_temp.mv(1.0 + 0.4 * abs(sin(k)), 'high', 0.15),
           'smoothness', jsonb_build_object('score', 65 + (k * 7) % 25, 'leanRateRmsRadps', 0.2, 'latJerkRmsMps3', 2.3,
                      'longJerkRmsMps3', 1.7),
           'confidence', 'high') order by k), '[]')
    into v_corners from generate_series(0, p_corners - 1) k;

  foreach v_trait in array array['brakingSmoothness', 'accelerationSmoothness', 'corneringSmoothness',
                                 'cornerConsistency', 'overallSmoothness'] loop
    v_score := (p_scores ->> v_trait)::float8;
    v_traits := v_traits || jsonb_build_object(v_trait, jsonb_build_object(
      'score', v_score,
      'band', case when v_score >= 80 then 'EXCELLENT' when v_score >= 60 then 'GOOD' when v_score >= 40 then 'FAIR' else 'DEVELOPING' end,
      'confidence', case when p_corners >= 20 then 'high' when p_corners >= 8 then 'medium' else 'low' end,
      'basisCount', p_corners * 2, 'inputs', '{}'::jsonb));
  end loop;

  return jsonb_build_object(
    'summary', jsonb_build_object(
      'schemaVersion', 1, 'rideId', p_id,
      'startedAt', to_char(p_started at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'endedAt', to_char((p_started + make_interval(secs => p_elapsed_s)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'timezone', 'Asia/Kolkata', 'groupRideId', p_group, 'bikeId', p_bike,
      'device', jsonb_build_object('manufacturer', 'Xiaomi', 'model', '22101320I', 'osName', 'android', 'osVersion', '15',
                  'appVersion', '0.1.0', 'engineVersion', '0.1.0', 'coreVersion', '0.1.0'),
      'placement', '{"dominant": "BODY", "sharesByPlacement": {"MOUNTED": 0.0, "BODY": 0.98, "BAG": 0.0, "UNKNOWN": 0.02}, "changes": 1}'::jsonb,
      'durations', jsonb_build_object('elapsedS', p_elapsed_s, 'movingTimeS', p_moving_s, 'stoppedTimeS', p_elapsed_s - p_moving_s, 'userPausedS', 0),
      'distanceM', pg_temp.mv(round(v_distance::numeric, 1)::float8, 'high', round((v_distance * 0.005)::numeric, 1)::float8),
      'speed', jsonb_build_object('maxMps', pg_temp.mv(24.5, 'high', 0.25),
                 'avgMps', pg_temp.mv(round((v_distance / p_elapsed_s)::numeric, 2)::float8, 'high', 0.08),
                 'movingAvgMps', pg_temp.mv(round((v_distance / p_moving_s)::numeric, 2)::float8, 'high', 0.09)),
      'elevation', jsonb_build_object('gainM', pg_temp.mv(640, 'medium', 40), 'lossM', pg_temp.mv(95, 'medium', 40),
                     'minAltM', 905, 'maxAltM', 1450, 'altRef', 'MSL', 'source', 'GNSS'),
      'lean', jsonb_build_object('method', 'KINEMATIC', 'maxLeftRad', pg_temp.mv(0.52, 'high', 0.03),
                'maxRightRad', pg_temp.mv(0.55, 'high', 0.03), 'p95LeftRad', 0.38, 'p95RightRad', 0.41),
      'accel', jsonb_build_object('maxBrakingMps2', pg_temp.mv(5.2, 'high', 0.2), 'maxAccelMps2', pg_temp.mv(3.1, 'high', 0.2),
                 'maxLatAccelMps2', pg_temp.mv(6.3, 'high', 0.25), 'brakingEventCount', p_corners * 2, 'hardBrakingEventCount', 0),
      'corners', jsonb_build_object('count', p_corners,
                   'leftCount', (select count(*) from generate_series(0, p_corners - 1) k where k % 3 = 0),
                   'rightCount', (select count(*) from generate_series(0, p_corners - 1) k where k % 3 <> 0)),
      'styleProfileRef', jsonb_build_object('scope', 'RIDE', 'rideId', p_id),
      'route', jsonb_build_object('pointCount', p_points),
      'dataQuality', '{"overallConfidence": "high", "accelRateHz": 199.7, "gyroRateHz": 199.7, "baroAvailable": false,
                       "gnssGapS": 0.0, "gnssGapCount": 0, "imuGapS": 0.0, "serviceRestarts": 0, "mockLocation": false, "notes": []}'::jsonb,
      'events', '{"crashCandidates": 0, "sosSent": false}'::jsonb,
      'obd', null,
      'rawSegments', jsonb_build_object('count', ceil(p_elapsed_s / 1800), 'formatVersion', '1.0')),
    'corners', v_corners,
    'style', jsonb_build_object(
      'schemaVersion', 1, 'scope', 'RIDE', 'rideId', p_id,
      'computedAt', to_char((p_started + make_interval(secs => p_elapsed_s + 1)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'coreVersion', '0.1.0',
      'basis', jsonb_build_object('rideCount', 1, 'movingTimeS', p_moving_s, 'distanceM', round(v_distance::numeric, 1),
                 'cornerCount', p_corners, 'brakingEventCount', p_corners * 2, 'accelEventCount', p_corners * 2),
      'traits', v_traits,
      'brakingTiming', '{"noBrakingShare": 0.25, "beforeTurnInShare": 0.5, "trailBrakingShare": 0.25, "midCornerShare": 0.0}'::jsonb,
      'leanUsage', '{"p50Rad": 0.19, "p95Rad": 0.40, "maxLeftRad": 0.52, "maxRightRad": 0.55, "leftRightBalance": 0.05}'::jsonb,
      'fatigue', '{"evaluated": false, "detected": false, "confidence": null}'::jsonb,
      'insights', '[]'::jsonb),
    'routeGeoJson', jsonb_build_object('type', 'LineString', 'coordinates', v_route));
end $$;

create function pg_temp.act_as(p_user uuid) returns void
language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'is_anonymous', false)::text, true);
end $$;

create function pg_temp.act_as_owner() returns void
language plpgsql as $$
begin
  perform set_config('role', 'none', true);
  perform set_config('request.jwt.claims', '', true);
end $$;

-- --------------------------------------------------------------------------------------------
-- Riders (the sign-up trigger creates their profiles)
-- --------------------------------------------------------------------------------------------
-- Sign-up is invite-only during the beta: invite the fictional riders first.
insert into private.signup_allowlist (email, note) values
  ('asha@example.test', 'dev seed'), ('ravi@example.test', 'dev seed'), ('meera@example.test', 'dev seed');

insert into auth.users (id, email, raw_user_meta_data) values
  ('5eed0000-0000-4000-8000-000000000001', 'asha@example.test',  '{"full_name": "Asha Rao"}'),
  ('5eed0000-0000-4000-8000-000000000002', 'ravi@example.test',  '{"full_name": "Ravi Kumar"}'),
  ('5eed0000-0000-4000-8000-000000000003', 'meera@example.test', '{"full_name": "Meera Iyer"}');

update public.profiles set adult_confirmed = true where id::text like '5eed0000-%';

insert into public.consents (user_id, purpose, granted, notice_version, app_version)
select u.id, p.purpose, true, '2026-10', '0.1.0'
  from auth.users u
 cross join (values ('ride_recording'), ('group_location_sharing')) as p(purpose)
 where u.id::text like '5eed0000-%';
insert into public.consents (user_id, purpose, granted, notice_version, app_version) values
  ('5eed0000-0000-4000-8000-000000000001', 'raw_upload', true, '2026-10', '0.1.0');

insert into public.bikes (id, user_id, make, model, variant, year, nickname, is_default) values
  ('5eedb000-0000-4000-8000-000000000001', '5eed0000-0000-4000-8000-000000000001', 'Royal Enfield', 'Guerrilla 450', 'Flash', 2026, 'Gori', true),
  ('5eedb000-0000-4000-8000-000000000002', '5eed0000-0000-4000-8000-000000000002', 'KTM', '390 Adventure', null, 2024, null, true);

-- Asha's home zone, near where her rides start (shared routes are trimmed around it).
insert into public.privacy_zones (user_id, label, center, radius_m) values
  ('5eed0000-0000-4000-8000-000000000001', 'Home', 'SRID=4326;POINT(77.5950 12.9720)', 200);

insert into public.emergency_contacts (user_id, name, phone_e164, relation) values
  ('5eed0000-0000-4000-8000-000000000001', 'Kiran Rao', '+919800000001', 'sibling');

-- --------------------------------------------------------------------------------------------
-- A crew and a finished group ride (group tables are written by the Worker = service_role)
-- --------------------------------------------------------------------------------------------
select pg_temp.act_as('5eed0000-0000-4000-8000-000000000001');
select set_config('seed.crew', (public.create_crew('Bengaluru Sunrise Riders', 'Early Sunday rides, back before breakfast.') ->> 'crewId'), true);
select pg_temp.act_as_owner();
select set_config('seed.crew_code', (select invite_code from public.crews where id = current_setting('seed.crew')::uuid), true);
select pg_temp.act_as('5eed0000-0000-4000-8000-000000000002');
select public.join_crew(current_setting('seed.crew_code'));
select pg_temp.act_as('5eed0000-0000-4000-8000-000000000003');
select public.join_crew(current_setting('seed.crew_code'));
select pg_temp.act_as_owner();

insert into public.group_rides (id, created_by, crew_id, name, invite_code, status, drift_threshold_m, created_at, ended_at) values
  ('01a0e037-0fa0-7000-8000-000000000002', '5eed0000-0000-4000-8000-000000000001', current_setting('seed.crew')::uuid,
   'Nandi Hills sunrise', 'NDH7K2', 'ENDED', 2000, '2026-09-27T00:15:00Z', '2026-09-27T03:40:00Z');
insert into public.group_ride_members (group_ride_id, user_id, role, join_order, joined_at) values
  ('01a0e037-0fa0-7000-8000-000000000002', '5eed0000-0000-4000-8000-000000000001', 'LEADER', 1, '2026-09-27T00:15:00Z'),
  ('01a0e037-0fa0-7000-8000-000000000002', '5eed0000-0000-4000-8000-000000000002', 'MEMBER', 2, '2026-09-27T00:17:00Z'),
  ('01a0e037-0fa0-7000-8000-000000000002', '5eed0000-0000-4000-8000-000000000003', 'SWEEP',  3, '2026-09-27T00:18:00Z');
insert into public.group_ride_events (group_ride_id, sseq, kind, actor_user_id, subject_user_id, payload, created_at) values
  ('01a0e037-0fa0-7000-8000-000000000002', 1, 'stop_requested', '5eed0000-0000-4000-8000-000000000003', null,
   '{"reason": "FUEL"}', '2026-09-27T01:10:00Z'),
  ('01a0e037-0fa0-7000-8000-000000000002', 2, 'alert_cleared', '5eed0000-0000-4000-8000-000000000001', null,
   '{}', '2026-09-27T01:25:00Z'),
  ('01a0e037-0fa0-7000-8000-000000000002', 3, 'ride_ended', '5eed0000-0000-4000-8000-000000000001', null,
   '{}', '2026-09-27T03:40:00Z');

-- --------------------------------------------------------------------------------------------
-- Rides, submitted as their riders. Meera's group ride is deliberately not synced yet, so her
-- style card shows the "waiting for sync" state.
-- --------------------------------------------------------------------------------------------
select pg_temp.act_as('5eed0000-0000-4000-8000-000000000001');
select public.submit_ride(pg_temp.ride('01a0bc38-4740-7000-8000-000000000001', '2026-09-20T00:30:00Z', 7200, 6300,
         77.5946, 12.9716, 77.7500, 13.1000, 400, 24,
         '{"brakingSmoothness": 78, "accelerationSmoothness": 71, "corneringSmoothness": 74, "cornerConsistency": 66, "overallSmoothness": 73}',
         null, '5eedb000-0000-4000-8000-000000000001'));
select public.submit_ride(pg_temp.ride('01a0e03b-a380-7000-8000-000000000003', '2026-09-27T00:20:00Z', 11400, 10100,
         77.5946, 12.9716, 77.6835, 13.3702, 900, 36,
         '{"brakingSmoothness": 82, "accelerationSmoothness": 72, "corneringSmoothness": 77, "cornerConsistency": 70, "overallSmoothness": 76}',
         '01a0e037-0fa0-7000-8000-000000000002', '5eedb000-0000-4000-8000-000000000001'));
select public.upsert_style_profile(jsonb_set(jsonb_set(jsonb_set(
         pg_temp.ride('01a0e03b-a380-7000-8000-000000000003', '2026-09-27T00:20:00Z', 11400, 10100, 77.5946, 12.9716, 77.6835, 13.3702, 10, 30,
           '{"brakingSmoothness": 80, "accelerationSmoothness": 72, "corneringSmoothness": 76, "cornerConsistency": 68, "overallSmoothness": 74}',
           null, null) -> 'style', '{scope}', '"ROLLING_30D"'), '{rideId}', 'null'),
         '{basis,rideCount}', '2'));

select pg_temp.act_as('5eed0000-0000-4000-8000-000000000002');
select public.submit_ride(pg_temp.ride('01a0e03c-8de0-7000-8000-000000000004', '2026-09-27T00:21:00Z', 11300, 10050,
         77.6010, 12.9800, 77.6835, 13.3702, 850, 35,
         '{"brakingSmoothness": 80, "accelerationSmoothness": 64, "corneringSmoothness": 79, "cornerConsistency": 72, "overallSmoothness": 74}',
         '01a0e037-0fa0-7000-8000-000000000002', '5eedb000-0000-4000-8000-000000000002'));

-- Anonymous-by-design OBD compatibility sample (clearly marked as not a real report).
select pg_temp.act_as('5eed0000-0000-4000-8000-000000000001');
insert into public.obd_compat_reports (make, model, year, variant, connector, elm_protocol, adapter_name, supported_pids, dtc_read_ok)
values ('Royal Enfield', 'Guerrilla 450', 2026, 'Flash', 'OTHER', 'UNKNOWN', 'dev seed - not a real report', '{}', null);

select pg_temp.act_as_owner();
commit;
