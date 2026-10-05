-- Crash events, OBD snapshots, DTC episodes and the anonymous OBD compatibility knowledge base.
begin;
set local search_path = extensions, public;
select plan(27);

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));
select tests.remember('carol', tests.create_user('Carol'));
select tests.remember('alice_ride', tests.uuid7('2026-10-04T01:00:00Z'));
select tests.remember('bob_ride', tests.uuid7('2026-10-04T02:00:00Z'));
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.id('alice_ride')));
select tests.submit_ride_as(tests.id('bob'), tests.ride_payload(tests.id('bob_ride')));
insert into public.bikes (user_id, make, model) values (tests.id('alice'), 'Royal Enfield', 'Guerrilla 450') returning tests.remember('alice_bike', id);
insert into public.bikes (user_id, make, model) values (tests.id('bob'), 'KTM', '390 Duke') returning tests.remember('bob_bike', id);

-- ============================================================================ crash_events
select tests.authenticate_as(tests.id('alice'));
select lives_ok($$insert into public.crash_events (ride_id, detected_at, location, peak_accel_mps2, outcome, data)
                  values (tests.id('alice_ride'), now(), 'SRID=4326;POINT(77.6 12.98)', 61.5, 'CANCELLED_BY_RIDER', '{"countdownS": 30}')$$,
                'a rider records a cancelled crash candidate on their ride');
select throws_ok($$insert into public.crash_events (ride_id, detected_at, outcome) values (tests.id('bob_ride'), now(), 'SOS_SENT')$$,
                 '23503', null, 'a crash event cannot point at someone else''s ride');
select throws_ok($$insert into public.crash_events (detected_at, outcome) values (now(), 'MAYBE')$$,
                 '23514', null, 'crash outcomes are a closed set');
select results_eq($$update public.crash_events set outcome = 'FALSE_POSITIVE_REPORTED' returning outcome$$,
                  array['FALSE_POSITIVE_REPORTED'], 'the rider can report a false positive');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.crash_events', 'crash events are private to the rider');

-- ============================================================================ obd_snapshots
select tests.authenticate_as(tests.id('alice'));
select lives_ok($$insert into public.obd_snapshots (bike_id, ride_id, captured_at, reason, supported_signals, readings)
                  values (tests.id('alice_bike'), tests.id('alice_ride'), now(), 'WARMED_UP', '{1,2,3}',
                          '{"coolantTempC": 92, "batteryV": 13.9, "engineRpm": 1450}')$$,
                'a rider stores a sparse OBD snapshot');
select throws_ok($$insert into public.obd_snapshots (bike_id, captured_at, readings) values (tests.id('bob_bike'), now(), '{}')$$,
                 '23503', null, 'a snapshot cannot reference someone else''s bike');
select throws_ok($$insert into public.obd_snapshots (captured_at, supported_signals, readings) values (now(), '{0}', '{}')$$,
                 '23514', null, 'signal ids are 1..255');
select throws_ok($$update public.obd_snapshots set readings = '{}'$$, '42501', null, 'snapshots are immutable once recorded');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.obd_snapshots', 'OBD snapshots are private to the rider');

-- ============================================================================ dtc_events
select tests.authenticate_as(tests.id('alice'));
select throws_ok($$insert into public.dtc_events (bike_id, code, status, first_seen_at, last_seen_at)
                   values (tests.id('alice_bike'), 'P01234', 'ACTIVE', now(), now())$$,
                 '23514', null, 'DTCs use the SAE J2012 format');
insert into public.dtc_events (bike_id, code, status, first_seen_at, last_seen_at)
values (tests.id('alice_bike'), 'P0117', 'ACTIVE', now() - interval '1 day', now());
select throws_ok($$insert into public.dtc_events (bike_id, code, status, first_seen_at, last_seen_at)
                   values (tests.id('alice_bike'), 'P0117', 'PENDING', now(), now())$$,
                 '23505', null, 'one open episode per bike and code');
select throws_ok($$update public.dtc_events set status = 'CLEARED' where code = 'P0117'$$,
                 '23514', null, 'clearing an episode records when');
update public.dtc_events set status = 'CLEARED', cleared_at = now() where code = 'P0117';
select lives_ok($$insert into public.dtc_events (bike_id, code, status, first_seen_at, last_seen_at)
                  values (tests.id('alice_bike'), 'P0117', 'ACTIVE', now(), now())$$,
                'after clearing, the code can open a new episode');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.dtc_events', 'DTC history is private to the rider');

