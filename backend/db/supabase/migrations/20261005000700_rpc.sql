-- Ride Buddy - RPC functions.
--
-- Pattern (db.md §1.3 rule 6): an RPC that needs elevated rights is a thin SECURITY INVOKER
-- wrapper in `public` (exposed by PostgREST) calling a SECURITY DEFINER implementation in
-- `private` (not exposed). Supabase forbids definer functions in exposed schemas (splinter 0029).
-- RPCs that only read the caller's own rows are plain invoker functions running under RLS.
--
-- Errors: business errors use private.raise_api_error() (SQLSTATE PGRST) with the CONTRACTS §12
-- codes, so supabase-js sees error.code = 'VALIDATION_FAILED' etc. Ownership violations keep the
-- contract's SQLSTATE 42501.

-- =============================================================================================
-- Small JSON helpers
-- =============================================================================================

-- A JSON number as double precision, otherwise null. Numbers beyond ±1e300 are treated as not a
-- number: JSON allows 1e400, which would make the double precision cast fail (SQLSTATE 22003).
create function private.num(p jsonb) returns double precision
language sql
immutable
set search_path = ''
as $$
  select case when pg_catalog.jsonb_typeof(p) = 'number' and abs((p #>> '{}')::numeric) <= 1e300
              then (p #>> '{}')::double precision end
$$;
revoke execute on function private.num(jsonb) from public;
grant execute on function private.num(jsonb) to authenticated;

-- True when p is a JSON number in [p_min, p_max] (compared as numeric, so 1e400 is simply out of
-- range instead of an overflow error).
create function private.num_between(p jsonb, p_min numeric, p_max numeric) returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(pg_catalog.jsonb_typeof(p) = 'number' and (p #>> '{}')::numeric between p_min and p_max, false)
$$;
revoke execute on function private.num_between(jsonb, numeric, numeric) from public;

-- True when p is JSON null or absent.
create function private.is_null_json(p jsonb) returns boolean
language sql
immutable
set search_path = ''
as $$ select p is null or pg_catalog.jsonb_typeof(p) = 'null' $$;
revoke execute on function private.is_null_json(jsonb) from public;

-- True when p is a MeasuredValue (CONTRACTS §3.1): `value` null or a number in [p_min, p_max];
-- `confidence` one of high/medium/low, and present whenever `value` is (it may be null only
-- with a null value); `sd` null or a number in [0, p_max - p_min].
create function private.is_measured(p jsonb, p_min numeric, p_max numeric) returns boolean
language sql
immutable
set search_path = ''
as $$
  select pg_catalog.jsonb_typeof(p) = 'object'
     and (private.is_null_json(p -> 'value') or private.num_between(p -> 'value', p_min, p_max))
     and case when private.is_null_json(p -> 'value') then coalesce(p ->> 'confidence', 'high') in ('high', 'medium', 'low')
              else coalesce(p ->> 'confidence', '') in ('high', 'medium', 'low') end
     and (private.is_null_json(p -> 'sd') or private.num_between(p -> 'sd', 0, p_max - p_min))
$$;
revoke execute on function private.is_measured(jsonb, numeric, numeric) from public;

-- Deepest JSON nesting accepted inside a corner array: array (0) > corner (1) > entry (2) >
-- speedMps (3) > value (4), plus two levels of headroom for future fields. Anything deeper is
-- refused before private.round_json, whose recursion would otherwise exhaust the stack.
create function private.json_deeper_than(p jsonb, p_levels integer) returns boolean
language sql
immutable
set search_path = ''
as $$
  -- `.**{n}` visits items exactly n levels down and does not descend further.
  select pg_catalog.jsonb_path_exists(p, ('strict $.**{' || (p_levels + 1) || '}')::pg_catalog.jsonpath)
$$;
revoke execute on function private.json_deeper_than(jsonb, integer) from public;

-- Rounds every JSON number for storage, by the unit suffix of its key (CONTRACTS §1.1). A
-- MeasuredValue's `value`/`sd` take the unit of the enclosing key ("speedMps": {"value": ...}).
--   lat/lon (and bbox) degrees  1e-6  (≈ 0.11 m)
--   ...Rad, ...Radps            1e-4  (0.006°)
--   ...M, ...Mps, ...Mps2/3     1e-2
--   ...S (durations, offsets)   1e-3  (1 ms)
--   anything else (ratios ...)  1e-4
-- All far below sensor error. Unrounded doubles more than double the stored size of corner
-- arrays, because TOAST compresses repeated digit patterns poorly (db.md pitfall 3).
create function private.round_json(p jsonb, p_key text default null) returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_out jsonb;
  v_scale integer;
begin
  case pg_catalog.jsonb_typeof(p)
    when 'number' then
      v_scale := case
        when p_key in ('lat', 'lon', 'minLat', 'minLon', 'maxLat', 'maxLon') then 6
        when p_key ~ '(Rad|Radps)$' then 4
        when p_key ~ '(M|Mps|Mps2|Mps3)$' then 2
        when p_key ~ 'S$' then 3
        else 4
      end;
      return pg_catalog.to_jsonb(pg_catalog.trim_scale(round((p #>> '{}')::numeric, v_scale)));
    when 'object' then
      select coalesce(pg_catalog.jsonb_object_agg(e.key, private.round_json(e.value,
               case when e.key in ('value', 'sd') then p_key else e.key end)), '{}'::jsonb)
        into v_out from pg_catalog.jsonb_each(p) e;
      return v_out;
    when 'array' then
      select coalesce(pg_catalog.jsonb_agg(private.round_json(e.value, p_key) order by e.ord), '[]'::jsonb)
        into v_out from pg_catalog.jsonb_array_elements(p) with ordinality as e(value, ord);
      return v_out;
    else
      return p;
  end case;
end
$$;
revoke execute on function private.round_json(jsonb, text) from public;

-- Gate shared by every write of ride analytics: 18+ self-declaration and ride_recording consent
-- (DPDP §6, §9; ARCHITECTURE §6).
create function private.require_recording_consent(p_uid uuid) returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not coalesce((select p.adult_confirmed from public.profiles p where p.id = p_uid), false) then
    perform private.raise_api_error('FORBIDDEN', 403, 'confirm you are 18 or older first', '{"reason": "ADULT_CONFIRMATION_REQUIRED"}');
  end if;
  if not private.has_consent(p_uid, 'ride_recording') then
    perform private.raise_api_error('FORBIDDEN', 403, 'ride_recording consent required', '{"reason": "CONSENT_REQUIRED", "purpose": "ride_recording"}');
  end if;
end
$$;
revoke execute on function private.require_recording_consent(uuid) from public;

-- =============================================================================================
-- Route handling
-- =============================================================================================

-- GeoJSON LineString -> stored route: repeated points removed, ≤ 2000 points, quantised to 6
-- decimals. Returns null when fewer than 2 distinct points remain (e.g. a ride with no movement).
-- Simplification normally happens on the device (Douglas-Peucker 5 m, CONTRACTS §5.1); if a client
-- sends more points the server simplifies in the route's UTM zone with growing tolerance. Plain DP
-- (ST_Simplify), not ST_SimplifyPreserveTopology: rides legitimately self-intersect.
create function private.route_from_geojson(p_geojson jsonb) returns extensions.geography
language plpgsql
stable
set search_path = ''
as $$
declare
  v_geom extensions.geometry;
  v_simplified extensions.geometry;
  v_srid integer;
  v_tolerance double precision := 5.0;
begin
  if p_geojson is null or pg_catalog.jsonb_typeof(p_geojson) = 'null' then
    return null;
  end if;
  v_geom := extensions.st_force2d(extensions.st_setsrid(extensions.st_geomfromgeojson(p_geojson::text), 4326));
  v_geom := extensions.st_removerepeatedpoints(v_geom);
  -- ST_RemoveRepeatedPoints keeps both endpoints of a line, so a ride that never moved is a
  -- zero-length 2-point line: detect it by length instead.
  if extensions.st_npoints(v_geom) < 2 or extensions.st_length(v_geom) = 0 then
    return null;
  end if;
  if extensions.st_npoints(v_geom) > 2000 then
    v_srid := private.utm_srid(v_geom);
    loop
      v_simplified := extensions.st_transform(
        extensions.st_simplify(extensions.st_transform(v_geom, v_srid), v_tolerance), 4326);
      exit when extensions.st_npoints(v_simplified) <= 2000;
      v_tolerance := v_tolerance * 2;
    end loop;
    v_geom := v_simplified;
  end if;
  v_geom := extensions.st_removerepeatedpoints(extensions.st_quantizecoordinates(v_geom, 6));
  if extensions.st_npoints(v_geom) < 2 or extensions.st_length(v_geom) = 0 then
    return null;
  end if;
  return v_geom::extensions.geography;
end
$$;
revoke execute on function private.route_from_geojson(jsonb) from public;

-- =============================================================================================
-- submit_ride(p_payload) - the only write path into rides (CONTRACTS §10).
-- Payload: {summary: RideSummary, corners: Corner[], style: RidingStyleProfile(scope RIDE),
--           routeGeoJson: LineString | null}
-- =============================================================================================

-- Field paths where a RidingStyleProfile (CONTRACTS §5.3) breaks the invariants that co-members'
-- group analysis depends on (paths are prefixed with p_prefix and a dot, unless it is empty).
-- Scores drive the comparative highlights and bands are shown on shared cards, so a modified
-- client or a buggy core release must not be able to put, say, a score of 100000 or a band that
-- contradicts its score in front of other riders.
create function private.style_profile_errors(p jsonb, p_prefix text) returns text[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  f text[] := '{}';
  v_path text := case when coalesce(p_prefix, '') = '' then '' else p_prefix || '.' end;
  v_trait text;
  v_key text;
  t jsonb;
  v_score numeric;
  v_band text;
  v_shares jsonb;
  v_lean jsonb;
  v_numbers integer;
  v_nulls integer;
  v_sum numeric;
begin
  if pg_catalog.jsonb_typeof(p -> 'traits') is distinct from 'object' then
    return array[v_path || 'traits'];
  end if;

  foreach v_trait in array array['brakingSmoothness', 'accelerationSmoothness', 'corneringSmoothness',
                                 'cornerConsistency', 'overallSmoothness'] loop
    t := p -> 'traits' -> v_trait;
    if pg_catalog.jsonb_typeof(t) is distinct from 'object'
       -- basisCount: the number of events behind the score (§3.2), a non-negative integer.
       or pg_catalog.jsonb_typeof(t -> 'basisCount') is distinct from 'number'
       or (t ->> 'basisCount') !~ '^[0-9]{1,9}$'
       or not (private.is_null_json(t -> 'confidence') or (t ->> 'confidence') in ('high', 'medium', 'low')) then
      f := f || (v_path || 'traits.' || v_trait);
      continue;
    end if;
    if private.is_null_json(t -> 'score') then
      -- No score: no band either (§5.3: the band is derived from the score).
      if not private.is_null_json(t -> 'band') then
        f := f || (v_path || 'traits.' || v_trait);
      end if;
    elsif not private.num_between(t -> 'score', 0, 100) or private.is_null_json(t -> 'confidence') then
      f := f || (v_path || 'traits.' || v_trait);
    else
      v_score := (t ->> 'score')::numeric;
      -- §5.3 bands: ≥ 80 EXCELLENT, 60–79 GOOD, 40–59 FAIR, < 40 DEVELOPING.
      v_band := case when v_score >= 80 then 'EXCELLENT' when v_score >= 60 then 'GOOD'
                     when v_score >= 40 then 'FAIR' else 'DEVELOPING' end;
      if t ->> 'band' is distinct from v_band then
        f := f || (v_path || 'traits.' || v_trait);
      end if;
    end if;
  end loop;

  -- brakingTiming: four shares in [0, 1] that sum to 1 (each is rounded to 1e-3 by core, hence
  -- the 0.01 tolerance), or all 0 when there were no corners, or all null.
  v_shares := p -> 'brakingTiming';
  if pg_catalog.jsonb_typeof(v_shares) is distinct from 'object' then
    f := f || (v_path || 'brakingTiming');
  else
    select count(*) filter (where private.num_between(v_shares -> k, 0, 1)),
           sum((v_shares ->> k)::numeric) filter (where private.num_between(v_shares -> k, 0, 1)),
           count(*) filter (where private.is_null_json(v_shares -> k))
      into v_numbers, v_sum, v_nulls
      from pg_catalog.unnest(array['noBrakingShare', 'beforeTurnInShare', 'trailBrakingShare', 'midCornerShare']) k;
    if not (v_nulls = 4 or (v_numbers = 4 and (v_sum = 0 or abs(v_sum - 1) <= 0.01))) then
      f := f || (v_path || 'brakingTiming');
    end if;
  end if;

  -- leanUsage: lean magnitudes in [0, π/2] rad (p50 ≤ p95), balance in [-1, 1].
  v_lean := p -> 'leanUsage';
  if pg_catalog.jsonb_typeof(v_lean) is distinct from 'object' then
    f := f || (v_path || 'leanUsage');
  else
    foreach v_key in array array['p50Rad', 'p95Rad', 'maxLeftRad', 'maxRightRad'] loop
      if not (private.is_null_json(v_lean -> v_key) or private.num_between(v_lean -> v_key, 0, pi()::numeric / 2)) then
        f := f || (v_path || 'leanUsage');
        exit;
      end if;
    end loop;
    if not (private.is_null_json(v_lean -> 'leftRightBalance') or private.num_between(v_lean -> 'leftRightBalance', -1, 1))
       or (private.num_between(v_lean -> 'p50Rad', 0, 2) and private.num_between(v_lean -> 'p95Rad', 0, 2)
           and (v_lean ->> 'p50Rad')::numeric > (v_lean ->> 'p95Rad')::numeric) then
      f := f || (v_path || 'leanUsage');
    end if;
  end if;

  -- vsBaseline / progress trait deltas are score differences: within [-100, 100].
  foreach v_key in array array['vsBaseline', 'progress'] loop
    if not private.is_null_json(p -> v_key)
       and (pg_catalog.jsonb_typeof(p -> v_key -> 'traitDeltas') is distinct from 'object'
            or exists (select 1 from pg_catalog.jsonb_each(p -> v_key -> 'traitDeltas') d
                        where not (private.is_null_json(d.value) or private.num_between(d.value, -100, 100)))) then
      f := f || (v_path || v_key);
    end if;
  end loop;

  return f;
end
$$;
revoke execute on function private.style_profile_errors(jsonb, text) from public;

-- True when p is the name of a time zone in the IANA database as PostgreSQL ships it (CONTRACTS
-- §1.2), e.g. 'Asia/Kolkata'. POSIX strings such as '+05:30', 'UTC+5' or 'GMT+05:30' are refused:
-- PostgreSQL would accept them with the POSIX sign convention (east of Greenwich is NEGATIVE), so
-- '+05:30' would silently mean UTC−5:30 and put rides on the wrong local day. The shape check runs
-- first so the catalogue lookup (~15 ms) only sees plausible names.
create function private.is_iana_time_zone(p text) returns boolean
language sql
stable
set search_path = ''
as $$
  select p is not null
     and char_length(p) between 1 and 64
     and p ~ '^[A-Za-z][A-Za-z_]*(/[A-Za-z0-9_+-]+)*$'
     and exists (select 1 from pg_catalog.pg_timezone_names z where z.name = p)
$$;
revoke execute on function private.is_iana_time_zone(text) from public;

-- Field paths that fail validation (empty = valid). Checks what the schema depends on, the
-- contract invariants that identify and time a ride, numeric ranges of every summary field the
-- generated columns read, and per-part size caps (free-tier protection).
create function private.ride_payload_errors(p jsonb) returns text[]
language plpgsql
stable
set search_path = ''
as $$
declare
  -- Per-part caps, well above real data: a long ride's summary is ~10 KB (7.3 KB of polyline),
  -- a corner ~0.9 KB and a style profile ~2 KB.
  c_summary_max_bytes constant integer := 49152;
  c_corner_max_bytes constant integer := 4096;
  c_style_max_bytes constant integer := 16384;
  c_max_ride_s constant numeric := 7 * 86400;
  f text[] := '{}';
  s jsonb := p -> 'summary';
  v_corners jsonb := p -> 'corners';
  v_style jsonb := p -> 'style';
  v_route jsonb := p -> 'routeGeoJson';
  v_id text;
  v_prev integer := -1;
  v_elem jsonb;
  v_coord jsonb;
  v_ms bigint;
  v_span_s numeric;
begin
  if pg_catalog.jsonb_typeof(p) is distinct from 'object' then
    return array['payload'];
  end if;
  if pg_catalog.jsonb_typeof(s) is distinct from 'object' then
    return array['summary'];
  end if;
  if octet_length(s::text) > c_summary_max_bytes then
    f := array_append(f, 'summary');
  end if;

  if s -> 'schemaVersion' is distinct from '1'::jsonb then f := array_append(f, 'summary.schemaVersion'); end if;

  -- rideId: canonical lowercase UUIDv7 whose embedded time is not more than a day in the future.
  if not private.is_uuid_text(s -> 'rideId') then
    f := array_append(f, 'summary.rideId');
  else
    v_id := s ->> 'rideId';
    v_ms := ('x' || lpad(replace(left(v_id, 13), '-', ''), 16, '0'))::bit(64)::bigint;
    if substr(v_id, 15, 1) <> '7' or substr(v_id, 20, 1) not in ('8', '9', 'a', 'b')
       or v_ms > (extract(epoch from now() + interval '1 day') * 1000)::bigint then
      f := array_append(f, 'summary.rideId');
    end if;
  end if;

  if not private.is_iso_timestamp(s -> 'startedAt') then f := array_append(f, 'summary.startedAt'); end if;
  if not private.is_iso_timestamp(s -> 'endedAt') then f := array_append(f, 'summary.endedAt'); end if;
  if private.is_iso_timestamp(s -> 'startedAt') and private.is_iso_timestamp(s -> 'endedAt') then
    if (s ->> 'endedAt')::timestamptz < (s ->> 'startedAt')::timestamptz
       or (s ->> 'endedAt')::timestamptz - (s ->> 'startedAt')::timestamptz > interval '7 days' then
      f := array_append(f, 'summary.endedAt');
    end if;
    if (s ->> 'startedAt')::timestamptz > now() + interval '1 day' then f := array_append(f, 'summary.startedAt'); end if;
    v_span_s := extract(epoch from (s ->> 'endedAt')::timestamptz - (s ->> 'startedAt')::timestamptz);
  end if;

  if pg_catalog.jsonb_typeof(s -> 'timezone') is distinct from 'string' or not private.is_iana_time_zone(s ->> 'timezone') then
    f := array_append(f, 'summary.timezone');
  end if;

  if pg_catalog.jsonb_typeof(s -> 'groupRideId') is distinct from 'null' and not private.is_uuid_text(s -> 'groupRideId') then
    f := array_append(f, 'summary.groupRideId');
  end if;
  if pg_catalog.jsonb_typeof(s -> 'bikeId') is distinct from 'null' and not private.is_uuid_text(s -> 'bikeId') then
    f := array_append(f, 'summary.bikeId');
  end if;

  if pg_catalog.jsonb_typeof(s -> 'device') is distinct from 'object'
     or pg_catalog.jsonb_typeof(s #> '{device,appVersion}') is distinct from 'string'
     or pg_catalog.jsonb_typeof(s #> '{device,engineVersion}') is distinct from 'string'
     or pg_catalog.jsonb_typeof(s #> '{device,coreVersion}') is distinct from 'string'
     or char_length(s #>> '{device,appVersion}') not between 1 and 40
     or char_length(s #>> '{device,engineVersion}') not between 1 and 40
     or char_length(s #>> '{device,coreVersion}') not between 1 and 40 then
    f := array_append(f, 'summary.device');
  end if;

  if coalesce(s #>> '{placement,dominant}', '') not in ('MOUNTED', 'BODY', 'BAG', 'UNKNOWN') then
    f := array_append(f, 'summary.placement.dominant');
  end if;

  -- Clock durations (plain numbers, §3.1): 0 ≤ movingTimeS ≤ elapsedS ≤ endedAt − startedAt.
  -- elapsedS excludes user pauses, so it can be shorter than the span but never longer; 2 s plus
  -- 0.1 % covers millisecond rounding and the boot-to-UTC refinement during the ride.
  if not private.num_between(s #> '{durations,elapsedS}', 0, c_max_ride_s)
     or (v_span_s is not null and (s #>> '{durations,elapsedS}')::numeric > v_span_s * 1.001 + 2) then
    f := array_append(f, 'summary.durations.elapsedS');
  end if;
  if not private.num_between(s #> '{durations,movingTimeS}', 0, c_max_ride_s)
     or (private.num_between(s #> '{durations,elapsedS}', 0, c_max_ride_s)
         and (s #>> '{durations,movingTimeS}')::numeric > (s #>> '{durations,elapsedS}')::numeric) then
    f := array_append(f, 'summary.durations.movingTimeS');
  end if;
  -- Bounds far beyond any real ride (7 days), tight enough that no total can overflow.
  if not private.is_measured(s -> 'distanceM', 0, 1e7) then f := array_append(f, 'summary.distanceM'); end if;
  if not private.is_measured(s #> '{elevation,gainM}', 0, 1e6) then f := array_append(f, 'summary.elevation.gainM'); end if;
  if coalesce(s #>> '{lean,method}', '') not in ('KINEMATIC', 'ATTITUDE', 'FUSED') then f := array_append(f, 'summary.lean.method'); end if;
  if not private.is_measured(s #> '{lean,maxLeftRad}', 0, pi()::numeric / 2) then f := array_append(f, 'summary.lean.maxLeftRad'); end if;
  if not private.is_measured(s #> '{lean,maxRightRad}', 0, pi()::numeric / 2) then f := array_append(f, 'summary.lean.maxRightRad'); end if;
  if coalesce(s #>> '{dataQuality,overallConfidence}', '') not in ('high', 'medium', 'low') then
    f := array_append(f, 'summary.dataQuality.overallConfidence');
  end if;
  if pg_catalog.jsonb_typeof(s #> '{corners,count}') is distinct from 'number'
     or (s #>> '{corners,count}') !~ '^[0-9]{1,4}$' then
    f := array_append(f, 'summary.corners.count');
  end if;

  -- corners: Corner[] in index order, as many as summary.corners.count, each a bounded object.
  if pg_catalog.jsonb_typeof(v_corners) is distinct from 'array' or pg_catalog.jsonb_array_length(v_corners) > 2000
     or private.json_deeper_than(v_corners, 6) then
    f := array_append(f, 'corners');
  else
    if (s #>> '{corners,count}') ~ '^[0-9]{1,4}$'
       and pg_catalog.jsonb_array_length(v_corners) <> (s #>> '{corners,count}')::integer then
      f := array_append(f, 'corners');
    end if;
    for v_elem in select e from pg_catalog.jsonb_array_elements(v_corners) e loop
      if pg_catalog.jsonb_typeof(v_elem) <> 'object'
         or pg_catalog.jsonb_typeof(v_elem -> 'index') is distinct from 'number'
         or (v_elem ->> 'index') !~ '^[0-9]{1,4}$'
         or (v_elem ->> 'index')::integer <= v_prev
         or coalesce(v_elem ->> 'direction', '') not in ('LEFT', 'RIGHT')
         or octet_length(v_elem::text) > c_corner_max_bytes then
        f := array_append(f, 'corners');
        exit;
      end if;
      v_prev := (v_elem ->> 'index')::integer;
    end loop;
  end if;

  -- style: the per-ride RidingStyleProfile.
  if pg_catalog.jsonb_typeof(v_style) is distinct from 'object'
     or v_style -> 'schemaVersion' is distinct from '1'::jsonb
     or v_style ->> 'scope' is distinct from 'RIDE'
     or v_style ->> 'rideId' is distinct from s ->> 'rideId'
     or not private.is_iso_timestamp(v_style -> 'computedAt')
     or (v_style ? 'coreVersion' and pg_catalog.jsonb_typeof(v_style -> 'coreVersion') <> 'null'
         and (pg_catalog.jsonb_typeof(v_style -> 'coreVersion') <> 'string' or char_length(v_style ->> 'coreVersion') not between 1 and 40))
     or octet_length(v_style::text) > c_style_max_bytes then
    f := array_append(f, 'style');
  elsif pg_catalog.jsonb_typeof(v_style) = 'object' then
    f := f || private.style_profile_errors(v_style, 'style');
  end if;

  -- routeGeoJson: null, or a LineString of [lon, lat(, alt)] with lon/lat in range.
  if v_route is not null and pg_catalog.jsonb_typeof(v_route) <> 'null' then
    if pg_catalog.jsonb_typeof(v_route) <> 'object' or v_route ->> 'type' is distinct from 'LineString'
       or pg_catalog.jsonb_typeof(v_route -> 'coordinates') is distinct from 'array'
       or pg_catalog.jsonb_array_length(v_route -> 'coordinates') not between 2 and 20000 then
      f := array_append(f, 'routeGeoJson');
    else
      for v_coord in select c from pg_catalog.jsonb_array_elements(v_route -> 'coordinates') c loop
        if pg_catalog.jsonb_typeof(v_coord) <> 'array' or pg_catalog.jsonb_array_length(v_coord) not between 2 and 3
           or not private.num_between(v_coord -> 0, -180, 180)
           or not private.num_between(v_coord -> 1, -90, 90)
           or (pg_catalog.jsonb_array_length(v_coord) = 3 and not private.num_between(v_coord -> 2, -1000, 10000)) then
          f := array_append(f, 'routeGeoJson');
          exit;
        end if;
      end loop;
    end if;
  end if;

  return f;
end
$$;
revoke execute on function private.ride_payload_errors(jsonb) from public;

-- Stored bytes of the rider's ride data (rides, corners, style profiles), as Postgres stores
-- them (pg_column_size: after TOAST compression; a toasted value is measured without reading
-- it). Used for the per-rider storage quota.
create function private.ride_storage_bytes(p_user_id uuid) returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select sum(pg_catalog.pg_column_size(r.summary) + coalesce(pg_catalog.pg_column_size(r.route), 0)
                              + coalesce(pg_catalog.pg_column_size(r.route_shared), 0))
                     from public.rides r where r.user_id = p_user_id), 0)
       + coalesce((select sum(pg_catalog.pg_column_size(c.corners)) from public.ride_corners c where c.user_id = p_user_id), 0)
       + coalesce((select sum(pg_catalog.pg_column_size(sp.profile)) from public.riding_style_profiles sp
                    where sp.user_id = p_user_id), 0)
$$;
revoke execute on function private.ride_storage_bytes(uuid) from public;

-- Refuses the write when the rider's stored ride data exceeds their quota. Called after the
-- write (in the same transaction), so it measures the real compressed size.
create function private.check_ride_storage_quota(p_user_id uuid) returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_bytes bigint := private.ride_storage_bytes(p_user_id);
  v_max bigint := private.quota_limit('rideStorageBytesPerUser');
begin
  if v_bytes > v_max then
    perform private.raise_api_error('FORBIDDEN', 403, 'ride storage quota exceeded; delete old rides to make room',
      pg_catalog.jsonb_build_object('reason', 'STORAGE_QUOTA_EXCEEDED', 'usedBytes', v_bytes, 'maxBytes', v_max));
  end if;
end
$$;
revoke execute on function private.check_ride_storage_quota(uuid) from public;

create function private.submit_ride(p_payload jsonb) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_errors text[];
  v_summary jsonb;
  v_ride_id uuid;
  v_bike_id uuid;
  v_group_id uuid;
  v_route extensions.geography;
  v_out uuid;
begin
  perform private.require_recording_consent(v_uid);

  if octet_length(p_payload::text) > 2097152 then
    perform private.raise_api_error('PAYLOAD_TOO_LARGE', 413, 'ride payload exceeds 2 MiB');
  end if;
  v_errors := private.ride_payload_errors(p_payload);
  if cardinality(v_errors) > 0 then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'invalid ride payload',
      pg_catalog.jsonb_build_object('fields', pg_catalog.to_jsonb(v_errors)));
  end if;

  v_summary := p_payload -> 'summary';
  v_ride_id := (v_summary ->> 'rideId')::uuid;
  v_bike_id := (v_summary ->> 'bikeId')::uuid;
  v_group_id := (v_summary ->> 'groupRideId')::uuid;

  -- Free-tier quotas (db.md §1.7): calls and bytes per UTC day (re-submits rewrite every row and
  -- leave dead tuples until vacuum), new rides per UTC day, and total stored bytes (below).
  perform private.consume_quota(v_uid, 'rideSubmitsPerDay', 1);
  perform private.consume_quota(v_uid, 'rideSubmitBytesPerDay', octet_length(p_payload::text));
  if not exists (select 1 from public.rides r where r.id = v_ride_id) then
    perform private.consume_quota(v_uid, 'ridesPerDay', 1);
  end if;

  if v_bike_id is not null
     and not exists (select 1 from public.bikes b where b.id = v_bike_id and b.user_id = v_uid) then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'bikeId is not one of your bikes',
      '{"fields": ["summary.bikeId"]}');
  end if;
  if v_group_id is not null
     and not exists (select 1 from public.group_ride_members m where m.group_ride_id = v_group_id and m.user_id = v_uid) then
    perform private.raise_api_error('NOT_A_MEMBER', 403, 'not a member of this group ride');
  end if;

  begin
    v_route := private.route_from_geojson(p_payload -> 'routeGeoJson');
  exception when others then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'routeGeoJson is not a valid LineString',
      '{"fields": ["routeGeoJson"]}');
  end;

  -- Idempotent on rideId; a rideId owned by someone else is never overwritten (db.md pitfall 14).
  insert into public.rides as r
    (id, user_id, bike_id, group_ride_id, started_at, ended_at, timezone, summary, route, route_shared)
  values
    (v_ride_id, v_uid, v_bike_id, v_group_id,
     (v_summary ->> 'startedAt')::timestamptz, (v_summary ->> 'endedAt')::timestamptz, v_summary ->> 'timezone',
     v_summary, v_route, private.compute_route_shared(v_route, v_uid, v_ride_id))
  on conflict (id) do update
     set bike_id = excluded.bike_id,
         group_ride_id = excluded.group_ride_id,
         started_at = excluded.started_at,
         ended_at = excluded.ended_at,
         timezone = excluded.timezone,
         summary = excluded.summary,
         route = excluded.route,
         route_shared = excluded.route_shared
   where r.user_id = excluded.user_id
  returning r.id into v_out;

  if v_out is null then
    raise exception 'ride % belongs to another user', v_ride_id using errcode = '42501';
  end if;

  insert into public.ride_corners as c (ride_id, user_id, corners)
  values (v_ride_id, v_uid, private.round_json(p_payload -> 'corners'))
  on conflict (ride_id) do update set corners = excluded.corners;

  insert into public.riding_style_profiles as sp (user_id, scope, ride_id, computed_at, core_version, profile)
  values (v_uid, 'RIDE', v_ride_id, (p_payload #>> '{style,computedAt}')::timestamptz,
          p_payload #>> '{style,coreVersion}', p_payload -> 'style')
  on conflict (ride_id) where scope = 'RIDE' do update
     set computed_at = excluded.computed_at, core_version = excluded.core_version, profile = excluded.profile;

  perform private.check_ride_storage_quota(v_uid);

  update public.profiles p set last_active_at = now() where p.id = v_uid;
  return v_ride_id;
end
$$;
revoke execute on function private.submit_ride(jsonb) from public;
grant execute on function private.submit_ride(jsonb) to authenticated;

create function public.submit_ride(p_payload jsonb) returns uuid
language sql
volatile
security invoker
set search_path = ''
as $$ select private.submit_ride(p_payload) $$;
revoke execute on function public.submit_ride(jsonb) from public;
grant execute on function public.submit_ride(jsonb) to authenticated;
comment on function public.submit_ride(jsonb) is
  'Create or replace (idempotent on summary.rideId) the caller''s ride with its corners and per-ride style profile.';

-- =============================================================================================
-- upsert_style_profile(p_profile) - rolling profiles computed on the device (ARCHITECTURE §2.1 step 7).
-- =============================================================================================
create function private.upsert_style_profile(p_profile jsonb) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_fields text[] := '{}';
  v_id uuid;
begin
  perform private.require_recording_consent(v_uid);
  if pg_catalog.jsonb_typeof(p_profile) is distinct from 'object' then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'profile must be an object', '{"fields": ["profile"]}');
  end if;
  if p_profile -> 'schemaVersion' is distinct from '1'::jsonb then v_fields := array_append(v_fields, 'schemaVersion'); end if;
  if coalesce(p_profile ->> 'scope', '') not in ('ROLLING_30D', 'ALL_TIME') then v_fields := array_append(v_fields, 'scope'); end if;
  if p_profile ? 'rideId' and pg_catalog.jsonb_typeof(p_profile -> 'rideId') <> 'null' then v_fields := array_append(v_fields, 'rideId'); end if;
  if not private.is_iso_timestamp(p_profile -> 'computedAt') then v_fields := array_append(v_fields, 'computedAt'); end if;
  if p_profile ? 'coreVersion' and pg_catalog.jsonb_typeof(p_profile -> 'coreVersion') <> 'null'
     and (pg_catalog.jsonb_typeof(p_profile -> 'coreVersion') <> 'string' or char_length(p_profile ->> 'coreVersion') not between 1 and 40) then
    v_fields := array_append(v_fields, 'coreVersion');
  end if;
  if octet_length(p_profile::text) > 16384 then v_fields := array_append(v_fields, 'profile'); end if;
  v_fields := v_fields || private.style_profile_errors(p_profile, '');
  if cardinality(v_fields) > 0 then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'invalid style profile',
      pg_catalog.jsonb_build_object('fields', pg_catalog.to_jsonb(v_fields)));
  end if;
  perform private.consume_quota(v_uid, 'styleProfileUpsertsPerDay', 1);

  insert into public.riding_style_profiles as sp (user_id, scope, ride_id, computed_at, core_version, profile)
  values (v_uid, p_profile ->> 'scope', null, (p_profile ->> 'computedAt')::timestamptz,
          p_profile ->> 'coreVersion', p_profile)
  on conflict (user_id, scope) where scope <> 'RIDE' do update
     set computed_at = excluded.computed_at, core_version = excluded.core_version, profile = excluded.profile
  returning sp.id into v_id;
  return v_id;
end
$$;
revoke execute on function private.upsert_style_profile(jsonb) from public;
grant execute on function private.upsert_style_profile(jsonb) to authenticated;

create function public.upsert_style_profile(p_profile jsonb) returns uuid
language sql
volatile
security invoker
set search_path = ''
as $$ select private.upsert_style_profile(p_profile) $$;
revoke execute on function public.upsert_style_profile(jsonb) from public;
grant execute on function public.upsert_style_profile(jsonb) to authenticated;

-- =============================================================================================
-- Group ride shared analysis (CONTRACTS §5.4). NO rankings: rows in join order, trait BANDS only
-- (never scores), no speed fields. Highlights are shared by everyone within 3 points of the best.
-- =============================================================================================
create function private.require_group_participant(p_group_ride_id uuid) returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
begin
  if not exists (select 1 from public.group_ride_members m
                  where m.group_ride_id = p_group_ride_id and m.user_id = v_uid) then
    perform private.raise_api_error('NOT_A_MEMBER', 403, 'not a member of this group ride');
  end if;
  return v_uid;
end
$$;
revoke execute on function private.require_group_participant(uuid) from public;

create function private.get_group_style_cards(p_group_ride_id uuid)
returns table (
  user_id uuid, display_name text, avatar_url text, join_order integer, role text, ride_id uuid,
  bands jsonb, braking_timing jsonb, lean_p95_rad double precision, highlights text[])
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform private.require_group_participant(p_group_ride_id);
  return query
  with members as (
    select m.user_id, m.join_order, m.role
      from public.group_ride_members m
     where m.group_ride_id = p_group_ride_id
  ),
  -- One ride per member; after an app restart mid-ride there can be several: keep the longest.
  -- A rider whose ride_recording consent is currently withdrawn is not shown (DPDP §6(4)): their
  -- card is empty and they take no part in the comparative highlights.
  picked as (
    select distinct on (r.user_id) r.user_id, r.id as ride_id, sp.profile
      from public.rides r
      join public.riding_style_profiles sp on sp.ride_id = r.id and sp.scope = 'RIDE'
     where r.group_ride_id = p_group_ride_id
       and private.has_consent(r.user_id, 'ride_recording')
     order by r.user_id, r.moving_time_s desc nulls last, r.started_at, r.id
  ),
  trait_keys (trait, ord, highlight, personal) as (
    values ('brakingSmoothness',      1, 'SMOOTHEST_BRAKING',       'PERSONAL_BEST_BRAKING_SMOOTHNESS'),
           ('accelerationSmoothness', 2, 'SMOOTHEST_ACCELERATION',  'PERSONAL_BEST_ACCELERATION_SMOOTHNESS'),
           ('corneringSmoothness',    3, 'SMOOTHEST_CORNERING',     'PERSONAL_BEST_CORNERING_SMOOTHNESS'),
           ('cornerConsistency',      4, 'MOST_CONSISTENT_CORNERS', 'PERSONAL_BEST_CORNER_CONSISTENCY'),
           ('overallSmoothness',      5, null,                      'PERSONAL_BEST_OVERALL_SMOOTHNESS')
  ),
  traits as (
    select p.user_id, k.trait, k.ord, k.highlight, k.personal,
           private.num(p.profile -> 'traits' -> k.trait -> 'score') as score,
           p.profile -> 'traits' -> k.trait ->> 'confidence' as confidence,
           p.profile -> 'traits' -> k.trait ->> 'band' as band,
           private.num(p.profile -> 'vsBaseline' -> 'traitDeltas' -> k.trait) as delta
      from picked p cross join trait_keys k
  ),
  eligible as (
    select t.* from traits t where t.confidence in ('medium', 'high') and t.score is not null
  ),
  best as (
    select e.trait, max(e.score) as best_score, count(*) as n from eligible e group by e.trait
  ),
  awarded as (
    select e.user_id, e.ord as ord, e.highlight as highlight
      from eligible e join best b on b.trait = e.trait
     where e.highlight is not null and b.n >= 2 and e.score >= b.best_score - 3
    union all
    select t.user_id, 10 + t.ord, t.personal
      from traits t
     where t.delta >= 5 and t.confidence in ('medium', 'high')
  )
  select m.user_id,
         coalesce(pr.display_name, 'Rider'),
         pr.avatar_url,
         m.join_order,
         m.role,
         p.ride_id,
         case when p.ride_id is not null then (
           select pg_catalog.jsonb_object_agg(t.trait,
                    case when t.band in ('EXCELLENT', 'GOOD', 'FAIR', 'DEVELOPING') then t.band end)
             from traits t where t.user_id = m.user_id) end,
         case when p.ride_id is not null then pg_catalog.jsonb_build_object(
           'noBrakingShare',    private.num(p.profile #> '{brakingTiming,noBrakingShare}'),
           'beforeTurnInShare', private.num(p.profile #> '{brakingTiming,beforeTurnInShare}'),
           'trailBrakingShare', private.num(p.profile #> '{brakingTiming,trailBrakingShare}'),
           'midCornerShare',    private.num(p.profile #> '{brakingTiming,midCornerShare}')) end,
         private.num(p.profile #> '{leanUsage,p95Rad}'),
         case when p.ride_id is not null then coalesce(
           (select array_agg(a.highlight order by a.ord) from awarded a where a.user_id = m.user_id),
           '{}'::text[]) end
    from members m
    left join public.profiles pr on pr.id = m.user_id
    left join picked p on p.user_id = m.user_id
   order by m.join_order;
end
$$;
revoke execute on function private.get_group_style_cards(uuid) from public;
grant execute on function private.get_group_style_cards(uuid) to authenticated;

create function public.get_group_style_cards(p_group_ride_id uuid)
returns table (
  user_id uuid, display_name text, avatar_url text, join_order integer, role text, ride_id uuid,
  bands jsonb, braking_timing jsonb, lean_p95_rad double precision, highlights text[])
language sql
stable
security invoker
set search_path = ''
as $$ select * from private.get_group_style_cards(p_group_ride_id) $$;
revoke execute on function public.get_group_style_cards(uuid) from public;
grant execute on function public.get_group_style_cards(uuid) to authenticated;

-- Each participant's privacy-trimmed route (route_shared, never route), in join order, as GeoJSON
-- MultiLineString with 6-decimal coordinates. Null for members whose ride is not synced yet, or
-- whose ride_recording consent is withdrawn.
create function private.get_group_ride_routes(p_group_ride_id uuid)
returns table (user_id uuid, display_name text, join_order integer, ride_id uuid, route_shared jsonb)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform private.require_group_participant(p_group_ride_id);
  return query
  select m.user_id, coalesce(pr.display_name, 'Rider'), m.join_order, p.id,
         case when p.route_shared is not null then extensions.st_asgeojson(p.route_shared, 6)::jsonb end
    from public.group_ride_members m
    left join public.profiles pr on pr.id = m.user_id
    left join lateral (
      select r.id, r.route_shared from public.rides r
       where r.group_ride_id = p_group_ride_id and r.user_id = m.user_id
         and private.has_consent(r.user_id, 'ride_recording')
       order by r.moving_time_s desc nulls last, r.started_at, r.id
       limit 1) p on true
   where m.group_ride_id = p_group_ride_id
   order by m.join_order;
end
$$;
revoke execute on function private.get_group_ride_routes(uuid) from public;
grant execute on function private.get_group_ride_routes(uuid) to authenticated;

create function public.get_group_ride_routes(p_group_ride_id uuid)
returns table (user_id uuid, display_name text, join_order integer, ride_id uuid, route_shared jsonb)
language sql
stable
security invoker
set search_path = ''
as $$ select * from private.get_group_ride_routes(p_group_ride_id) $$;
revoke execute on function public.get_group_ride_routes(uuid) from public;
grant execute on function public.get_group_ride_routes(uuid) to authenticated;

-- =============================================================================================
-- Personal statistics (the rider vs their own history; invoker, so RLS scopes them to the caller).
-- No speed aggregates: the product does not glorify speed (ARCHITECTURE §1).
-- =============================================================================================

-- high > medium > low, for "the minimum confidence" (CONTRACTS §3.2).
create function private.confidence_order(p text) returns integer
language sql
immutable
set search_path = ''
as $$ select case p when 'high' then 3 when 'medium' then 2 when 'low' then 1 end $$;
revoke execute on function private.confidence_order(text) from public;
grant execute on function private.confidence_order(text) to authenticated;

-- A total over rides as a MeasuredValue (CONTRACTS §3.1), from per-ride MeasuredValues:
--   value       the sum over the rides whose value is known (callers also report how many are
--               unknown, so the app can say "at least");
--   confidence  the minimum of the contributing confidences (§3.2);
--   sd          Σ sd_i. Errors of one rider's rides are NOT independent (same phone, same mount,
--               same Doppler/barometer biases), so the root-sum-square would be optimistic. For
--               any correlation, sd(Σ X_i) ≤ Σ sd(X_i) (Minkowski inequality), with equality for
--               fully correlated errors, so Σ sd_i is an honest upper bound. Null when any
--               contributing ride has no sd.
-- No rides at all is an exact zero.
create function private.measured_total(p_rides bigint, p_known bigint, p_sum double precision,
                                       p_sd_missing bigint, p_sd_sum double precision, p_min_order integer)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case
    when p_rides = 0 then '{"value": 0, "confidence": "high", "sd": 0}'::jsonb
    when p_known = 0 then '{"value": null, "confidence": null, "sd": null}'::jsonb
    else pg_catalog.jsonb_build_object(
           'value', p_sum,
           'confidence', case p_min_order when 3 then 'high' when 2 then 'medium' else 'low' end,
           'sd', case when p_sd_missing = 0 then coalesce(p_sd_sum, 0) end)
  end
$$;
revoke execute on function private.measured_total(bigint, bigint, double precision, bigint, double precision, integer) from public;
grant execute on function private.measured_total(bigint, bigint, double precision, bigint, double precision, integer) to authenticated;

-- A stored MeasuredValue normalised to {value, confidence, sd}, or all null.
create function private.measured_or_null(p jsonb) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case when private.num(p -> 'value') is null then '{"value": null, "confidence": null, "sd": null}'::jsonb
              else pg_catalog.jsonb_build_object('value', private.num(p -> 'value'), 'confidence', p ->> 'confidence',
                                                 'sd', private.num(p -> 'sd')) end
$$;
revoke execute on function private.measured_or_null(jsonb) from public;
grant execute on function private.measured_or_null(jsonb) to authenticated;

-- Totals for the caller's rides, optionally filtered by start time and bike. Measured totals are
-- MeasuredValues (see measured_total); clock durations and counts are plain numbers (§3.1). The
-- lean records are the largest maxima measured with at least medium confidence, each with its
-- own ride's confidence and sd.
create function public.get_personal_stats(
  p_from timestamptz default null, p_to timestamptz default null, p_bike_id uuid default null)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with r as (
    select x.*,
           private.num(x.summary #> '{distanceM,sd}') as distance_sd,
           private.confidence_order(x.summary #>> '{distanceM,confidence}') as distance_order,
           private.num(x.summary #> '{elevation,gainM,sd}') as gain_sd,
           private.confidence_order(x.summary #>> '{elevation,gainM,confidence}') as gain_order,
           x.summary #>> '{lean,maxLeftRad,confidence}' as lean_left_conf,
           x.summary #>> '{lean,maxRightRad,confidence}' as lean_right_conf
      from public.rides x
     where x.user_id = (select auth.uid())
       and (p_from is null or x.started_at >= p_from)
       and (p_to is null or x.started_at < p_to)
       and (p_bike_id is null or x.bike_id = p_bike_id)
  )
  select pg_catalog.jsonb_build_object(
    'rideCount', count(*),
    'distanceM', private.measured_total(count(*), count(r.distance_m), sum(r.distance_m),
                   count(*) filter (where r.distance_m is not null and r.distance_sd is null),
                   sum(r.distance_sd) filter (where r.distance_m is not null),
                   min(r.distance_order) filter (where r.distance_m is not null)),
    'ridesWithUnknownDistance', count(*) filter (where r.distance_m is null),
    'elevationGainM', private.measured_total(count(*), count(r.elevation_gain_m), sum(r.elevation_gain_m),
                        count(*) filter (where r.elevation_gain_m is not null and r.gain_sd is null),
                        sum(r.gain_sd) filter (where r.elevation_gain_m is not null),
                        min(r.gain_order) filter (where r.elevation_gain_m is not null)),
    'ridesWithUnknownElevationGain', count(*) filter (where r.elevation_gain_m is null),
    'movingTimeS', coalesce(sum(r.moving_time_s), 0),
    'elapsedS', coalesce(sum(r.elapsed_s), 0),
    'cornerCount', coalesce(sum(r.corner_count), 0),
    -- Only lean maxima measured with at least medium confidence count as a personal record.
    'maxLeanLeftRad', private.measured_or_null(
       (pg_catalog.array_agg(r.summary #> '{lean,maxLeftRad}' order by r.max_lean_left_rad desc)
          filter (where r.lean_left_conf in ('high', 'medium') and r.max_lean_left_rad is not null))[1]),
    'maxLeanRightRad', private.measured_or_null(
       (pg_catalog.array_agg(r.summary #> '{lean,maxRightRad}' order by r.max_lean_right_rad desc)
          filter (where r.lean_right_conf in ('high', 'medium') and r.max_lean_right_rad is not null))[1]),
    'leanRecordBasisRideCount', count(*) filter (where (r.lean_left_conf in ('high', 'medium') and r.max_lean_left_rad is not null)
                                                     or (r.lean_right_conf in ('high', 'medium') and r.max_lean_right_rad is not null)),
    'groupRideCount', count(*) filter (where r.group_ride_id is not null),
    'lowConfidenceRideCount', count(*) filter (where r.overall_confidence = 'low'),
    'firstRideAt', min(r.started_at),
    'lastRideAt', max(r.started_at),
    'ridesByPlacement', coalesce((
       select pg_catalog.jsonb_object_agg(q.placement, q.n)
         from (select r2.placement, count(*) as n from r r2 group by r2.placement) q), '{}'::jsonb))
  from r
$$;
revoke execute on function public.get_personal_stats(timestamptz, timestamptz, uuid) from public;
grant execute on function public.get_personal_stats(timestamptz, timestamptz, uuid) to authenticated;

grant execute on function private.raise_api_error(text, integer, text, jsonb) to authenticated;

-- Daily/weekly/monthly buckets in each ride's own local time zone. Trait averages use only rides
-- whose trait confidence is at least medium (CONTRACTS §3.2 / §5.3), and trait_ride_counts says
-- how many rides each average rests on. Distance and elevation carry the same honest uncertainty
-- as get_personal_stats (Σ sd, minimum confidence, unknown rides counted, never treated as 0).
create function public.get_personal_trends(
  p_from timestamptz, p_to timestamptz, p_bucket text default 'week')
returns table (
  bucket_start date, ride_count integer,
  distance_m double precision, distance_sd_m double precision, distance_confidence text, rides_with_unknown_distance integer,
  moving_time_s double precision,
  elevation_gain_m double precision, elevation_gain_sd_m double precision, elevation_gain_confidence text,
  corner_count integer,
  braking_smoothness numeric, acceleration_smoothness numeric, cornering_smoothness numeric,
  corner_consistency numeric, overall_smoothness numeric, trait_ride_counts jsonb)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_bucket is null or p_bucket not in ('day', 'week', 'month') then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'p_bucket must be day, week or month', '{"fields": ["p_bucket"]}');
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'p_from must be before p_to', '{"fields": ["p_from", "p_to"]}');
  end if;
  return query
  with r as (
    select x.distance_m, x.moving_time_s, x.elevation_gain_m, x.corner_count,
           private.num(x.summary #> '{distanceM,sd}') as distance_sd,
           private.confidence_order(x.summary #>> '{distanceM,confidence}') as distance_order,
           private.num(x.summary #> '{elevation,gainM,sd}') as gain_sd,
           private.confidence_order(x.summary #>> '{elevation,gainM,confidence}') as gain_order,
           date_trunc(p_bucket, x.started_at at time zone x.timezone)::date as b,
           t.trait
      from public.rides x
      left join public.riding_style_profiles sp on sp.ride_id = x.id and sp.scope = 'RIDE'
      -- One row per ride: the five trait scores that count (confidence ≥ medium) as a jsonb object.
      cross join lateral (
        select pg_catalog.jsonb_object_agg(k, private.num(sp.profile #> array['traits', k, 'score'])) as trait
          from pg_catalog.unnest(array['brakingSmoothness', 'accelerationSmoothness', 'corneringSmoothness',
                                       'cornerConsistency', 'overallSmoothness']) k
         where sp.profile #>> array['traits', k, 'confidence'] in ('high', 'medium')
           and private.num(sp.profile #> array['traits', k, 'score']) is not null) t
     where x.user_id = (select auth.uid()) and x.started_at >= p_from and x.started_at < p_to
  )
  select r.b,
         count(*)::integer,
         sum(r.distance_m),
         case when count(*) filter (where r.distance_m is not null and r.distance_sd is null) = 0
              then sum(r.distance_sd) filter (where r.distance_m is not null) end,
         case min(r.distance_order) filter (where r.distance_m is not null) when 3 then 'high' when 2 then 'medium' when 1 then 'low' end,
         (count(*) filter (where r.distance_m is null))::integer,
         coalesce(sum(r.moving_time_s), 0),
         sum(r.elevation_gain_m),
         case when count(*) filter (where r.elevation_gain_m is not null and r.gain_sd is null) = 0
              then sum(r.gain_sd) filter (where r.elevation_gain_m is not null) end,
         case min(r.gain_order) filter (where r.elevation_gain_m is not null) when 3 then 'high' when 2 then 'medium' when 1 then 'low' end,
         coalesce(sum(r.corner_count), 0)::integer,
         round(avg((r.trait ->> 'brakingSmoothness')::numeric), 1),
         round(avg((r.trait ->> 'accelerationSmoothness')::numeric), 1),
         round(avg((r.trait ->> 'corneringSmoothness')::numeric), 1),
         round(avg((r.trait ->> 'cornerConsistency')::numeric), 1),
         round(avg((r.trait ->> 'overallSmoothness')::numeric), 1),
         pg_catalog.jsonb_build_object(
           'brakingSmoothness', count(*) filter (where r.trait ? 'brakingSmoothness'),
           'accelerationSmoothness', count(*) filter (where r.trait ? 'accelerationSmoothness'),
           'corneringSmoothness', count(*) filter (where r.trait ? 'corneringSmoothness'),
           'cornerConsistency', count(*) filter (where r.trait ? 'cornerConsistency'),
           'overallSmoothness', count(*) filter (where r.trait ? 'overallSmoothness'))
    from r
   group by r.b
   order by r.b;
end
$$;
revoke execute on function public.get_personal_trends(timestamptz, timestamptz, text) from public;
grant execute on function public.get_personal_trends(timestamptz, timestamptz, text) to authenticated;

-- DPDP §11: a summary of the personal data we hold about the caller (counts and date ranges).
-- The full export is the app reading each table under RLS plus the Worker's raw-file URLs.
create function public.get_my_data_inventory() returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'userId', (select auth.uid()),
    'profile', (select count(*) from public.profiles where id = (select auth.uid())),
    'bikes', (select count(*) from public.bikes where user_id = (select auth.uid())),
    'consents', (select count(*) from public.consents where user_id = (select auth.uid())),
    'privacyZones', (select count(*) from public.privacy_zones where user_id = (select auth.uid())),
    'emergencyContacts', (select count(*) from public.emergency_contacts where user_id = (select auth.uid())),
    'devices', (select count(*) from public.devices where user_id = (select auth.uid())),
    'rides', (select pg_catalog.jsonb_build_object('count', count(*), 'firstStartedAt', min(started_at), 'lastStartedAt', max(started_at))
                from public.rides where user_id = (select auth.uid())),
    'corners', (select coalesce(sum(corner_count), 0) from public.ride_corners where user_id = (select auth.uid())),
    'styleProfiles', (select count(*) from public.riding_style_profiles where user_id = (select auth.uid())),
    'rawSegments', (select pg_catalog.jsonb_build_object('count', count(*), 'bytes', coalesce(sum(s.size_bytes), 0))
                      from public.ride_raw_segments s join public.rides r on r.id = s.ride_id
                     where r.user_id = (select auth.uid())),
    'crewMemberships', (select count(*) from public.crew_members where user_id = (select auth.uid())),
    'groupRideMemberships', (select count(*) from public.group_ride_members where user_id = (select auth.uid())),
    'groupRideEventsAboutMe', (select count(*) from public.group_ride_events
                                where subject_user_id = (select auth.uid()) or actor_user_id = (select auth.uid())),
    'crashEvents', (select count(*) from public.crash_events where user_id = (select auth.uid())),
    'obdSnapshots', (select count(*) from public.obd_snapshots where user_id = (select auth.uid())),
    'dtcEvents', (select count(*) from public.dtc_events where user_id = (select auth.uid())),
    'obdCompatReports', (select count(*) from public.obd_compat_reports where user_id = (select auth.uid())))
$$;
revoke execute on function public.get_my_data_inventory() from public;
grant execute on function public.get_my_data_inventory() to authenticated;

-- =============================================================================================
-- Devices
-- =============================================================================================
create function private.register_device(
  p_install_id uuid, p_platform text, p_model text default null, p_app_version text default null,
  p_push_token text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_token_owner uuid;
  v_id uuid;
begin
  if p_install_id is null or coalesce(p_platform, '') not in ('android', 'ios') then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'install id and platform (android|ios) are required',
      '{"fields": ["p_install_id", "p_platform"]}');
  end if;
  -- One phone signing in to another account: the install (installId lives only on that phone)
  -- moves to the new account, and the previous account stops receiving this phone's pushes.
  delete from public.devices d where d.install_id = p_install_id and d.user_id <> v_uid;
  -- A push token is bound to one install. Presenting another rider's token from a different
  -- install is refused: it would cut them off from SOS and stop-request pushes and send ours to
  -- their phone. The rider's own stale install (e.g. after reinstalling) just loses the token.
  if p_push_token is not null then
    select d.user_id into v_token_owner
      from public.devices d
     where d.push_token = p_push_token and d.install_id <> p_install_id;
    if v_token_owner is not null and v_token_owner <> v_uid then
      perform private.raise_api_error('CONFLICT', 409, 'this push token is registered to another install');
    end if;
    update public.devices d set push_token = null
     where d.push_token = p_push_token and d.install_id <> p_install_id and d.user_id = v_uid;
  end if;
  -- Bounded per rider: a new install evicts the rider's least recently updated ones.
  if not exists (select 1 from public.devices d where d.install_id = p_install_id) then
    delete from public.devices d
     where d.id in (select o.id from public.devices o where o.user_id = v_uid
                     order by o.updated_at desc, o.id
                    offset private.quota_limit('devicesPerUser') - 1);
  end if;
  insert into public.devices as d (user_id, install_id, platform, model, app_version, push_token)
  values (v_uid, p_install_id, p_platform, p_model, p_app_version, p_push_token)
  on conflict (install_id) do update
     set platform = excluded.platform, model = excluded.model, app_version = excluded.app_version,
         push_token = excluded.push_token
  returning d.id into v_id;
  return v_id;
end
$$;
revoke execute on function private.register_device(uuid, text, text, text, text) from public;
grant execute on function private.register_device(uuid, text, text, text, text) to authenticated;

create function public.register_device(
  p_install_id uuid, p_platform text, p_model text default null, p_app_version text default null,
  p_push_token text default null)
returns uuid
language sql
volatile
security invoker
set search_path = ''
as $$ select private.register_device(p_install_id, p_platform, p_model, p_app_version, p_push_token) $$;
revoke execute on function public.register_device(uuid, text, text, text, text) from public;
grant execute on function public.register_device(uuid, text, text, text, text) to authenticated;

-- =============================================================================================
-- Crews
-- =============================================================================================

-- n characters from 23456789ABCDEFGHJKMNPQRSTUVWXYZ using the CSPRNG behind gen_random_uuid();
-- bytes ≥ 248 are rejected so every character is equally likely (248 = 8·31).
create function private.random_invite_code(p_length integer) returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  c_alphabet constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  v_code text := '';
  v_bytes bytea;
  v_byte integer;
  i integer;
begin
  while char_length(v_code) < p_length loop
    v_bytes := uuid_send(gen_random_uuid());
    for i in 0..15 loop
      continue when i in (6, 8); -- version / variant bits are fixed
      v_byte := get_byte(v_bytes, i);
      continue when v_byte >= 248;
      v_code := v_code || substr(c_alphabet, (v_byte % 31) + 1, 1);
      exit when char_length(v_code) = p_length;
    end loop;
  end loop;
  return v_code;
end
$$;
revoke execute on function private.random_invite_code(integer) from public;

create function private.create_crew(p_name text, p_description text default null) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_id uuid;
  v_code text;
  v_attempt integer;
begin
  if p_name is null or char_length(btrim(p_name)) not between 1 and 60 then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'name must be 1-60 characters', '{"fields": ["p_name"]}');
  end if;
  if p_description is not null and char_length(p_description) > 280 then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'description must be at most 280 characters', '{"fields": ["p_description"]}');
  end if;
  if (select count(*) from public.crew_members m where m.user_id = v_uid and m.role = 'OWNER') >= 20 then
    perform private.raise_api_error('FORBIDDEN', 403, 'you already own 20 crews');
  end if;
  for v_attempt in 1..5 loop
    begin
      v_code := private.random_invite_code(8);
      insert into public.crews (name, description, created_by, invite_code)
      values (btrim(p_name), p_description, v_uid, v_code)
      returning id into v_id;
      exit;
    exception when unique_violation then
      v_id := null;
    end;
  end loop;
  if v_id is null then
    perform private.raise_api_error('CONFLICT', 409, 'could not allocate an invite code; retry');
  end if;
  insert into public.crew_members (crew_id, user_id, role) values (v_id, v_uid, 'OWNER');
  return pg_catalog.jsonb_build_object('crewId', v_id, 'inviteCode', v_code);
end
$$;
revoke execute on function private.create_crew(text, text) from public;
grant execute on function private.create_crew(text, text) to authenticated;

create function public.create_crew(p_name text, p_description text default null) returns jsonb
language sql volatile security invoker set search_path = ''
as $$ select private.create_crew(p_name, p_description) $$;
revoke execute on function public.create_crew(text, text) from public;
grant execute on function public.create_crew(text, text) to authenticated;

-- Idempotent; returns the crew id. Case-insensitive code.
create function private.join_crew(p_invite_code text) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_crew uuid;
begin
  select c.id into v_crew from public.crews c where c.invite_code = upper(btrim(coalesce(p_invite_code, '')));
  if v_crew is null then
    perform private.raise_api_error('INVITE_NOT_FOUND', 404, 'invite code not found');
  end if;
  if exists (select 1 from public.crew_members m where m.crew_id = v_crew and m.user_id = v_uid) then
    return v_crew;
  end if;
  perform 1 from public.crews c where c.id = v_crew for update; -- serialise the size check
  if (select count(*) from public.crew_members m where m.crew_id = v_crew) >= 100 then
    perform private.raise_api_error('GROUP_FULL', 409, 'this crew has 100 members');
  end if;
  insert into public.crew_members (crew_id, user_id, role) values (v_crew, v_uid, 'MEMBER')
  on conflict do nothing;
  return v_crew;
end
$$;
revoke execute on function private.join_crew(text) from public;
grant execute on function private.join_crew(text) to authenticated;

create function public.join_crew(p_invite_code text) returns uuid
language sql volatile security invoker set search_path = ''
as $$ select private.join_crew(p_invite_code) $$;
revoke execute on function public.join_crew(text) from public;
grant execute on function public.join_crew(text) to authenticated;

-- OWNER only. Making someone OWNER transfers ownership (the caller becomes ADMIN).
create function private.set_crew_member_role(p_crew_id uuid, p_user_id uuid, p_role text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
begin
  if coalesce(p_role, '') not in ('OWNER', 'ADMIN', 'MEMBER') then
    perform private.raise_api_error('VALIDATION_FAILED', 400, 'role must be OWNER, ADMIN or MEMBER', '{"fields": ["p_role"]}');
  end if;
  if not exists (select 1 from public.crew_members m where m.crew_id = p_crew_id and m.user_id = v_uid and m.role = 'OWNER') then
    perform private.raise_api_error('FORBIDDEN', 403, 'only the crew owner can change roles');
  end if;
  if p_user_id = v_uid then
    perform private.raise_api_error('FORBIDDEN', 403, 'transfer ownership to another member instead');
  end if;
  if not exists (select 1 from public.crew_members m where m.crew_id = p_crew_id and m.user_id = p_user_id) then
    perform private.raise_api_error('NOT_FOUND', 404, 'member not found');
  end if;
  if p_role = 'OWNER' then
    update public.crew_members m set role = 'ADMIN' where m.crew_id = p_crew_id and m.user_id = v_uid;
  end if;
  update public.crew_members m set role = p_role where m.crew_id = p_crew_id and m.user_id = p_user_id;
end
$$;
revoke execute on function private.set_crew_member_role(uuid, uuid, text) from public;
grant execute on function private.set_crew_member_role(uuid, uuid, text) to authenticated;

create function public.set_crew_member_role(p_crew_id uuid, p_user_id uuid, p_role text) returns void
language sql volatile security invoker set search_path = ''
as $$ select private.set_crew_member_role(p_crew_id, p_user_id, p_role) $$;
revoke execute on function public.set_crew_member_role(uuid, uuid, text) from public;
grant execute on function public.set_crew_member_role(uuid, uuid, text) to authenticated;

create function private.rotate_crew_invite_code(p_crew_id uuid) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_code text;
  v_attempt integer;
begin
  if not exists (select 1 from public.crew_members m
                  where m.crew_id = p_crew_id and m.user_id = v_uid and m.role in ('OWNER', 'ADMIN')) then
    perform private.raise_api_error('FORBIDDEN', 403, 'only crew owners and admins can rotate the invite code');
  end if;
  for v_attempt in 1..5 loop
    begin
      v_code := private.random_invite_code(8);
      update public.crews c set invite_code = v_code where c.id = p_crew_id;
      return v_code;
    exception when unique_violation then
      null;
    end;
  end loop;
  perform private.raise_api_error('CONFLICT', 409, 'could not allocate an invite code; retry');
  return null;
end
$$;
revoke execute on function private.rotate_crew_invite_code(uuid) from public;
grant execute on function private.rotate_crew_invite_code(uuid) to authenticated;

create function public.rotate_crew_invite_code(p_crew_id uuid) returns text
language sql volatile security invoker set search_path = ''
as $$ select private.rotate_crew_invite_code(p_crew_id) $$;
revoke execute on function public.rotate_crew_invite_code(uuid) from public;
grant execute on function public.rotate_crew_invite_code(uuid) to authenticated;

-- Crew roster with names, in join order (never sorted by any metric).
create function private.get_crew_members(p_crew_id uuid)
returns table (user_id uuid, display_name text, avatar_url text, role text, joined_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_uid uuid := private.require_user();
begin
  if not exists (select 1 from public.crew_members m where m.crew_id = p_crew_id and m.user_id = v_uid) then
    perform private.raise_api_error('NOT_A_MEMBER', 403, 'not a member of this crew');
  end if;
  return query
  select m.user_id, coalesce(p.display_name, 'Rider'), p.avatar_url, m.role, m.joined_at
    from public.crew_members m
    left join public.profiles p on p.id = m.user_id
   where m.crew_id = p_crew_id
   order by m.join_seq;
end
$$;
revoke execute on function private.get_crew_members(uuid) from public;
grant execute on function private.get_crew_members(uuid) to authenticated;

create function public.get_crew_members(p_crew_id uuid)
returns table (user_id uuid, display_name text, avatar_url text, role text, joined_at timestamptz)
language sql stable security invoker set search_path = ''
as $$ select * from private.get_crew_members(p_crew_id) $$;
revoke execute on function public.get_crew_members(uuid) from public;
grant execute on function public.get_crew_members(uuid) to authenticated;

-- The group ride's current LEADER links it to a crew (null unlinks). Linking shows the ride's
-- metadata and roster (user ids, join and leave times) to every crew member, so it is allowed
-- only while the ride is ACTIVE (riders who join afterwards see the link; riders of a finished
-- ride never agreed to share it with that crew) and only for a crew the leader owns or
-- administers. Unlinking is always allowed.
create function private.link_group_ride_to_crew(p_group_ride_id uuid, p_crew_id uuid) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
begin
  if not exists (select 1 from public.group_ride_members m
                  where m.group_ride_id = p_group_ride_id and m.user_id = v_uid
                    and m.role = 'LEADER' and m.left_at is null) then
    perform private.raise_api_error('NOT_LEADER', 403, 'only the group ride leader can link it to a crew');
  end if;
  if p_crew_id is not null then
    if not exists (select 1 from public.crew_members m
                    where m.crew_id = p_crew_id and m.user_id = v_uid and m.role in ('OWNER', 'ADMIN')) then
      perform private.raise_api_error('FORBIDDEN', 403, 'only a crew owner or admin can link a group ride to the crew');
    end if;
    if not exists (select 1 from public.group_rides g where g.id = p_group_ride_id and g.status = 'ACTIVE') then
      perform private.raise_api_error('RIDE_ENDED', 410, 'an ended group ride cannot be linked to a crew');
    end if;
  end if;
  update public.group_rides g set crew_id = p_crew_id where g.id = p_group_ride_id;
end
$$;
revoke execute on function private.link_group_ride_to_crew(uuid, uuid) from public;
grant execute on function private.link_group_ride_to_crew(uuid, uuid) to authenticated;

create function public.link_group_ride_to_crew(p_group_ride_id uuid, p_crew_id uuid) returns void
language sql volatile security invoker set search_path = ''
as $$ select private.link_group_ride_to_crew(p_group_ride_id, p_crew_id) $$;
revoke execute on function public.link_group_ride_to_crew(uuid, uuid) from public;
grant execute on function public.link_group_ride_to_crew(uuid, uuid) to authenticated;

-- The invite code of an ACTIVE group ride, for its current participants only (to share it). The
-- code admits anyone to the live 1 Hz positions, so it is not readable from group_rides by crew
-- members or riders who left.
create function private.get_group_ride_invite_code(p_group_ride_id uuid) returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_code text;
begin
  if not exists (select 1 from public.group_ride_members m
                  where m.group_ride_id = p_group_ride_id and m.user_id = v_uid and m.left_at is null) then
    perform private.raise_api_error('NOT_A_MEMBER', 403, 'not a current member of this group ride');
  end if;
  select g.invite_code into v_code from public.group_rides g where g.id = p_group_ride_id and g.status = 'ACTIVE';
  if v_code is null then
    perform private.raise_api_error('RIDE_ENDED', 410, 'group ride has ended');
  end if;
  return v_code;
end
$$;
revoke execute on function private.get_group_ride_invite_code(uuid) from public;
grant execute on function private.get_group_ride_invite_code(uuid) to authenticated;

create function public.get_group_ride_invite_code(p_group_ride_id uuid) returns text
language sql stable security invoker set search_path = ''
as $$ select private.get_group_ride_invite_code(p_group_ride_id) $$;
revoke execute on function public.get_group_ride_invite_code(uuid) from public;
grant execute on function public.get_group_ride_invite_code(uuid) to authenticated;
