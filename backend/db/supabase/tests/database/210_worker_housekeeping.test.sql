-- What the Worker (service_role, CONTRACTS §8-§9) does through PostgREST: raw-segment records,
-- group-ride archive upserts, the R2 delete outbox, retention purge, the size budget and flags.
begin;
set local search_path = extensions, public;
select plan(38);

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));
select tests.remember('ride', tests.uuid7('2026-10-04T01:00:00Z'));
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.id('ride')));
truncate private.r2_delete_outbox;

-- ============================================================================ ride_raw_segments
select tests.as_service_role();
select is((select count(*)::integer from public.rides where id = tests.id('ride') and user_id = tests.id('alice')), 1,
          'the Worker can check a ride is synced before completing an upload');
select lives_ok(format($$insert into public.ride_raw_segments (ride_id, segment_index, object_key, size_bytes, sha256, format_version)
                         values (%1$L, 0, 'raw/%2$s/%1$s/0000.rbr', 16777216, repeat('0f', 32), '1.0'),
                                (%1$L, 1, 'raw/%2$s/%1$s/0001.rbr', 1048576, repeat('a1', 32), '1.0')
                         on conflict (ride_id, segment_index) do update set size_bytes = excluded.size_bytes$$,
                       tests.id('ride'), tests.id('alice')),
                'the Worker upserts verified segments (PostgREST merge-duplicates)');
select throws_ok(format($$insert into public.ride_raw_segments (ride_id, segment_index, object_key, size_bytes, sha256, format_version)
                          values (%1$L, 2, 'raw/%2$s/%1$s/0002.rbr', 10, repeat('0f', 32), '1.0')$$, tests.id('ride'), tests.id('bob')),
                 '23514', null, 'a segment key must sit under the ride owner''s prefix');
select throws_ok(format($$insert into public.ride_raw_segments (ride_id, segment_index, object_key, size_bytes, sha256, format_version)
                          values (%1$L, 2, 'raw/%2$s/%1$s/0002.rbr', 10, repeat('0f', 32), '1.0')$$, tests.uuid7(), tests.id('alice')),
                 '23503', null, 'a segment for a ride that is not synced is refused (RIDE_NOT_SYNCED)');
select throws_ok(format($$insert into public.ride_raw_segments (ride_id, segment_index, object_key, size_bytes, sha256, format_version)
                          values (%1$L, 3, 'raw/%2$s/%1$s/0003.rbr', 33554433, repeat('0f', 32), '1.0')$$, tests.id('ride'), tests.id('alice')),
                 '23514', null, 'segments are at most 32 MiB');
select throws_ok('select * from public.emergency_contacts', '42501', null, 'the Worker has no grant beyond its needs');

select tests.authenticate_as(tests.id('alice'));
select results_eq($$select segment_index from public.ride_raw_segments order by 1$$, array[0::smallint, 1::smallint],
                  'the owner sees their segment records');
select throws_ok($$delete from public.ride_raw_segments$$, '42501', null, 'segment records are managed by the Worker only');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.ride_raw_segments', 'others cannot see segment records');

select tests.as_service_role();
delete from public.ride_raw_segments where ride_id = tests.id('ride') and segment_index = 1;
select tests.as_postgres();
select results_eq($$select kind, r2_key from private.r2_delete_outbox$$,
                  format($$values ('OBJECT'::text, 'raw/%s/%s/0001.rbr'::text)$$, tests.id('alice'), tests.id('ride')),
                  'removing a segment record queues its R2 object for deletion');
select throws_ok($$insert into private.r2_delete_outbox (kind, r2_key) values ('PREFIX', 'avatars/')$$, '23514', null,
                 'only keys under raw/{uuid}/ can ever be queued for deletion');

-- ============================================================================ group-ride archive
select tests.remember('group', tests.create_group_ride(tests.id('alice'), array[tests.id('bob')]));
select tests.as_service_role();
select lives_ok(format($$insert into public.group_ride_members (group_ride_id, user_id, role, join_order, joined_at, left_at)
                         values (%L, %L, 'MEMBER', 2, now(), now())
                         on conflict (group_ride_id, user_id) do update set left_at = excluded.left_at$$,
                       tests.id('group'), tests.id('bob')),
                'archive upserts members');
select lives_ok(format($$insert into public.group_ride_events (group_ride_id, sseq, kind, payload) values (%1$L, 1, 'ride_ended', '{}')
                         on conflict (group_ride_id, sseq) do nothing;
                         insert into public.group_ride_events (group_ride_id, sseq, kind, payload) values (%1$L, 1, 'ride_ended', '{}')
                         on conflict (group_ride_id, sseq) do nothing$$, tests.id('group')),
                'archive inserts events idempotently (ignore-duplicates)');
select results_eq(format($$update public.group_rides set status = 'ENDED', ended_at = now() where id = %L returning status$$, tests.id('group')),
                  array['ENDED'], 'the Worker ends the ride');
select throws_ok($$insert into public.group_ride_events (group_ride_id, sseq, kind) values (tests.id('group'), 2, 'Bad Kind')$$,
                 '23514', null, 'event kinds are snake_case identifiers');

-- ============================================================================ R2 outbox drain
select tests.as_postgres();
truncate private.r2_delete_outbox;
insert into private.r2_delete_outbox (kind, r2_key)
select 'PREFIX', 'raw/' || gen_random_uuid() || '/' from generate_series(1, 3);
select tests.as_service_role();
select is((select count(*)::integer from public.claim_r2_deletes(2)), 2, 'claim_r2_deletes hands out at most p_limit entries');
select is((select count(*)::integer from public.claim_r2_deletes(10)), 1, 'claimed entries are not handed out twice');
select is((select count(*)::integer from public.claim_r2_deletes(10)), 0, 'nothing is left to claim');
select tests.as_postgres();
update private.r2_delete_outbox set claimed_at = now() - interval '16 minutes' where id = (select min(id) from private.r2_delete_outbox);
select tests.as_service_role();
select results_eq('select attempts from public.claim_r2_deletes(10)', array[2],
                  'a claim older than 15 minutes is handed out again (crashed drain)');
