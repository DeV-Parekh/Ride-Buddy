-- Account erasure (DPDP §8(7), §12; CONTRACTS §8 DELETE /v1/me ends by deleting the auth user).
-- Deleting auth.users removes everything the rider owns, scrubs them from shared group history,
-- keeps other riders' history intact and queues their raw files in R2 for deletion.
begin;
set local search_path = extensions, public;
select plan(20);

-- Every text/jsonb/uuid column in public and private whose value contains p_id. The R2 outbox is
-- excluded: it must hold raw/{userId}/ until the Worker has purged R2, then it is emptied.
create function tests.columns_mentioning(p_id uuid) returns text[]
language sql stable as $$
  select coalesce(array_agg(format('%s.%s', c.oid::regclass, a.attname) order by 1), '{}')
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
   where n.nspname in ('public', 'private') and c.relkind = 'r'
     and a.atttypid in ('text'::regtype, 'jsonb'::regtype, 'uuid'::regtype)
     and c.oid <> 'private.r2_delete_outbox'::regclass
     and tests.count_like(c.oid::regclass, a.attname, p_id::text) > 0
$$;

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));

-- Alice owns one of everything; Bob rides with her.
insert into public.bikes (user_id, make, model) values (tests.id('alice'), 'Royal Enfield', 'Guerrilla 450') returning tests.remember('bike', id);
insert into public.consents (user_id, purpose, granted, notice_version) values (tests.id('alice'), 'raw_upload', true, 'v1');
insert into public.privacy_zones (user_id, center) values (tests.id('alice'), 'SRID=4326;POINT(77.6 12.98)');
insert into public.emergency_contacts (user_id, name, phone_e164) values (tests.id('alice'), 'Mum', '+919845012345');
insert into public.devices (user_id, install_id, platform, push_token) values (tests.id('alice'), gen_random_uuid(), 'android', 'tok-alice');
select tests.remember('group', tests.create_group_ride(tests.id('alice'), array[tests.id('bob')]));
insert into public.group_ride_events (group_ride_id, sseq, kind, actor_user_id, subject_user_id, payload) values
  (tests.id('group'), 1, 'member_joined', null, tests.id('alice'), jsonb_build_object('userId', tests.id('alice'))),
  (tests.id('group'), 2, 'stop_requested', tests.id('alice'), null, jsonb_build_object('alertId', gen_random_uuid(), 'by', tests.id('alice'))),
  (tests.id('group'), 3, 'stop_requested', tests.id('bob'), null, jsonb_build_object('alertId', gen_random_uuid(), 'by', tests.id('bob'),
                                                                          'ackedBy', jsonb_build_array(tests.id('alice'))));
select tests.remember('ride', tests.uuid7('2026-10-04T01:00:00Z'));
select tests.remember('bob_ride', tests.uuid7('2026-10-04T01:00:01Z'));
select tests.submit_ride_as(tests.id('alice'), tests.ride_payload(tests.id('ride'), jsonb_build_object('groupRideId', tests.id('group'), 'bikeId', tests.id('bike'))));
select tests.submit_ride_as(tests.id('bob'), tests.ride_payload(tests.id('bob_ride'), jsonb_build_object('groupRideId', tests.id('group'))));
insert into public.ride_raw_segments (ride_id, segment_index, object_key, size_bytes, sha256, format_version)
values (tests.id('ride'), 0, 'raw/' || tests.id('alice') || '/' || tests.id('ride') || '/0000.rbr', 1000, repeat('a', 64), '1.0');
insert into public.crash_events (user_id, ride_id, detected_at, outcome) values (tests.id('alice'), tests.id('ride'), now(), 'SOS_SENT');
insert into public.obd_snapshots (user_id, bike_id, captured_at, readings) values (tests.id('alice'), tests.id('bike'), now(), '{}');
insert into public.dtc_events (user_id, bike_id, code, status, first_seen_at, last_seen_at) values (tests.id('alice'), tests.id('bike'), 'P0117', 'ACTIVE', now(), now());
insert into public.obd_compat_reports (user_id, make, model, connector, elm_protocol, supported_pids)
values (tests.id('alice'), 'Royal Enfield', 'Guerrilla 450', 'OBD2_16PIN', 'ISO_15765_4_CAN_11_500', '{12,13}');
select tests.authenticate_as(tests.id('alice'));
select tests.remember('crew', (public.create_crew('Weekend Riders') ->> 'crewId')::uuid);
select tests.as_postgres();
insert into public.crew_members (crew_id, user_id, role) values (tests.id('crew'), tests.id('bob'), 'MEMBER');
select tests.authenticate_as(tests.id('bob'));
select public.upsert_style_profile(jsonb_set(jsonb_set(tests.ride_payload(tests.id('bob_ride')) -> 'style', '{scope}', '"ALL_TIME"'), '{rideId}', 'null'));
select tests.as_postgres();
create temp table bob_before on commit drop as
  select (select count(*) from public.rides where user_id = tests.id('bob')) as rides,
         (select count(*) from public.riding_style_profiles where user_id = tests.id('bob')) as styles,
         (select count(*) from public.consents where user_id = tests.id('bob')) as consents;
