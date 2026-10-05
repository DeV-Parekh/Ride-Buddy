-- Free-tier size regression guard (docs/research/db.md §1.7). A long ride - 3 h 12 min, 148
-- corners, 1834-point route, 7.3 KB polyline in the summary - must stay under 100 KB in Postgres
-- (rides + ride_corners + riding_style_profiles, indexes and TOAST included). At ~350 MB usable
-- that is ≥ 3,500 long rides; typical rides are about half that size.
begin;
set local search_path = extensions, public;
select plan(3);

-- Four riders, so the 30-new-rides-per-day quota does not interfere with the 40-ride measurement.
select tests.remember('rider0', tests.create_user('Rider0'));
select tests.remember('rider1', tests.create_user('Rider1'));
select tests.remember('rider2', tests.create_user('Rider2'));
select tests.remember('rider3', tests.create_user('Rider3'));

-- Real corners vary; tests.corner() repeats values and would flatter TOAST compression. Scale
-- every number except the index by a random factor in [0.9, 1.1) (full-precision doubles, which
-- submit_ride then rounds for storage).
create function pg_temp.jitter(p jsonb, p_key text default null) returns jsonb
language plpgsql volatile as $$
begin
  case jsonb_typeof(p)
    when 'number' then
      if p_key = 'index' then return p; end if;
      return to_jsonb((p #>> '{}')::float8 * (0.9 + 0.2 * random()));
    when 'object' then
      return (select jsonb_object_agg(e.key, pg_temp.jitter(e.value, e.key)) from jsonb_each(p) e);
    when 'array' then
      return (select jsonb_agg(pg_temp.jitter(e.value, p_key) order by e.ord) from jsonb_array_elements(p) with ordinality e(value, ord));
    else
      return p;
  end case;
end $$;

-- Submits long ride number p_i (distinct id and start time).
create function pg_temp.submit_long_ride(p_i integer) returns uuid
language sql volatile as $$
  select tests.submit_ride_as(tests.id('rider' || (p_i % 4)), jsonb_set(jsonb_set(
           tests.ride_payload(tests.uuid7('2026-08-01T01:00:00Z'::timestamptz + make_interval(hours => p_i)),
                              jsonb_build_object('corners', 148, 'routePoints', 1834,
                                                 'startedAt', '2026-08-01T01:00:00Z'::timestamptz + make_interval(hours => p_i))),
           '{summary,route,polyline}',
           -- Hex noise, so TOAST compression is not flattered by a repetitive polyline.
           to_jsonb(left((select string_agg(md5(p_i::text || '-' || j::text), '') from generate_series(1, 230) j), 7336))),
           '{corners}', (select jsonb_agg(pg_temp.jitter(tests.corner(k)) order by k) from generate_series(0, 147) k)))
$$;

create function pg_temp.ride_tables_bytes() returns numeric
language sql stable as $$
  select sum(pg_total_relation_size(r))::numeric
    from unnest(array['public.rides'::regclass, 'public.ride_corners', 'public.riding_style_profiles']) as r
$$;

-- Marginal cost: warm up with 10 rides (first pages, free-space maps), then measure 30 more, so
-- 8 KB page granularity and per-relation fixed overhead do not distort the per-ride figure.
select count(pg_temp.submit_long_ride(i)) from generate_series(1, 10) as i;
create temp table rel_size on commit drop as select pg_temp.ride_tables_bytes() as bytes;
select count(pg_temp.submit_long_ride(i)) from generate_series(11, 40) as i;

select is((select count(*)::integer from public.rides), 40, 'forty long rides were stored');

select diag(format('measured: %s bytes per long ride (rides + corners + style profile, incl. indexes and TOAST); %s bytes per stored corner',
                   round((pg_temp.ride_tables_bytes() - (select bytes from rel_size)) / 30),
                   round((select avg(pg_column_size(corners)) / 148 from public.ride_corners))));
select cmp_ok((pg_temp.ride_tables_bytes() - (select bytes from rel_size)) / 30, '<=', 100 * 1024::numeric,
              'a 148-corner, 1834-point ride costs at most 100 KB of database space');
select cmp_ok(
  (select avg(pg_column_size(corners)) / 148 from public.ride_corners),
  '<=', 400::numeric, 'corners cost at most 0.4 KB each (one TOAST-compressed array per ride, rounded numbers)');

select * from finish();
rollback;
