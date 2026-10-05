-- Test bootstrap. Runs first (pg_prove and `supabase test db` run files in name order) and is
-- COMMITTED, unlike every other file, so the helpers below exist for the rest of the suite.
-- Test-only: it never runs against a real project (`supabase db push` ignores supabase/tests).
--
-- Identity switching follows the Supabase testing guide: the API roles plus a
-- request.jwt.claims GUC, which is what auth.uid() / auth.jwt() read.
begin;
set local search_path = extensions, public;

create extension if not exists pgtap with schema extensions;

-- Tests assert while running as anon/authenticated/service_role, so those roles need EXECUTE on
-- pgTAP whatever default privileges the database applies to newly created extensions.
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure
      from pg_proc p
      join pg_depend d on d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
      join pg_extension e on e.oid = d.refobjid and e.extname = 'pgtap'
  loop
    execute format('grant execute on function %s to anon, authenticated, service_role', f);
  end loop;
end
$$;

create schema if not exists tests;
grant usage on schema tests to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- Identity switching. These must NOT have a SET clause or be SECURITY DEFINER: either would undo
-- the role/claims change when the function returns.
-- ---------------------------------------------------------------------------------------------
create function tests.authenticate_as(p_user_id uuid) returns void
language plpgsql as $$
begin
  perform pg_catalog.set_config('role', 'authenticated', true);
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.jsonb_build_object(
    'sub', p_user_id, 'role', 'authenticated', 'aud', 'authenticated', 'is_anonymous', false)::text, true);
end $$;

-- A Supabase anonymous sign-in: role authenticated, but is_anonymous = true.
create function tests.authenticate_as_anonymous(p_user_id uuid) returns void
language plpgsql as $$
begin
  perform pg_catalog.set_config('role', 'authenticated', true);
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.jsonb_build_object(
    'sub', p_user_id, 'role', 'authenticated', 'aud', 'authenticated', 'is_anonymous', true)::text, true);
end $$;

create function tests.as_anon() returns void
language plpgsql as $$
begin
  perform pg_catalog.set_config('role', 'anon', true);
  perform pg_catalog.set_config('request.jwt.claims', '{"role": "anon"}', true);
end $$;

-- The Worker: secret key, no user token (CONTRACTS §9).
create function tests.as_service_role() returns void
language plpgsql as $$
begin
  perform pg_catalog.set_config('role', 'service_role', true);
  perform pg_catalog.set_config('request.jwt.claims', '{"role": "service_role"}', true);
end $$;

-- Back to the migration owner (postgres), e.g. to arrange fixtures.
create function tests.as_postgres() returns void
language plpgsql as $$
begin
  perform pg_catalog.set_config('role', 'none', true);
  perform pg_catalog.set_config('request.jwt.claims', '', true);
end $$;

-- Named ids for the current test transaction (a transaction-local GUC, readable by every role).
create function tests.remember(p_key text, p_id uuid) returns uuid
language sql as $$ select pg_catalog.set_config('tests.' || p_key, p_id::text, true)::uuid $$;

create function tests.id(p_key text) returns uuid
language sql stable as $$ select pg_catalog.current_setting('tests.' || p_key)::uuid $$;

-- Runs p_sql as the current role and returns the CONTRACTS §12 error it raised through
-- private.raise_api_error (SQLSTATE PGRST) as {code, message, details, hint, httpStatus}, or null
-- when it succeeded. Other errors propagate. On error the statement's effects are rolled back
-- (exception-block subtransaction); on success they stay.
create function tests.api_error(p_sql text) returns jsonb
language plpgsql as $$
declare
  v_message text;
  v_detail text;
begin
  execute p_sql;
  return null;
exception when sqlstate 'PGRST' then
  get stacked diagnostics v_message = message_text, v_detail = pg_exception_detail;
  return v_message::jsonb || pg_catalog.jsonb_build_object('httpStatus', (v_detail::jsonb ->> 'status')::integer);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Fixtures (SECURITY DEFINER so they work whatever role the test is currently using).
-- ---------------------------------------------------------------------------------------------