truncate private.r2_delete_outbox;

-- ============================================================================ erase
select cmp_ok(cardinality(tests.columns_mentioning(tests.id('alice'))), '>=', 20,
              'before erasure the scan finds the rider in many columns (the scan below is not vacuous)');
select lives_ok($$delete from auth.users where id = tests.id('alice')$$, 'deleting the auth user (Admin API) succeeds');

-- Every column that references auth.users, found from the catalog so new tables are covered.
select is(
  array(select format('%s.%s', k.conrelid::regclass, a.attname)
          from pg_constraint k
          join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
         where k.contype = 'f' and k.confrelid = 'auth.users'::regclass
           and tests.count_where(k.conrelid::regclass, a.attname, tests.id('alice')) > 0
         order by 1),
  '{}'::text[], 'no column that references auth.users still points at the erased rider');
select is(tests.columns_mentioning(tests.id('alice')), '{}'::text[],
          'the erased rider''s id appears in no text, json or uuid column anywhere (ids inside event payloads included)');
select results_eq(
  $$select (select count(*) from public.rides where id = tests.id('ride'))::integer,
           (select count(*) from public.ride_corners where ride_id = tests.id('ride'))::integer,
           (select count(*) from public.ride_raw_segments where ride_id = tests.id('ride'))::integer,
           (select count(*) from public.riding_style_profiles where ride_id = tests.id('ride'))::integer$$,
  $$values (0, 0, 0, 0)$$, 'the rider''s rides, corners, raw segment records and style profiles are gone');

-- Shared history survives for the other riders.
select results_eq($$select created_by, status from public.group_rides where id = tests.id('group')$$,
                  $$values (null::uuid, 'ACTIVE'::text)$$, 'the group ride survives, without its creator');
select results_eq($$select user_id, join_order from public.group_ride_members where group_ride_id = tests.id('group')$$,
                  $$values (tests.id('bob'), 2)$$, 'the other member keeps their membership');
select results_eq($$select sseq, actor_user_id from public.group_ride_events where group_ride_id = tests.id('group') order by sseq$$,
                  $$values (2::bigint, null::uuid), (3::bigint, tests.id('bob'))$$,
                  'events about the rider are deleted, events by them are anonymised, others are kept');
select results_eq($$select group_ride_id from public.rides where id = tests.id('bob_ride')$$, array[tests.id('group')],
                  'the other member''s ride stays linked to the group ride');
select results_eq(
  $$select (select count(*) from public.rides where user_id = tests.id('bob'))::bigint,
           (select count(*) from public.riding_style_profiles where user_id = tests.id('bob'))::bigint,
           (select count(*) from public.consents where user_id = tests.id('bob'))::bigint$$,
  $$select rides, styles, consents from bob_before$$, 'the other rider''s own data is untouched');
select results_eq($$select user_id, role from public.crew_members where crew_id = tests.id('crew')$$,
                  $$values (tests.id('bob'), 'OWNER'::text)$$, 'the crew survives and its remaining member becomes OWNER');
select results_eq($$select user_id, model from public.obd_compat_reports$$, $$values (null::uuid, 'Guerrilla 450'::text)$$,
                  'OBD compatibility reports survive as anonymous knowledge');

select tests.authenticate_as(tests.id('bob'));
select results_eq(format('select user_id from public.get_group_style_cards(%L)', tests.id('group')), array[tests.id('bob')],
                  'the group''s style cards no longer include the erased rider');
select tests.as_postgres();

-- R2 and the erasure record.
select results_eq(
  $$select kind, r2_key from private.r2_delete_outbox order by r2_key$$,
  format($$values ('PREFIX'::text, 'raw/%1$s/'::text), ('PREFIX', 'raw/%1$s/%2$s/'), ('OBJECT', 'raw/%1$s/%2$s/0000.rbr')$$,
         tests.id('alice'), tests.id('ride')),
  'the rider''s raw files in R2 are queued for deletion (account prefix, ride prefix, segment)');
select results_eq(
  $$select subject_hash, inventory from private.erasure_log$$,
  $$select private.erasure_subject_hash(tests.id('alice')),
           '{"rides": 1, "rawSegments": 1, "groupRides": 1, "crews": 1}'::jsonb$$,
  'a pseudonymous erasure record is kept (keyed hash of the id and counts only)');
select isnt((select subject_hash from private.erasure_log), encode(sha256(convert_to(tests.id('alice')::text, 'UTF8')), 'hex'),
            'the subject hash is keyed: someone holding only the user id cannot link the record to it');
select is_empty($$select 1 from private.signup_allowlist where email like tests.id('alice')::text || '%'$$,
                'the beta invitation (e-mail address) is erased too');
select ok((select bool_and(e.erased_at > now() - interval '1 minute') from private.erasure_log e), 'the erasure record is timestamped');

-- Deleting a rider who owns nothing shared also works (no group, no crew).
select tests.remember('carol', tests.create_user('Carol'));
select lives_ok($$delete from auth.users where id = tests.id('carol')$$, 'erasing a rider with no data succeeds');
select is((select count(*)::integer from public.profiles where id = tests.id('carol')), 0, 'their profile is gone');

select * from finish();
rollback;