-- ============================================================================ obd_compat_reports
select tests.authenticate_as(tests.id('alice'));
insert into public.obd_compat_reports (make, model, year, connector, elm_protocol, adapter_name, supported_pids, dtc_read_ok, vin_wmi)
values ('Royal Enfield', 'Guerrilla 450', 2026, 'OBD2_16PIN', 'ISO_15765_4_CAN_11_500', 'vLinker MC+', '{4,5,12,13,17}', true, 'ME3');
select is((select user_id from public.obd_compat_reports), tests.id('alice'), 'a report is linked to its reporter');
select throws_ok($$insert into public.obd_compat_reports (make, model, connector, elm_protocol, supported_pids, vin_wmi)
                   values ('Royal Enfield', 'Guerrilla 450', 'OBD2_16PIN', 'ISO_15765_4_CAN_11_500', '{}', 'ME3ABC12345678901')$$,
                 '23514', null, 'a full VIN is never stored, only the 3-character manufacturer code');
select throws_ok($$insert into public.obd_compat_reports (user_id, make, model, connector, elm_protocol, supported_pids)
                   values (tests.id('bob'), 'X', 'Y', 'OBD2_16PIN', 'UNKNOWN', '{}')$$,
                 '42501', null, 'reports cannot be filed in someone else''s name');
select tests.authenticate_as(tests.id('bob'));
insert into public.obd_compat_reports (make, model, year, connector, elm_protocol, supported_pids, dtc_read_ok)
values ('royal enfield ', 'GUERRILLA 450', 2026, 'OBD2_16PIN', 'ISO_15765_4_CAN_11_500', '{5,12,13}', false);
select is_empty($$select 1 from public.obd_compat_reports where user_id = tests.id('alice')$$,
                'individual reports are visible only to their reporter');

select tests.as_anon();
select is_empty('select 1 from public.obd_compat_summary',
                'a bike reported by fewer than 3 riders is not published (a rare bike plus a date could identify them)');
select tests.authenticate_as(tests.id('carol'));
insert into public.obd_compat_reports (make, model, year, connector, elm_protocol, supported_pids)
values ('Royal Enfield', 'Guerrilla 450', 2026, 'OBD2_16PIN', 'ISO_15765_4_CAN_11_500', '{5}');
select throws_ok($$insert into public.obd_compat_reports (make, model, connector, elm_protocol, supported_pids)
                   values ('Royal Enfield', 'see https://spam.example', 'OBD2_16PIN', 'UNKNOWN', '{}')$$,
                 '23514', null, 'make/model are bike names, not a free-text channel (no URLs)');
select tests.as_anon();
select results_eq(
  $$select report_count, reporter_count, pid_support, dtc_read_ok_count, last_reported_on from public.obd_compat_summary$$,
  $$values (3, 3, '{"4": 1, "5": 3, "12": 2, "13": 2, "17": 1}'::jsonb, 1, date_trunc('month', now())::date)$$,
  'with 3 riders the summary aggregates reports per bike (case-insensitive), dated to the month only');
select hasnt_column('public', 'obd_compat_summary', 'user_id', 'the public summary has no user ids');
select throws_ok('select * from public.obd_compat_reports', '42501', null, 'anon cannot read raw reports');

select tests.authenticate_as(tests.id('bob'));
insert into public.obd_compat_reports (make, model, connector, elm_protocol, supported_pids)
select 'Hero', 'Xpulse ' || i, 'OBD2_16PIN', 'UNKNOWN', '{}' from generate_series(1, 19) i;
select throws_ok($$insert into public.obd_compat_reports (make, model, connector, elm_protocol, supported_pids)
                   values ('Hero', 'Spam', 'OBD2_16PIN', 'UNKNOWN', '{}')$$,
                 '23514', 'too many OBD compatibility reports today', 'at most 20 reports per rider per day');

-- Daily caps on rider-written tables (free-tier protection). Lowered here to keep the test fast.
select tests.as_postgres();
update private.quota_limits set max_value = 1 where name in ('crashEventsPerDay', 'obdSnapshotsPerDay', 'dtcEventsPerDay');
select tests.authenticate_as(tests.id('bob'));
insert into public.crash_events (detected_at, outcome) values (now(), 'CANCELLED_BY_RIDER');
select is((tests.api_error($$insert into public.crash_events (detected_at, outcome) values (now(), 'CANCELLED_BY_RIDER')$$)) #>> '{details,limit}',
          'crashEventsPerDay', 'crash events are capped per rider per day (RATE_LIMITED)');
insert into public.obd_snapshots (captured_at, readings) values (now(), '{}');
select is((tests.api_error($$insert into public.obd_snapshots (captured_at, readings) values (now(), '{}')$$)) #>> '{details,limit}',
          'obdSnapshotsPerDay', 'OBD snapshots are capped per rider per day');

select * from finish();
rollback;