-- A signed-up user (allow-listed first: sign-up is invite-only during the beta). By default an
-- adult who consented to ride recording, live location sharing and raw upload, so submit_ride,
-- group-ride membership and raw segments work.
create function tests.create_user(p_name text, p_adult boolean default true, p_consent boolean default true)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := pg_catalog.gen_random_uuid();
  v_email text := v_id::text || '@example.test';
begin
  insert into private.signup_allowlist (email) values (v_email);
  insert into auth.users (id, email, raw_user_meta_data)
  values (v_id, v_email, pg_catalog.jsonb_build_object('full_name', p_name));
  if p_adult then
    update public.profiles set adult_confirmed = true where id = v_id;
  end if;
  if p_consent then
    insert into public.consents (user_id, purpose, granted, notice_version)
    select v_id, purpose, true, 'test-1'
      from pg_catalog.unnest(array['ride_recording', 'group_location_sharing', 'raw_upload']) as purpose;
  end if;
  return v_id;
end $$;

-- Rows of p_table whose p_column equals p_value / whose text form contains p_needle (erasure scans).
create function tests.count_where(p_table regclass, p_column name, p_value uuid) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare
  v_count bigint;
begin
  execute format('select count(*) from %s where %I = $1', p_table, p_column) into v_count using p_value;
  return v_count;
end $$;

create function tests.count_like(p_table regclass, p_column name, p_needle text) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare
  v_count bigint;
begin
  execute format('select count(*) from %s where pg_catalog.strpos(%I::text, $1) > 0', p_table, p_column)
    into v_count using p_needle;
  return v_count;
end $$;

-- A UUIDv7 (RFC 9562 §5.7) for timestamp p_at: 48-bit unix ms, version 7, variant 10, random rest.
-- PostgreSQL 16/17 have no uuidv7().
create function tests.uuid7(p_at timestamptz default now()) returns uuid
language plpgsql volatile set search_path = '' as $$
declare
  v_ms text := pg_catalog.lpad(pg_catalog.to_hex((extract(epoch from p_at) * 1000)::bigint), 12, '0');
  v_rand text := pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', '');
begin
  return (substr(v_ms, 1, 8) || '-' || substr(v_ms, 9, 4) || '-7' || substr(v_rand, 1, 3) || '-'
          || substr('89ab', (pg_catalog.get_byte(pg_catalog.decode(substr(v_rand, 4, 2), 'hex'), 0) % 4) + 1, 1)
          || substr(v_rand, 6, 3) || '-' || substr(v_rand, 9, 12))::uuid;
end $$;

-- A group ride created as the Worker would (service_role writes, CONTRACTS §8). The leader gets
-- join_order 1; members follow in array order.
create function tests.create_group_ride(p_leader uuid, p_members uuid[] default '{}', p_code text default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := tests.uuid7();
  i integer;
begin
  insert into public.group_rides (id, created_by, name, invite_code)
  values (v_id, p_leader, 'Sunday ride',
          coalesce(p_code, pg_catalog.upper(substr(pg_catalog.translate(pg_catalog.gen_random_uuid()::text,
                    '-01iloIL', ''), 1, 6))));
  insert into public.group_ride_members (group_ride_id, user_id, role, join_order)
  values (v_id, p_leader, 'LEADER', 1);
  for i in 1 .. coalesce(pg_catalog.array_length(p_members, 1), 0) loop
    insert into public.group_ride_members (group_ride_id, user_id, role, join_order)
    values (v_id, p_members[i], 'MEMBER', i + 1);
  end loop;
  return v_id;
end $$;

-- A MeasuredValue (CONTRACTS §3.1).
create function tests.mv(p_value double precision, p_conf text default 'high', p_sd double precision default null)
returns jsonb
language sql immutable set search_path = '' as $$
  select pg_catalog.jsonb_build_object('value', p_value, 'confidence', p_conf, 'sd', p_sd)
$$;

-- A GeoJSON LineString of p_points vertices, about 100 m apart, heading north-east from
-- (p_lon, p_lat) with a deterministic wiggle so no three points are collinear.
create function tests.route_geojson(p_points integer, p_lon double precision default 77.5946,
                                    p_lat double precision default 12.9716)
returns jsonb
language sql immutable set search_path = '' as $$
  select pg_catalog.jsonb_build_object('type', 'LineString', 'coordinates',
           pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
             p_lon + i * 0.00065 + 0.0002 * sin(i * 0.7),
             p_lat + i * 0.00065 + 0.0002 * cos(i * 1.3)) order by i))
    from pg_catalog.generate_series(0, p_points - 1) as i