select is(public.complete_r2_deletes(array(select id from private.r2_delete_outbox)), 3, 'complete_r2_deletes removes finished entries');
select is_empty('select 1 from private.r2_delete_outbox', 'the outbox is empty after the drain');
select tests.authenticate_as(tests.id('alice'));
select throws_ok('select * from public.claim_r2_deletes(1)', '42501', null, 'riders cannot touch the R2 outbox');

-- ============================================================================ retention and budget
select tests.as_postgres();
insert into public.group_ride_events (group_ride_id, sseq, kind, payload, created_at)
values (tests.id('group'), 50, 'sos', '{"lat": 12.9, "lon": 77.6}', now() - interval '400 days');
insert into private.erasure_log (subject_hash, erased_at) values (repeat('c', 64), now() - interval '366 days'), (repeat('d', 64), now());
insert into private.usage_counters (user_id, quota, day, used) values
  (tests.id('alice'), 'ridesPerDay', current_date - 30, 3), (tests.id('alice'), 'ridesPerDay', current_date, 1)
on conflict do nothing;
select tests.as_service_role();
select is(public.purge_expired(), '{"erasureLog": 1, "groupRideEvents": 1, "usageCounters": 1}'::jsonb,
          'purge_expired removes year-old events (they can hold SOS locations), erasure records and old quota counters');
select tests.as_postgres();
select results_eq('select sseq from public.group_ride_events order by 1', array[1::bigint], 'recent events are kept');

select tests.as_service_role();
select ok((public.db_budget() ->> 'databaseBytes')::bigint > 0 and (public.db_budget() ->> 'alertAtBytes')::bigint = 350 * 1024 * 1024,
          'db_budget reports the database size against the 350 MB alert level');
select tests.authenticate_as(tests.id('alice'));
select throws_ok('select public.db_budget()', '42501', null, 'db_budget is for the Worker only');

-- ============================================================================ group-ride eligibility
select tests.as_postgres();
insert into public.consents (user_id, purpose, granted, notice_version) values
  (tests.id('alice'), 'group_location_sharing', true, 'v1'),
  (tests.id('bob'), 'group_location_sharing', true, 'v1'),
  (tests.id('bob'), 'group_location_sharing', false, 'v1');
select tests.as_service_role();
select is(public.group_ride_eligibility(tests.id('alice')),
          '{"adultConfirmed": true, "groupLocationSharingConsent": true, "rawUploadConsent": true}'::jsonb,
          'the Worker sees an adult who consented to live location sharing (and raw upload) as eligible');
select is(public.group_ride_eligibility(tests.id('bob')) ->> 'groupLocationSharingConsent', 'false',
          'a withdrawn location-sharing consent makes the rider ineligible');
select tests.authenticate_as(tests.id('alice'));
select throws_ok(format('select public.group_ride_eligibility(%L)', tests.id('bob')), '42501', null,
                 'riders cannot query other riders'' eligibility');

-- ============================================================================ raw_upload consent
select tests.as_postgres();
truncate private.r2_delete_outbox;
insert into public.consents (user_id, purpose, granted, notice_version) values (tests.id('alice'), 'raw_upload', false, 'v2');
select is_empty(format('select 1 from public.ride_raw_segments where ride_id = %L', tests.id('ride')),
                'withdrawing raw_upload consent deletes the rider''s raw segment records');
select results_eq($$select kind, r2_key from private.r2_delete_outbox order by kind, r2_key$$,
                  format($$values ('OBJECT'::text, 'raw/%1$s/%2$s/0000.rbr'::text), ('PREFIX', 'raw/%1$s/')$$, tests.id('alice'), tests.id('ride')),
                  'and queues the objects and the rider''s whole prefix for deletion from R2');
select tests.as_service_role();
select is(public.group_ride_eligibility(tests.id('alice')) ->> 'rawUploadConsent', 'false',
          'the Worker can see the withdrawal before presigning an upload');
select lives_ok(format($$insert into public.ride_raw_segments (ride_id, segment_index, object_key, size_bytes, sha256, format_version)
                         values (%1$L, 5, 'raw/%2$s/%1$s/0005.rbr', 100, repeat('0f', 32), '1.0')$$, tests.id('ride'), tests.id('alice')),
                'a segment uploaded without consent does not make the Worker''s upsert fail');
select tests.as_postgres();
select is_empty(format('select 1 from public.ride_raw_segments where ride_id = %L', tests.id('ride')),
                'but it is not recorded');
select is((select count(*)::integer from private.r2_delete_outbox where r2_key = 'raw/' || tests.id('alice') || '/' || tests.id('ride') || '/0005.rbr'), 1,
          'and its object is queued for deletion instead of being orphaned in R2');

-- ============================================================================ feature flags
select tests.as_service_role();
select results_eq($$update public.feature_flags set enabled = true where key = 'crash_detection' returning enabled$$, array[true],
                  'the service role flips a flag');
select throws_ok($$update public.feature_flags set rollout = '{"userIds": ["5eed0000-0000-4000-8000-000000000001"]}' where key = 'sentry'$$,
                 '23514', null, 'flag rollouts are public, so they can never list user ids');
select tests.authenticate_as(tests.id('alice'));
select throws_ok($$update public.feature_flags set enabled = true where key = 'obd_bike_health'$$, '42501', null,
                 'riders cannot change flags');

select * from finish();
rollback;
