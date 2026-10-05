-- Privacy-zone trimming of shared routes (PostGIS). The owner keeps the full route; everything
-- shown to anyone else (route_shared, get_group_ride_routes) has no point inside a zone.
begin;
set local search_path = extensions, public;
select plan(19);

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));
select tests.remember('stranger', tests.create_user('Stranger'));
select tests.remember('group', tests.create_group_ride(tests.id('bob'), array[tests.id('alice')]));

-- A 200-vertex route (~20 km); Alice's home sits on vertex 100, mid-route.
select set_config('tests.home', extensions.st_astext(extensions.st_setsrid(extensions.st_makepoint(
         (tests.route_geojson(200) #>> '{coordinates,100,0}')::float8,
         (tests.route_geojson(200) #>> '{coordinates,100,1}')::float8), 4326)), true);
insert into public.privacy_zones (user_id, label, center, radius_m)
values (tests.id('alice'), 'Home', extensions.st_geogfromtext('SRID=4326;' || current_setting('tests.home')), 200);

select tests.remember('ride1', tests.uuid7('2026-10-05T01:00:00Z'));
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.id('ride1'),
         jsonb_build_object('routePoints', 200, 'corners', 0, 'groupRideId', tests.id('group'))));

select is((select extensions.st_npoints(route::extensions.geometry) from public.rides where id = tests.id('ride1')), 200,
          'the owner keeps the full route');
select cmp_ok((select extensions.st_numgeometries(route_shared::extensions.geometry) from public.rides where id = tests.id('ride1')),
              '>=', 2, 'a zone in the middle of a ride splits the shared route (MultiLineString)');
select cmp_ok(
  (select extensions.st_distance(r.route_shared, z.center) from public.rides r, public.privacy_zones z
    where r.id = tests.id('ride1') and z.user_id = tests.id('alice')),
  '>=', 200::float8, 'no part of the shared route comes within the 200 m zone (the polygon edge included)');
select cmp_ok(
  (select min(extensions.st_distance(d.geom::extensions.geography, z.center))
     from public.rides r
     cross join lateral extensions.st_dumppoints(r.route_shared::extensions.geometry) d
     cross join public.privacy_zones z
    where r.id = tests.id('ride1') and z.user_id = tests.id('alice')),
  '>=', 200::float8, 'every shared vertex is outside the zone');
select cmp_ok(
  (select extensions.st_length(route_shared) / extensions.st_length(route) from public.rides where id = tests.id('ride1')),
  '>', 0.85::float8, 'only the zone neighbourhood and the hidden ends are removed (most of the route is still shared)');

-- Zones added after the fact re-trim every existing ride.
select tests.remember('ride2', tests.uuid7('2026-09-06T01:00:00Z'));
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.id('ride2'),
         '{"routePoints": 60, "corners": 0, "startedAt": "2026-09-06T01:00:00Z"}'));
select ok((select extensions.st_numgeometries(route_shared::extensions.geometry) = 1
                  and extensions.st_length(route) - extensions.st_length(route_shared) between 399 and 1001
             from public.rides where id = tests.id('ride2')),
          'a ride that avoids the zone loses only its hidden head and tail');
select set_config('tests.ride2_shared', (select extensions.st_astext(route_shared) from public.rides where id = tests.id('ride2')), true);
select tests.authenticate_as(tests.id('alice'));
insert into public.privacy_zones (label, center, radius_m)
values ('Work', extensions.st_geogfromtext('SRID=4326;POINT(77.5946 12.9718)'), 300);
select tests.as_postgres();
select cmp_ok(
  (select extensions.st_distance(route_shared, 'SRID=4326;POINT(77.5946 12.9718)'::extensions.geography)
     from public.rides where id = tests.id('ride2')),
  '>=', 300::float8, 'adding a zone re-trims rides submitted before it existed');
select cmp_ok(
  (select extensions.st_distance(route_shared, 'SRID=4326;POINT(77.5946 12.9718)'::extensions.geography)
     from public.rides where id = tests.id('ride1')),
  '>=', 300::float8, 'every one of the owner''s rides is re-trimmed');

select tests.authenticate_as(tests.id('alice'));
delete from public.privacy_zones where label = 'Work';
select tests.as_postgres();
select is((select extensions.st_astext(route_shared) from public.rides where id = tests.id('ride2')), current_setting('tests.ride2_shared'),
          'deleting a zone restores exactly the parts it hid (same hidden ends: they are fixed per ride)');

-- A ride entirely inside a zone shares nothing.
select tests.remember('ride3', tests.uuid7('2026-09-07T01:00:00Z'));
insert into public.privacy_zones (user_id, label, center, radius_m)
values (tests.id('bob'), 'Home', extensions.st_geogfromtext('SRID=4326;POINT(77.5960 12.9730)'), 2000);
select tests.submit_ride_as(tests.id('bob'), tests.ride_payload(tests.id('ride3'),
         '{"routePoints": 5, "corners": 0, "startedAt": "2026-09-07T01:00:00Z"}'));
select ok((select route is not null and route_shared is null from public.rides where id = tests.id('ride3')),
          'a ride entirely inside a zone has no shared route');
select is((select extensions.st_astext(route_shared) from public.rides where id = tests.id('ride2')), current_setting('tests.ride2_shared'),
          'one rider''s zones never trim another rider''s routes');

-- What co-members get.
select tests.authenticate_as(tests.id('bob'));
select is_empty($$select 1 from public.rides where user_id = tests.id('alice')$$, 'a co-member cannot read the ride row (full route)');
select results_eq(
  format('select user_id, join_order, ride_id, route_shared ->> %L from public.get_group_ride_routes(%L)', 'type', tests.id('group')),
  $$values (tests.id('bob'), 1, null::uuid, null::text), (tests.id('alice'), 2, tests.id('ride1'), 'MultiLineString'::text)$$,
  'get_group_ride_routes lists members in join order with trimmed routes (null until synced)');
select cmp_ok(
  (select extensions.st_distance(extensions.st_geomfromgeojson(g.route_shared::text)::extensions.geography,
                                 extensions.st_geogfromtext('SRID=4326;' || current_setting('tests.home')))
     from public.get_group_ride_routes(tests.id('group')) g
    where g.user_id = tests.id('alice')),
  '>=', 200::float8, 'the route a co-member receives never enters the rider''s zone');
select tests.authenticate_as(tests.id('stranger'));
select is((tests.api_error(format('select * from public.get_group_ride_routes(%L)', tests.id('group')))) ->> 'code',
          'NOT_A_MEMBER', 'strangers get no group routes');
select tests.as_postgres();
select ok((select bool_and(extensions.st_distance(center, mask_center) + radius_m <= mask_radius_m) from public.privacy_zones),
          'every stored mask contains its true zone');

-- Re-drawing a zone must not hand co-members a fresh, independent mask of the same home.
select tests.authenticate_as(tests.id('bob'));
select set_config('tests.alice_route_before', (select route_shared::text from public.get_group_ride_routes(tests.id('group'))
                                                 where user_id = tests.id('alice')), true);
select tests.authenticate_as(tests.id('alice'));
delete from public.privacy_zones where label = 'Home';
insert into public.privacy_zones (label, center, radius_m)
values ('Home again', extensions.st_geogfromtext('SRID=4326;' || current_setting('tests.home')), 200);
select tests.authenticate_as(tests.id('bob'));
select is((select route_shared::text from public.get_group_ride_routes(tests.id('group')) where user_id = tests.id('alice')),
          current_setting('tests.alice_route_before'),
          'deleting and re-creating the home zone gives co-members exactly the same trimmed route as before');

-- Zone edits re-trim every ride, so they are rate-limited.
select tests.as_postgres();
insert into private.usage_counters (user_id, quota, day, used)
values (tests.id('alice'), 'privacyZoneChangesPerDay', (now() at time zone 'UTC')::date, 30)
on conflict (user_id, quota, day) do update set used = 30;
select tests.authenticate_as(tests.id('alice'));
select is(tests.api_error($$insert into public.privacy_zones (label, center) values ('Gym', 'SRID=4326;POINT(77.7 13.0)')$$) #>> '{details,limit}',
          'privacyZoneChangesPerDay', 'more than 30 zone changes a day are refused');
select lives_ok($$update public.privacy_zones set label = 'Home sweet home' where label = 'Home again'$$,
                'renaming a zone (no re-trim) is not limited');

select * from finish();
rollback;