$$;

-- A Corner (CONTRACTS §5.2) with long, unrounded doubles (to exercise storage rounding).
create function tests.corner(p_index integer) returns jsonb
language sql immutable set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'index', p_index,
    'direction', case when p_index % 2 = 0 then 'LEFT' else 'RIGHT' end,
    'headingChangeRad', 0.7 + (p_index % 7) * 0.1234567891,
    'durationS', 3.1 + (p_index % 5) * 0.4123456789,
    'lengthM', 40.0 + (p_index % 11) * 3.3333333333,
    'entry', pg_catalog.jsonb_build_object('offsetS', 100.0 + p_index * 60.123456789, 'lat', 12.97 + p_index * 0.0012345678,
             'lon', 77.59 + p_index * 0.0012345678, 'speedMps', tests.mv(16.2 + p_index % 3 * 0.1234567, 'high', 0.2),
             'leanRad', tests.mv(0.08, 'high', 0.02)),
    'apex', pg_catalog.jsonb_build_object('offsetS', 102.2 + p_index * 60.123456789, 'lat', 12.9701 + p_index * 0.0012345678,
             'lon', 77.5901 + p_index * 0.0012345678, 'speedMps', tests.mv(12.9 + p_index % 4 * 0.1234567, 'high', 0.2),
             'leanRad', tests.mv(0.52 + (p_index % 9) * 0.0123456789, 'high', 0.03),
             'radiusM', tests.mv(33.0 + p_index % 13 * 1.987654321, 'medium', 2.5)),
    'exit', pg_catalog.jsonb_build_object('offsetS', 104.6 + p_index * 60.123456789, 'lat', 12.9702 + p_index * 0.0012345678,
             'lon', 77.5902 + p_index * 0.0012345678, 'speedMps', tests.mv(15.7, 'high', 0.2),
             'leanRad', tests.mv(0.10, 'high', 0.02)),
    'maxLeanRad', tests.mv(0.54 + (p_index % 9) * 0.0123456789, 'high', 0.03),
    'minSpeedMps', tests.mv(12.8, 'high', 0.2),
    'braking', pg_catalog.jsonb_build_object('pattern', 'TRAIL_BRAKING', 'brakedInCorner', true,
             'maxDecelMps2', tests.mv(3.4 + (p_index % 6) * 0.111111111, 'high', 0.2),
             'decelAtEntryMps2', 2.1, 'brakeReleaseOffsetS', 101.9 + p_index * 60.123456789),
    'exitAccelMps2', tests.mv(1.2, 'high', 0.15),
    'smoothness', pg_catalog.jsonb_build_object('score', 60 + p_index % 30, 'leanRateRmsRadps', 0.2123456789,
             'latJerkRmsMps3', 2.4123456789, 'longJerkRmsMps3', 1.8123456789),
    'confidence', 'high')
$$;

