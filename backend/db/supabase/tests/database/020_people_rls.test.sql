-- RLS and constraints for the owner-only "people" tables: profiles, bikes, consents,
-- privacy_zones, emergency_contacts, devices. Pattern per table: anon denied by grants (42501),
-- owner's writes proved by reading them back, stranger's statements filtered to nothing with the
-- target row proved intact afterwards.
begin;
set local search_path = extensions, public;
select plan(48);

select tests.remember('alice', tests.create_user('Alice'));
select tests.remember('bob', tests.create_user('Bob'));
select tests.remember('carol', tests.create_user('Carol'));
update auth.users set raw_user_meta_data = '{}' where id = tests.id('carol');

-- ============================================================================ profiles
select is((select display_name from public.profiles where id = tests.id('alice')), 'Alice',
          'sign-up trigger creates the profile from the Google full_name');
select tests.remember('dave', tests.create_user('  '));
select is((select display_name from public.profiles where id = tests.id('dave')), 'Rider',
          'a blank Google name falls back to "Rider"');
select isnt((select adult_confirmed_at from public.profiles where id = tests.id('alice')), null,
            'confirming 18+ records when it was confirmed');

select tests.authenticate_as(tests.id('alice'));
select results_eq('select id from public.profiles', array[tests.id('alice')], 'a rider sees only their own profile');
select results_eq(
  $$update public.profiles set display_name = 'Alice R', units_pref = 'imperial' where id = tests.id('alice') returning display_name, units_pref$$,
  $$values ('Alice R'::text, 'imperial'::text)$$, 'the owner updates their profile');
select throws_ok(
  $$update public.profiles set adult_confirmed_at = now() - interval '10 years' where id = tests.id('alice')$$,
  '42501', null, 'adult_confirmed_at cannot be written by clients');
select throws_ok(
  $$insert into public.profiles (id, display_name) values (tests.id('alice'), 'x')$$,
  '42501', null, 'profiles are created only by the sign-up trigger');

select tests.authenticate_as(tests.id('bob'));
select is_empty($$select 1 from public.profiles where id = tests.id('alice')$$, 'a stranger cannot read another profile');
select is_empty($$update public.profiles set display_name = 'pwned' where id = tests.id('alice') returning 1$$,
                'a stranger''s update of another profile touches nothing');
select tests.as_postgres();
select is((select display_name from public.profiles where id = tests.id('alice')), 'Alice R', 'the profile is intact');

select tests.as_anon();
select throws_ok('select * from public.profiles', '42501', null, 'anon cannot read profiles');

-- ============================================================================ bikes
select tests.authenticate_as(tests.id('alice'));
with x as (
  insert into public.bikes (make, model, year, variant, is_default)
  values ('Royal Enfield', 'Guerrilla 450', 2026, 'Flash', true) returning id)
select tests.remember('bike1', id) from x;
select results_eq(
  $$select user_id, make, model, is_default from public.bikes$$,
  $$values (tests.id('alice'), 'Royal Enfield'::text, 'Guerrilla 450'::text, true)$$,
  'the owner adds a bike; user_id defaults to the caller');
select throws_ok(
  $$insert into public.bikes (user_id, make, model) values (tests.id('bob'), 'Honda', 'CB350')$$,
  '42501', null, 'a bike cannot be created for someone else (no user_id grant)');
insert into public.bikes (make, model, is_default) values ('Bajaj', 'Pulsar NS200', true);
select results_eq(
  $$select model, is_default from public.bikes order by model$$,
  $$values ('Guerrilla 450'::text, false), ('Pulsar NS200'::text, true)$$,
  'making another bike the default clears the previous default');
select throws_ok(
  $$insert into public.bikes (make, model, year) values ('Old', 'Bike', 1900)$$,
  '23514', null, 'bike year must be plausible');
select throws_ok(
  $$update public.bikes set obd_profile = '[1,2]' where id = tests.id('bike1')$$,
  '23514', null, 'obd_profile must be a JSON object');

select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.bikes', 'a stranger sees none of the bikes');
select is_empty($$update public.bikes set model = 'x' where id = tests.id('bike1') returning 1$$,
                'a stranger cannot update another rider''s bike');
select is_empty($$delete from public.bikes where id = tests.id('bike1') returning 1$$,
                'a stranger cannot delete another rider''s bike');
select tests.as_postgres();
select is((select model from public.bikes where id = tests.id('bike1')), 'Guerrilla 450', 'the bike is intact');

-- ============================================================================ consents
select tests.authenticate_as(tests.id('alice'));
insert into public.consents (purpose, granted, notice_version, notice_sha256)
values ('raw_upload', true, '2026-10', repeat('ab', 32));
insert into public.consents (purpose, granted, notice_version) values ('raw_upload', false, '2026-10');
select results_eq(
  $$select purpose, granted from public.my_consents_current order by purpose$$,
  $$values ('raw_upload'::text, false), ('ride_recording'::text, true)$$,
  'my_consents_current shows the latest decision per purpose (withdrawal wins)');
select throws_ok($$update public.consents set granted = true$$, '42501', null, 'clients cannot update consents');
select throws_ok($$delete from public.consents$$, '42501', null, 'clients cannot delete consents');
select throws_ok(
  $$insert into public.consents (purpose, granted, notice_version) values ('marketing', true, 'v1')$$,
  '23514', null, 'only the five DPDP purposes exist');
