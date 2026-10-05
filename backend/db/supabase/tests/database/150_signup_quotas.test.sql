-- Free-tier protection (db.md §1.7): the closed-beta sign-up gate and the per-rider row quotas on
-- tables riders write directly. Ride, zone and OBD quotas are tested with their features.
begin;
set local search_path = extensions, public;
select plan(12);

-- ============================================================================ sign-up gate
select is((select value from private.app_settings where key = 'signup_mode'), 'allowlist',
          'sign-up is invite-only by default (the beta)');
select throws_ok(
  $$insert into auth.users (id, email, raw_user_meta_data) values (gen_random_uuid(), 'stranger@gmail.com', '{"full_name": "S"}')$$,
  '42501', 'sign-up is by invitation during the beta',
  'a Google account that is not on the allowlist cannot sign up (Supabase Auth reports a database error)');
insert into private.signup_allowlist (email, note) values ('invited.rider@gmail.com', 'beta wave 1');
select lives_ok(
  $$insert into auth.users (id, email, raw_user_meta_data) values ('0000f000-0000-4000-8000-000000000001', ' Invited.Rider@Gmail.com', '{"full_name": "Invited"}')$$,
  'an allow-listed address signs up (case and surrounding spaces do not matter)');
select is((select display_name from public.profiles where id = '0000f000-0000-4000-8000-000000000001'), 'Invited',
          'and gets a profile');
select throws_ok($$insert into private.signup_allowlist (email) values ('Mixed@Case.com')$$, '23514', null,
                 'allowlist entries are stored lower-case');
update private.app_settings set value = 'open' where key = 'signup_mode';
select lives_ok(
  $$insert into auth.users (id, email, raw_user_meta_data) values (gen_random_uuid(), 'anyone@gmail.com', '{}')$$,
  'an operator can open sign-up');
update private.app_settings set value = 'allowlist' where key = 'signup_mode';

-- ============================================================================ row quotas
select tests.remember('alice', tests.create_user('Alice'));
select tests.authenticate_as(tests.id('alice'));
insert into public.bikes (make, model) select 'Bajaj', 'Pulsar ' || i from generate_series(1, 20) i;
select throws_ok($$insert into public.bikes (make, model) values ('Bajaj', 'One too many')$$, '23514', null,
                 'at most 20 bikes per rider');

-- Consents are append-only (never deleted), so their growth is capped per day instead.
insert into public.consents (purpose, granted, notice_version)
select 'crash_reporting', i % 2 = 0, 'v1' from generate_series(1, 97) i;
select is((select count(*)::integer from public.consents), 100, 'a rider can record 100 consent decisions in a day');
select is((tests.api_error($$insert into public.consents (purpose, granted, notice_version) values ('crash_reporting', true, 'v1')$$)) - 'message' - 'hint',
          '{"code": "RATE_LIMITED", "details": {"max": 100, "limit": "consentsPerDay", "retryAfterS": 86400}, "httpStatus": 429}',
          'the 101st in 24 h is RATE_LIMITED (HTTP 429)');

-- The limits are data, so an operator can tune them without a migration; nobody else can.
select throws_ok('select * from private.quota_limits', '42501', null, 'riders cannot read or change the quotas');
select tests.as_service_role();
select throws_ok('select * from private.quota_limits', '42501', null, 'neither can the Worker');
select tests.as_postgres();
select is((select count(*)::integer from private.quota_limits where max_value > 0), 12, 'twelve quotas are configured');

select * from finish();
rollback;