-- A complete, valid submit_ride payload built from the CONTRACTS §5 examples.
-- p_opts keys (all optional): corners (int, default 3), routePoints (int, default 50; 0 = no
-- route), groupRideId, bikeId, startedAt (ISO), elapsedS, movingTimeS, distanceM, scores
-- {trait: score}, confidence {trait: conf}, deltas {trait: delta}, overallConfidence, placement.
create function tests.ride_payload(p_ride_id uuid, p_opts jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_corners integer := coalesce((p_opts ->> 'corners')::integer, 3);
  v_points integer := coalesce((p_opts ->> 'routePoints')::integer, 50);
  v_started timestamptz := coalesce((p_opts ->> 'startedAt')::timestamptz, '2026-10-05T01:00:00Z'::timestamptz);
  v_elapsed double precision := coalesce((p_opts ->> 'elapsedS')::double precision, 11550.0);
  v_moving double precision := coalesce((p_opts ->> 'movingTimeS')::double precision, 10200.0);
  v_distance double precision := coalesce((p_opts ->> 'distanceM')::double precision, 182340.0);
  v_traits jsonb := '{}'::jsonb;
  v_deltas jsonb := '{}'::jsonb;
  v_trait text;
  v_score double precision;
  v_summary jsonb;
  v_style jsonb;
begin
  foreach v_trait in array array['brakingSmoothness', 'accelerationSmoothness', 'corneringSmoothness',
                                 'cornerConsistency', 'overallSmoothness'] loop
    v_score := coalesce((p_opts #>> array['scores', v_trait])::double precision, 70);
    v_traits := v_traits || pg_catalog.jsonb_build_object(v_trait, pg_catalog.jsonb_build_object(
      'score', v_score,
      'band', case when v_score >= 80 then 'EXCELLENT' when v_score >= 60 then 'GOOD'
                   when v_score >= 40 then 'FAIR' else 'DEVELOPING' end,
      'confidence', coalesce(p_opts #>> array['confidence', v_trait], 'high'),
      'basisCount', 50, 'inputs', '{}'::jsonb));
    v_deltas := v_deltas || pg_catalog.jsonb_build_object(v_trait,
      coalesce((p_opts #>> array['deltas', v_trait])::double precision, 0.0));
  end loop;

  v_summary := pg_catalog.jsonb_build_object(
    'schemaVersion', 1,
    'rideId', p_ride_id,
    'startedAt', pg_catalog.to_char(v_started at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'endedAt', pg_catalog.to_char((v_started + pg_catalog.make_interval(secs => v_elapsed)) at time zone 'UTC',
                                  'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'timezone', 'Asia/Kolkata',
    'groupRideId', p_opts -> 'groupRideId',
    'bikeId', p_opts -> 'bikeId',
    'device', '{"manufacturer": "Xiaomi", "model": "22101320I", "osName": "android", "osVersion": "15",
                "appVersion": "0.2.0", "engineVersion": "0.2.0", "coreVersion": "0.1.0"}'::jsonb,
    'placement', pg_catalog.jsonb_build_object('dominant', coalesce(p_opts ->> 'placement', 'BODY'),
                   'sharesByPlacement', '{"MOUNTED": 0.0, "BODY": 0.97, "BAG": 0.0, "UNKNOWN": 0.03}'::jsonb, 'changes', 2),
    'durations', pg_catalog.jsonb_build_object('elapsedS', v_elapsed, 'movingTimeS', v_moving,
                   'stoppedTimeS', v_elapsed - v_moving, 'userPausedS', 0.0),
    'distanceM', tests.mv(v_distance, 'high', 910.0),
    'speed', pg_catalog.jsonb_build_object('maxMps', tests.mv(27.1, 'high', 0.25),
               'avgMps', tests.mv(15.79, 'high', 0.08), 'movingAvgMps', tests.mv(17.88, 'high', 0.09)),
    'elevation', pg_catalog.jsonb_build_object('gainM', tests.mv(1240.0, 'medium', 60.0), 'lossM', tests.mv(1190.0, 'medium', 60.0),
                   'minAltM', 880.0, 'maxAltM', 1478.0, 'altRef', 'MSL', 'source', 'GNSS'),
    'lean', pg_catalog.jsonb_build_object('method', 'KINEMATIC', 'maxLeftRad', tests.mv(0.61, 'high', 0.03),
              'maxRightRad', tests.mv(0.66, 'high', 0.03), 'p95LeftRad', 0.42, 'p95RightRad', 0.45),
    'accel', pg_catalog.jsonb_build_object('maxBrakingMps2', tests.mv(6.1, 'high', 0.2), 'maxAccelMps2', tests.mv(3.9, 'high', 0.2),
               'maxLatAccelMps2', tests.mv(7.4, 'high', 0.25), 'brakingEventCount', 214, 'hardBrakingEventCount', 3),
    'corners', pg_catalog.jsonb_build_object('count', v_corners, 'leftCount', (v_corners + 1) / 2, 'rightCount', v_corners / 2),
    'styleProfileRef', pg_catalog.jsonb_build_object('scope', 'RIDE', 'rideId', p_ride_id),
    'route', pg_catalog.jsonb_build_object('polyline', pg_catalog.repeat('a', 4 * v_points), 'pointCount', v_points),
    'dataQuality', pg_catalog.jsonb_build_object('overallConfidence', coalesce(p_opts ->> 'overallConfidence', 'high'),
                     'accelRateHz', 199.6, 'gyroRateHz', 199.6, 'baroAvailable', false, 'gnssGapS', 42.0,
                     'gnssGapCount', 3, 'imuGapS', 0.0, 'serviceRestarts', 0, 'mockLocation', false,
                     'notes', '["GNSS_GAP_TUNNEL"]'::jsonb),
    'events', '{"crashCandidates": 0, "sosSent": false}'::jsonb,
    'obd', null,
    'rawSegments', '{"count": 7, "formatVersion": "1.0"}'::jsonb);

  v_style := pg_catalog.jsonb_build_object(
    'schemaVersion', 1, 'scope', 'RIDE', 'rideId', p_ride_id,
    'computedAt', '2026-10-05T04:12:31.000Z', 'coreVersion', '0.1.0',
    'basis', pg_catalog.jsonb_build_object('rideCount', 1, 'movingTimeS', v_moving, 'distanceM', v_distance,
               'cornerCount', v_corners, 'brakingEventCount', 214, 'accelEventCount', 260),
    'traits', v_traits,
    'brakingTiming', '{"noBrakingShare": 0.41, "beforeTurnInShare": 0.38, "trailBrakingShare": 0.17, "midCornerShare": 0.04}'::jsonb,
    'leanUsage', '{"p50Rad": 0.21, "p95Rad": 0.44, "maxLeftRad": 0.61, "maxRightRad": 0.66, "leftRightBalance": 0.04}'::jsonb,
    'fatigue', '{"evaluated": true, "detected": false, "confidence": "medium", "onsetOffsetS": null,
                 "smoothnessDeltaPct": -2.0, "consistencyDeltaPct": -1.0}'::jsonb,
    'vsBaseline', pg_catalog.jsonb_build_object('baselineScope', 'ROLLING_30D', 'traitDeltas', v_deltas),
    'insights', '[]'::jsonb);

  return pg_catalog.jsonb_build_object(
    'summary', v_summary,
    'corners', (select coalesce(pg_catalog.jsonb_agg(tests.corner(i) order by i), '[]'::jsonb)
                  from pg_catalog.generate_series(0, v_corners - 1) as i),
    'style', v_style,
    'routeGeoJson', case when v_points > 0 then tests.route_geojson(v_points) else 'null'::jsonb end);
end $$;

-- Submits a ride as p_user (switches identity, then returns to postgres).
create function tests.submit_ride_as(p_user uuid, p_payload jsonb) returns uuid
language plpgsql as $$
declare
  v_id uuid;
begin
  perform tests.authenticate_as(p_user);
  v_id := public.submit_ride(p_payload);
  perform tests.as_postgres();
  return v_id;
end $$;

grant execute on all functions in schema tests to anon, authenticated, service_role;

select plan(4);
select has_extension('extensions', 'postgis', 'PostGIS is installed in the extensions schema');
select has_extension('extensions', 'pgtap', 'pgTAP is installed in the extensions schema');
select ok(tests.uuid7('2026-10-05T01:00:00Z')::text ~ '^01a10993-2280-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
          'tests.uuid7 encodes the timestamp, version 7 and the RFC variant');
select is(jsonb_array_length(tests.ride_payload(tests.uuid7(), '{"corners": 5}') -> 'corners'), 5,
          'tests.ride_payload builds a payload with the requested corner count');
select * from finish();
commit;