select tests.as_service_role();
select throws_ok($$update public.consents set granted = true$$, '42501', null, 'the Worker cannot rewrite consents');
select tests.as_postgres();
select throws_ok($$update public.consents set granted = true where user_id = tests.id('alice')$$,
                 '42501', 'consents are append-only; insert a new row to change a consent',
                 'even the table owner cannot rewrite the consent log (trigger)');
select tests.authenticate_as(tests.id('bob'));
select results_eq($$select count(*)::integer from public.consents$$, array[1], 'a stranger sees only their own consents');

-- ============================================================================ privacy_zones
select tests.authenticate_as(tests.id('alice'));
with x as (
  insert into public.privacy_zones (label, center, radius_m)
  values ('Home', 'SRID=4326;POINT(77.6 12.98)', 200) returning id)
select tests.remember('zone1', id) from x;
select ok(
  (select extensions.st_distance(center, mask_center) + radius_m <= mask_radius_m
          and mask_radius_m between radius_m * 1.25 and radius_m * 1.75
     from public.privacy_zones where id = tests.id('zone1')),
  'the mask circle contains the true zone and adds 25-75 % of the radius');
select ok(
  (select not extensions.st_equals(center::extensions.geometry, mask_center::extensions.geometry)
     from public.privacy_zones where id = tests.id('zone1')),
  'the mask is centred away from the true centre');
select throws_ok(
  $$update public.privacy_zones set mask_center = center where id = tests.id('zone1')$$,
  '42501', null, 'clients cannot choose the mask');
select set_config('tests.mask_wkt', (select extensions.st_astext(mask_center) from public.privacy_zones where id = tests.id('zone1')), true);
update public.privacy_zones set label = 'Home sweet home' where id = tests.id('zone1');
select is((select extensions.st_astext(mask_center) from public.privacy_zones where id = tests.id('zone1')),
          current_setting('tests.mask_wkt'), 'renaming a zone keeps its mask (no re-randomisation to average out)');
update public.privacy_zones set center = 'SRID=4326;POINT(77.61 12.99)' where id = tests.id('zone1');
select ok(
  (select extensions.st_distance(center, mask_center) + radius_m <= mask_radius_m
     from public.privacy_zones where id = tests.id('zone1')),
  'moving a zone redraws a mask that contains the new circle');
select throws_ok(
  $$insert into public.privacy_zones (center, radius_m) values ('SRID=4326;POINT(77.6 12.98)', 49)$$,
  '23514', null, 'zone radius is at least 50 m');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.privacy_zones', 'a stranger cannot see another rider''s zones');
select is_empty($$delete from public.privacy_zones where id = tests.id('zone1') returning 1$$,
                'a stranger cannot delete another rider''s zone');

-- ============================================================================ emergency_contacts
select tests.authenticate_as(tests.id('alice'));
select throws_ok(
  $$insert into public.emergency_contacts (name, phone_e164) values ('Mum', '98450 12345')$$,
  '23514', null, 'phone numbers must be E.164');
insert into public.emergency_contacts (name, phone_e164, relation)
select 'Contact ' || i, '+9198450123' || lpad(i::text, 2, '0'), 'friend' from generate_series(1, 5) i;
select throws_ok(
  $$insert into public.emergency_contacts (name, phone_e164) values ('Sixth', '+919845099999')$$,
  '23514', 'at most 5 emergency contacts per user', 'at most 5 emergency contacts');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.emergency_contacts', 'a stranger cannot read emergency contacts');
select tests.as_service_role();
select throws_ok('select * from public.emergency_contacts', '42501', null,
                 'even the Worker has no access to emergency contacts');

-- ============================================================================ devices
select tests.authenticate_as(tests.id('alice'));
select tests.remember('install1', gen_random_uuid());
select isnt(public.register_device(tests.id('install1'), 'android', 'POCO X5 Pro', '0.2.0', 'token-A'), null,
            'register_device returns the device id');
select results_eq($$select install_id, push_token from public.devices$$,
                  $$values (tests.id('install1'), 'token-A'::text)$$, 'the owner sees their device and push token');
select throws_ok(
  $$insert into public.devices (user_id, install_id, platform) values (tests.id('alice'), gen_random_uuid(), 'android')$$,
  '42501', null, 'devices are registered only through register_device');
select tests.authenticate_as(tests.id('bob'));
select is_empty('select 1 from public.devices', 'a stranger cannot see another rider''s push token');
select lives_ok($$select public.register_device(tests.id('install1'), 'android', 'POCO X5 Pro', '0.2.0', 'token-A')$$,
                'the same phone signs in to another account');
select tests.as_postgres();
select results_eq($$select user_id from public.devices where push_token = 'token-A'$$, array[tests.id('bob')],
                  'the install moved accounts: the previous owner no longer gets this phone''s pushes');
select tests.as_service_role();
select results_eq($$select count(*)::integer from public.devices where push_token = 'token-A'$$, array[1],
                  'the Worker can read push tokens');

-- ============================================================================ anonymous sign-ins
select tests.authenticate_as_anonymous(tests.id('carol'));
select throws_ok($$insert into public.bikes (make, model) values ('Hero', 'Splendor')$$, '42501', null,
                 'an anonymous sign-in cannot write (restrictive policy)');
select is_empty('select 1 from public.profiles', 'an anonymous sign-in reads nothing');

select * from finish();
rollback;
