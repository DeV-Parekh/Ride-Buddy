# Research: database schema (Supabase Postgres + PostGIS, migrations, RLS)

Researcher note, 2026-10-05. Scope: `/backend/db`. Read together with [ARCHITECTURE.md](../ARCHITECTURE.md) §5–§7 and [CONTRACTS.md](../CONTRACTS.md) §5, §8–§12.

## How the facts were checked

- `supabase.com`, `postgis.net`, `postgresql.org`, `dpdpa.com`, `meity.gov.in`, `indiacode.nic.in` and `prsindia.org` are **blocked by the proxy**. GitHub is reachable, so I read the primary sources from their repositories:
  - **Supabase docs**: `github.com/supabase/supabase`, `apps/docs/content/guides/**` and `apps/docs/spec/cli_v1_*.yaml`, commit `521881a` (2026-10-05). The links below are the public docs URLs for the same pages.
  - **Supabase Postgres image**: `github.com/supabase/postgres` @ `e609021` (2026-10-02), including `nix/ext/versions.json` and `ansible/vars.yml`.
  - **Supabase Auth helper SQL**: `github.com/supabase/auth` @ `ce9a8ee`, `migrations/20220224000811_update_auth_functions.up.sql` and `20220531120530_add_auth_jwt_function.up.sql`.
  - **Supabase lints**: `github.com/supabase/splinter` @ `fccca4b`.
  - **PostGIS reference**: `github.com/postgis/postgis` `doc/*.xml` @ `8d3ea73`.
  - **PostgREST error mapping**: `github.com/PostgREST/postgrest` `docs/references/errors.rst` (main).
- **DPDP Act and Rules**: the official texts are blocked, so the wording comes **only from search-result snippets** of secondary sites. Those facts are marked **(snippet)**. A lawyer should confirm them before launch.
- **PostgreSQL core docs** are blocked. PostgreSQL claims below are either **measured on this machine** (marked **measured**) or are well-known behaviour marked **(from knowledge, not fetched)**.
- **Machine change, reported:** `apt-get update && apt-get install postgresql-16-postgis-3 postgresql-16-pgtap` **succeeded** on this machine. It installed PostGIS 3.4.2 (GEOS 3.12.1, PROJ 9.4.0), pgTAP 1.3.2 and `pg_prove`. ARCHITECTURE §7 and the architect note say PostGIS is not installed; that is now out of date. The first `apt-get install`, run without `apt-get update`, failed with 404s. A fresh container needs both commands again (see §4.1).
- All experiments ran in a throwaway cluster: `initdb` in `/tmp/rbdb.*`, port 55432, run as the `postgres` user. Nothing in the repo was touched except this file.

---

## 1. Recommended approach

### 1.1 Platform facts the design relies on

| Fact | Value | Source |
|---|---|---|
| Supabase Postgres version for new projects | **17** (image `17.11.0.003`; 15 is still built) | supabase/postgres `ansible/vars.yml` |
| PostGIS on Supabase PG17 | **3.3.7**. Locally we have 3.4.2, so use only functions available in 3.3. Everything used below is from ≤ 2.5. | supabase/postgres `nix/ext/versions.json` |
| pgTAP on Supabase | 1.3.3 (local: 1.3.2) | same |
| pg_cron, pg_jsonschema | Available on Supabase (1.6.4, 0.3.3). **Not available locally.** | same |
| TimescaleDB | **Deprecated on PG17** projects | [timescaledb guide](https://supabase.com/docs/guides/database/extensions/timescaledb) |
| Free plan DB limit | Read-only mode when **database size > 500 MB** (SQLSTATE 25006). Disk is 1 GB. New projects start at **~40–60 MB**. The org fair-use check uses the *average* daily size over the billing period. | [database size](https://supabase.com/docs/guides/platform/database-size) |
| Free plan egress | 5 GB | [egress usage](https://supabase.com/docs/guides/platform/manage-your-usage/egress) |
| Free plan pausing | Paused after **7 days of low activity**. Restorable for 1 year. | [project pausing](https://supabase.com/docs/guides/platform/free-project-pausing) |
| Free plan backups | **None.** Supabase recommends `supabase db dump` off-site. | [backups](https://supabase.com/docs/guides/platform/backups) |
| Default grants | Tables in `public` get S/I/U/D for `anon`, `authenticated` and `service_role`, and functions get EXECUTE. Supabase is moving to opt-in grants. | [securing your API](https://supabase.com/docs/guides/api/securing-your-api) |
| `auth.uid()` | `coalesce(nullif(current_setting('request.jwt.claim.sub',true),''), (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'))::uuid`. It is `stable` and marked "Deprecated, use `auth.jwt()->>'sub'`", but it is still what the docs use. | supabase/auth migrations |
| Roles | `anon` and `authenticated` are `nologin noinherit`. `service_role` is `nologin noinherit bypassrls`. | supabase/postgres `00000000000000-initial-schema.sql` |
| Secret key and RLS | A secret key bypasses RLS **only when the request carries no user access token** | [RLS guide](https://supabase.com/docs/guides/database/postgres/row-level-security) |
| Deleting a user | `auth.admin.deleteUser()` removes the `auth.users` row, cascades to sessions, and invalidates refresh tokens. **Access JWTs stay valid until `exp`.** It fails if the user owns Supabase Storage objects. | [managing user data](https://supabase.com/docs/guides/auth/managing-user-data) |
| CLI project layout | `supabase/config.toml`, `supabase/migrations/<timestamp>_<name>.sql`, `supabase/seed.sql`, `supabase/tests/**.sql` (pgTAP, run by `supabase test db`, each file in its own transaction). `--workdir` / `SUPABASE_WORKDIR` selects the project dir. `config.toml` `db.major_version` must equal the remote major. | [migrations](https://supabase.com/docs/guides/local-development/database-migrations), CLI spec |
| PostgREST SQLSTATE → HTTP | `42501` → 403 (authenticated) / 401. `23505`/`23503` → 409. `P0001` → 400. `25006` → 405. `42P17` → 500. Other → 400. `PTxyz` → HTTP xyz. `PGRST` with a JSON message/detail gives full control. | PostgREST errors.rst |

### 1.2 Repository layout

The Supabase CLI expects a `supabase/` folder under its workdir, so keep that shape inside our assigned directory. The local test harness lives beside it and never ships to the real project.

```
backend/db/
  supabase/
    config.toml                     db.major_version = 17; auth.enable_anonymous_sign_ins = false;
                                    api.schemas = ["public"]  (private schema NOT exposed)
    migrations/
      20261005000100_extensions_schemas_privileges.sql
      20261005000200_profiles_bikes_consents_privacy.sql
      20261005000300_rides_corners_style_raw.sql
      20261005000400_group_rides.sql
      20261005000500_safety_obd.sql
      20261005000600_feature_flags.sql          (default rows are config, so they live in the migration)
      20261005000700_rpc.sql
    seed.sql                        dev-only sample users/rides (never applied to prod by db push)
    tests/database/
      000_setup.test.sql            plan(1) sanity + helper fns (tests.as_user(uuid), tests.as_anon())
      010_rls_enabled_everywhere.test.sql
      020_<table>_rls.test.sql      one per table: anon / owner / co-member / stranger x S/I/U/D
      100_submit_ride.test.sql      validation, idempotency, hijack, privacy trimming
      110_group_style_cards.test.sql
      200_account_deletion.test.sql cascade + set-null behaviour
      300_budget.test.sql           bytes-per-ride regression guard
  harness/
    00_supabase_shim.sql            roles, auth schema, auth.users(is_anonymous), auth.uid/jwt/role
    run-tests.sh                    temp cluster -> shim -> migrations -> pg_prove -> splinter
```

- **Do every table's grants and RLS in the same migration as the table**, as Supabase recommends.
- **The first migration MUST revoke the default privileges explicitly.** It must not rely on the project default, which is changing:
  ```sql
  alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
  alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated, service_role, public;
  alter default privileges for role postgres in schema public revoke usage, select on sequences from anon, authenticated, service_role;
  create schema if not exists extensions; create extension if not exists postgis with schema extensions;
  create schema if not exists private;  -- not exposed; helper + SECURITY DEFINER impl functions
  revoke all on schema private from public; grant usage on schema private to authenticated, service_role;
  ```
- **Every function needs an explicit `revoke execute ... from public`.** Postgres grants EXECUTE to `PUBLIC` on every new function (from knowledge, not fetched). That PUBLIC grant is separate from the Supabase default privileges.
- **The Worker uses `service_role`, so it needs explicit grants too.** With default privileges revoked, grant `service_role` exactly what CONTRACTS §9 lists:
  - `group_rides`, `group_ride_members`, `group_ride_events`: S/I/U/D
  - `ride_raw_segments`: S/I/U/D
  - `rides`: S, for the `RIDE_NOT_SYNCED` check
  - `feature_flags`: S/I/U

### 1.3 RLS patterns (normative for this repo)

Measured on this machine (PG16, 200,050 rows, 50 owned by the caller, `explain analyze select count(*)`):

| Policy | Execution time |
|---|---|
| `using (auth.uid() = user_id)` | **158.8 ms** (function evaluated per row) |
| `using ((select auth.uid()) = user_id)` | **8.7 ms** (InitPlan, evaluated once) |
| wrapped + `btree(user_id)` | **0.42 ms** (index-only scan) |

The rules:

1. **Enable RLS on every table in `public`**, then `revoke all ... from anon, authenticated` and grant back only what the app uses. A table with RLS enabled and no policy is fully closed. That is correct for write paths owned by the Worker.
2. **Write one policy per operation**, always `to authenticated` (or `anon`), with `(select auth.uid())` wrapped. Never use `for all`. An UPDATE also needs a SELECT policy.
3. **Index the leading column of every policy filter and every FK.** A composite PK `(group_ride_id, user_id)` does **not** index `user_id`, so add a separate one. Postgres does not index referencing FK columns automatically (from knowledge). Without those indexes, the account-deletion cascade scans every child table.
4. **Membership checks go through a `private` SECURITY DEFINER helper** with `set search_path = ''`, `stable`, and `revoke execute from public`. Otherwise `group_ride_members` policies that read `group_ride_members` hit `42P17` infinite recursion:
   ```sql
   create function private.my_group_ride_ids() returns setof uuid
     language sql stable security definer set search_path = '' as
   $$ select group_ride_id from public.group_ride_members where user_id = (select auth.uid()) $$;
   create policy grm_select_comembers on public.group_ride_members for select to authenticated
     using (group_ride_id in (select private.my_group_ride_ids()));
   ```
   **Measured:** a member sees both co-members, a stranger sees nothing, and there is no recursion (prototype pgTAP run, §4.3).
5. **Anonymous users.** Set `auth.enable_anonymous_sign_ins = false` in `config.toml`. As defense in depth, add one `as restrictive` policy per writable table: `with check ((select (auth.jwt()->>'is_anonymous')::boolean) is not true)`. The Worker already rejects anonymous JWTs (CONTRACTS §9).
6. **SECURITY DEFINER never in the exposed schema.** The Supabase docs say: "Never create one in a schema listed under Exposed schemas". Splinter lint 0029 flags it, as confirmed by running splinter locally. So every RPC that needs elevated rights is a thin `public` **SECURITY INVOKER** wrapper that calls a `private` SECURITY DEFINER implementation. `authenticated` gets EXECUTE on both and USAGE on `private`. `private` is not in `api.schemas`, so it cannot be called directly over REST.
7. **Views** use `with (security_invoker = true)` (PG15+), or they bypass RLS.
8. **Clients filter explicitly** (`.eq('user_id', uid)`) even though RLS already filters. Supabase advises this so the planner sees the predicate. Clients also select explicit columns, never `summary`/`route` in list views, to protect the 5 GB egress budget.

Policy matrix (refines CONTRACTS §10; "Worker" = `service_role`):

| Table | anon | owner (authenticated) | co-member | Worker |
|---|---|---|---|---|
| profiles | — | S, U (own row). Insert is done by a trigger. | none directly. Names come via RPCs (see §1.6). | S |
| bikes, privacy_zones, emergency_contacts, devices | — | S/I/U/D own | — | devices: S (push tokens) |
| consents | — | S, I own. **No U/D grant.** A trigger blocks UPDATE for every role. | — | — |
| rides | — | S, D own. **No I/U grant: writes only via `submit_ride`.** | — (only via `get_group_style_cards`) | S |
| ride_corners, riding_style_profiles | — | S, D own (via parent ride / user_id) | — | — |
| ride_raw_segments | — | S own | — | S/I/U/D |
| group_rides, group_ride_members, group_ride_events | — | S where member (helper) | S where member | S/I/U/D |
| crash_events, obd_snapshots, dtc_events | — | S/I/U/D own | — | — |
| feature_flags | S | S | S | S/I/U |

### 1.4 Table modelling decisions (types and indexes are the DB team's per CONTRACTS §10)

General:
- Use `float8` for physical quantities, with SI units and the unit suffix in the name. Scores are `smallint check (between 0 and 100)`. Times are `timestamptz`.
- Enumerations are `text` + `CHECK (x in (...))`, not Postgres `enum` types, because enums cannot drop values and are awkward to change in migrations (from knowledge).
- Every `user_id` is `uuid not null references auth.users(id) on delete cascade`, which is a single hop to the auth PK, as Supabase recommends. Index each one.
- `rides.id`, `group_rides.id` and the alert ids are client- or Worker-generated UUIDv7 with **no default**. Other ids get `default gen_random_uuid()`.
- `updated_at` is maintained by a `private.touch_updated_at()` trigger. I chose not to depend on `moddatetime`, even though it exists both locally and on Supabase.

**Ownership enforced by composite FKs** (measured: PG15+ `ON DELETE SET NULL (col)` works on PG16):

```sql
alter table public.bikes add unique (id, user_id);
alter table public.rides add foreign key (bike_id, user_id)
  references public.bikes (id, user_id) on delete set null (bike_id);
-- inserting a ride with someone else's bike -> 23503; deleting the bike nulls only bike_id
alter table public.rides add foreign key (group_ride_id, user_id)
  references public.group_ride_members (group_ride_id, user_id) on delete set null (group_ride_id);
```

The second FK makes it **impossible to attach a ride to a group the rider was never a member of**. Without it, a rider could inject a style card into a stranger's group analysis. If the leader removes a member, that member's ride detaches from the group.

**Columns derived from jsonb use STORED generated columns**, so `summary` and its columns can never drift:

```sql
distance_m        float8   generated always as ((summary #>> '{distanceM,value}')::float8) stored,
moving_time_s     float8   generated always as ((summary #>> '{durations,movingTimeS}')::float8) stored,
elapsed_s         float8   generated always as ((summary #>> '{durations,elapsedS}')::float8) stored,
max_lean_left_rad float8   generated always as ((summary #>> '{lean,maxLeftRad,value}')::float8) stored,
max_lean_right_rad float8  generated always as ((summary #>> '{lean,maxRightRad,value}')::float8) stored,
corner_count      int      generated always as ((summary #>> '{corners,count}')::int) stored,
overall_confidence text    generated always as (summary #>> '{dataQuality,overallConfidence}') stored,
schema_version    int      generated always as ((summary ->> 'schemaVersion')::int) stored,
core_version      text     generated always as (summary #>> '{device,coreVersion}') stored
```

- **Measured:** this works, and JSON `null` becomes SQL NULL.
- **Measured:** `(summary->>'startedAt')::timestamptz` is rejected with "generation expression is not immutable", because the cast depends on settings. So `started_at`, `ended_at` and `timezone` are ordinary columns that `submit_ride` sets. Add `check (ended_at >= started_at)`.

**Per-table notes**

- `profiles`: created by an `after insert on auth.users` trigger (SECURITY DEFINER, `search_path=''`, `on conflict do nothing`).
  - `display_name` = `left(coalesce(raw_user_meta_data->>'full_name', raw_user_meta_data->>'name', 'Rider'), 60)`.
  - `avatar_url` = `raw_user_meta_data->>'avatar_url'`.
  - Supabase warns that a failing trigger blocks sign-up, so keep it trivial.
  - `adult_confirmed bool not null default false`. `units_pref text default 'metric' check (in ('metric','imperial'))`.
- `bikes`: `unique (user_id) where is_default`. `year smallint check (between 1950 and 2100)`.
  - **Do not store the full VIN**, because it identifies a registered vehicle (data minimisation). If OBD Mode 09 returns one, keep at most the 3-character WMI, in the OBD compatibility report.
- `consents`: append-only.
  - Columns: `purpose` CHECK on the 5 purposes, `granted bool`, `notice_version text not null`, plus (recommended) `notice_sha256 text` (hash of the exact notice text shown), `app_version`, `install_id`, `created_at default now()`.
  - Current state comes from a `security_invoker` view `my_consents_current`: `distinct on (purpose) ... order by purpose, created_at desc`.
  - Index `(user_id, purpose, created_at desc)`.
  - Why `notice_sha256`: DPDP §6(10) puts the burden of proof on the fiduciary. Snippet: "a consent log alone is not enough; proof must reference the relevant version of the notice".
- `privacy_zones`: `center geography(Point,4326)`, `radius_m int check (between 50 and 2000) default 200`. Add **fuzzing columns** (see §1.5): `mask_center geography(Point,4326)` and `mask_radius_m float8`, chosen once at insert by a trigger.
- `emergency_contacts`: `phone_e164 text check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$')`. At most 5 per user, enforced by a trigger. Owner-only.
  - The contacts are third-party personal data. Store name, phone and relation only.
  - Supabase encrypts at rest, and its pgsodium column encryption is "pending deprecation" ([pgsodium](https://supabase.com/docs/guides/database/extensions/pgsodium)), so use no column encryption.
- `devices`: `install_id uuid unique`. `push_token` is owner-only plus Worker read.
- `rides`:
  - Columns per CONTRACTS, plus the generated columns above.
  - `route geography(LineString,4326)`.
  - `route_shared geography(MultiLineString,4326)`. **This is a contract change; see §3, pitfall 1.**
  - Indexes: `(user_id, started_at desc)`, which also covers the FK. Partial `(group_ride_id) where group_ride_id is not null`. Partial `(bike_id) where bike_id is not null`. `gist(route)`, measured at 8 KB per 100 rides; it is cheap and enables "rides near X" later.
- `ride_corners`: see the size finding in §1.7. The recommendation is **one row per ride holding a jsonb array** (contract change). Fallback is the contract's row-per-corner.
- `riding_style_profiles`:
  - `check ((scope = 'RIDE') = (ride_id is not null))`.
  - Partial uniques as in CONTRACTS.
  - `ride_id` → `rides on delete cascade`.
  - Index `(user_id, scope)`.
- `ride_raw_segments`: PK `(ride_id, segment_index)`. `ride_id` → `rides on delete cascade`.
  - FK violation `23503` → PostgREST 409, which the Worker maps to `RIDE_NOT_SYNCED`.
  - `check (segment_index between 0 and 999)`, `size_bytes between 1 and 33554432`, `sha256 ~ '^[0-9a-f]{64}$'`, `format_version = '1.0'`.
  - An `after delete` trigger copies `object_key` into `private.r2_delete_outbox` (see §1.6).
- `group_rides`:
  - `created_by uuid references auth.users on delete set null`. **Not cascade:** one leader deleting their account must not erase the group history of the other riders.
  - `invite_code text check (invite_code ~ '^[2-9A-HJKMNP-Z]{6}$')`. This regex is exactly the alphabet `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, stored upper-case.
  - `unique (invite_code) where status = 'ACTIVE'`.
  - `drift_threshold_m int check (between 500 and 20000) default 2000`.
- `group_ride_members`:
  - PK `(group_ride_id, user_id)` plus index `(user_id)`.
  - `user_id` cascade.
  - `join_order int not null`, with `unique (group_ride_id, join_order)`.
  - `left_at timestamptz null`. "Was a member" = the row exists.
- `group_ride_events`:
  - PK `(group_ride_id, sseq bigint)`.
  - `actor_user_id` and `subject_user_id` reference `auth.users on delete set null`, with partial indexes.
  - `kind text check (kind ~ '^[a-z_]{1,40}$')`, so the DB is not coupled to the §7 message list.
  - **Normative for the Worker:** `payload` must not embed other users' ids or names. Identities live only in the two columns, so erasure by `set null` is complete. SOS/crash payloads may hold a location. That location belongs to the actor, and it is the reason for the retention rule in §1.6.
- `crash_events`:
  - `location geography(Point,4326)`, `peak_accel_mps2 float8`.
  - `ride_id` → `rides on delete set null`.
  - Index `(user_id, detected_at desc)`.
- `obd_snapshots`: **store sparse snapshots, never the 1 Hz stream**, which stays in `.rbr` stream 8. Recommended cadence:
  - ride start (cold)
  - first time coolant reaches a steady operating temperature
  - ride end
  - any change in DTC set or MIL

  That is about 3–5 rows per ride, each ≈ 0.3–0.5 KB. `supported_signals int[]`. Index `(user_id, bike_id, captured_at desc)`. Trends are SQL window functions over these rows, for example coolant max per ride or battery minimum over time.
- `dtc_events`:
  - `code text check (code ~ '^[PCBU][0-3][0-9A-F]{3}$')`.
  - `unique (bike_id, code) where status <> 'CLEARED'`, so there is one open episode per code.
  - Index `(user_id, last_seen_at desc)`.
- **New (proposed, not in CONTRACTS v1):** `obd_compat_reports`.
  - Columns: `id`, `user_id`, `make`, `model`, `year`, `adapter_name`, `elm_version`, `protocol`, `supported_pids int[]`, `vin_wmi char(3) null`, `created_at`.
  - Owner can insert and select.
  - Exposed in aggregate through `get_obd_compat(make, model, year)`, which returns per-PID support counts and no user ids. This captures what works on which bike (Guerrilla 450 first) while the `obd_bike_health` flag is off.
- `feature_flags`: `key text PK check (key ~ '^[a-z_]{1,40}$')`. Seed the 6 CONTRACTS §11 defaults in the migration with `on conflict do nothing`. Select `to anon, authenticated using (true)`. That will trigger splinter lint 0024 if it covers SELECT; allowlist it.

### 1.5 Route geometry (PostGIS)

- **Type.** Use `geography(LineString,4326)` as the contract says. India spans 68–97° E (several UTM zones). The PostGIS manual says geography suits "continental" extents, with fewer and slower functions. Install PostGIS in `extensions`, never `public`; otherwise `spatial_ref_sys` (measured: 7.1 MB) is exposed and counts against the budget anyway. Inside `search_path = ''` functions, call `extensions.st_*` and write operators as `operator(extensions.<->)`, as in the Supabase docs.
- **Measured: no geography overloads exist** for `ST_Simplify`, `ST_SimplifyPreserveTopology`, `ST_Difference` or `ST_NPoints`, so geography must be cast to geometry first. `ST_Buffer(geography, m)` and `ST_DWithin(geography, …)` do exist.
- **Simplification happens on the device.** CONTRACTS §5.1 specifies Douglas-Peucker with 5 m tolerance, ≤ 2000 points, polyline precision 5.
  - The server only **validates**: `ST_NPoints ≤ 2000`, `ST_IsValid`, lon/lat in range, and `ST_Length(route) ≈ summary.distanceM` within 5%.
  - Fallback if the client exceeds the cap: project to the best local metric SRID (`ST_Transform(g, 32600 + floor((lon+180)/6)+1)` for the UTM zone of the route centroid). Then apply `ST_Simplify(g_m, tol)` with an increasing `tol` (5, 10, 20 m) until ≤ 2000 points, and transform back.
  - Use plain DP `ST_Simplify`, not `ST_SimplifyPreserveTopology`. Rides legitimately self-intersect (out-and-back, loops). The topology-preserving variant only guarantees that lines "will not intersect if they did not do so in the original geometry", so it brings cost without benefit here.
- **Quantise before storing.** Use `ST_QuantizeCoordinates(g::geometry, 6)::geography`. PostGIS: "sets all but the N most significant bits to zero… improved compressibility". Measured on an 1,834-point, 182.7 km route:

  | Variant | Stored bytes | Max displacement |
  |---|---|---|
  | raw geography | 29,380 (not compressed) | 0 |
  | quantize 6 dp, pglz | **14,466** | **0.073 m** |
  | quantize 5 dp, pglz | 13,306 | 0.59 m |
  | quantize 6 dp, lz4 | 18,163 | 0.073 m |
  | encoded polyline p5 (text in summary) | 6,909 | ≤ 0.55 m by definition |

  Use **6 dp with the default pglz**. It halves storage at < 0.1 m error, well below the GNSS error of 3–10 m.
- **Privacy-zone trimming** (`route_shared`), measured on the same route with 3 zones of 200 m:
  ```sql
  route_shared := extensions.st_multi(
    extensions.st_difference(
      route::extensions.geometry,
      (select extensions.st_union(
         extensions.st_buffer(z.mask_center, z.mask_radius_m / cos(pi()/32) + 1.0, 'quad_segs=8')::extensions.geometry)
       from public.privacy_zones z where z.user_id = v_uid)))::extensions.geography;
  -- null mask (no zones) => route_shared := st_multi(route)
  ```
  - The result is a **MULTILINESTRING with 6 parts** (a zone mid-route splits the line). A `geography(LineString)` column would reject it.
  - `ST_Buffer` returns a polygon **inscribed** in the circle. With `quad_segs=8` it is a 32-gon, so the worst gap is r(1 − cos(π/32)) ≈ 0.0048·r.
    - Without inflation, the nearest kept vertex was **198.93 m** from a 200 m zone centre, which **leaks into the zone**.
    - With radius / cos(π/32) + 1 m, it was **200.89 m**.
  - Runtime: 32 ms per ride.
  - **Recompute on zone change.** An `after insert/update/delete` statement trigger on `privacy_zones` recomputes `route_shared` for all of that user's rides. Otherwise adding a home zone after 50 rides leaves 50 stale shared routes (pitfall 5).
  - **Zone fuzzing**, so the centre cannot be recovered from the clipped ends (Hassan et al., USENIX Security 2018: 95.1% of moderately active users' protected locations could be extracted from Strava-style endpoint zones).
    - At zone insert, draw `e ~ U(0.25, 0.75)·radius_m` and a uniformly random point `c'` within distance `e` of the true centre: bearing U(0, 2π), distance `e·√U(0,1)`.
    - Store `mask_center = c'` and `mask_radius_m = radius_m + e`. Because |c − c'| ≤ e, the true circle is inside the mask circle.
    - **Keep the mask fixed per zone.** Re-randomising per ride lets an attacker average the masks out.
  - Only the owner can read `center`. Shared surfaces use only the mask.

### 1.6 RPCs

All RPCs are SECURITY INVOKER `public` wrappers calling SECURITY DEFINER `private` implementations with `set search_path = ''`.

- **`submit_ride(p_payload jsonb) returns uuid`** runs in one transaction. Prototype measured; see §4.3.
  1. `v_uid := auth.uid()`. If it is null, raise `42501`. Read the `profiles` row: require `adult_confirmed`. Require the latest `ride_recording` consent with `granted = true`. Otherwise raise `PGRST` with `{"code":"FORBIDDEN","message":"consent required"}` and `{"status":403}`.
  2. Validate:
     - `summary.schemaVersion = 1`
     - `rideId` is a UUID with version nibble `7` (`substr(id::text, 15, 1) = '7'`)
     - its embedded ms timestamp, `('x' || lpad(replace(left(id::text, 13), '-', ''), 16, '0'))::bit(64)::bigint`, is not more than 1 day in the future
     - `startedAt ≤ endedAt`
     - `routeGeoJson` is a LineString with ≤ 2000 points
     - `corners` is an array of ≤ 2000 elements, each with `index`
     - `style.scope = 'RIDE'` and `style.rideId = rideId`
     - payload ≤ 2 MB

     On failure raise `PGRST` with message `{"code":"VALIDATION_FAILED","message":…,"details":{"fields":[…]}}` and detail `{"status":400}`. That reuses the CONTRACTS §12 body and codes on the RPC path.
  3. Upsert:
     ```sql
     insert into public.rides as r (id, user_id, …) values (…)
     on conflict (id) do update set … where r.user_id = v_uid returning r.id into v_out;
     if v_out is null then raise exception … using errcode = '42501'; end if;  -- someone else's rideId
     ```
     Then replace the corners (one upsert in the array design, or delete + insert in the row design), then upsert the RIDE style profile (`on conflict (ride_id) where scope='RIDE'`). Concurrent re-submits serialise on the PK.
  4. Compute `route_shared` (§1.5). Quantise the route.
  5. The `(group_ride_id, user_id)` FK rejects a non-member's group id with `23503` → 409. Catch it and re-raise as `PGRST` `{"code":"NOT_A_MEMBER"}` with status 403.
- **`upsert_style_profile(p_profile jsonb)`**: scope must be ROLLING_30D or ALL_TIME. Upsert on `(user_id, scope)`.
- **`get_group_style_cards(p_group_ride_id uuid)`** (CONTRACTS §5.4):
  - Membership check: a row exists in `group_ride_members` for `(p, auth.uid())`, including `left_at is not null`. Otherwise raise `42501`.
  - **One row per member in `join_order`.** Pick each member's RIDE profile joined through `rides.group_ride_id = p`. If a member has several rides (an app restart mid-ride), take the one with the largest `moving_time_s`. A member with no synced ride yet gets a row with `ride_id`, `bands` and `highlights` null, so the UI can show "waiting for sync". That is my interpretation; CONTRACTS doesn't say.
  - Comparative highlights per trait:
    ```
    E = {members with trait.confidence ∈ {medium, high} and score not null}
    if |E| ≥ 2: best = max(score over E); award to every m ∈ E with score_m ≥ best − 3
    ```
  - Personal highlight `PERSONAL_BEST_<TRAIT>` when `vsBaseline.traitDeltas[trait] ≥ 5` and the confidence is ≥ medium.
  - **Returns bands only, never scores or speeds.** A pgTAP test asserts the output JSON contains no key matching `(?i)score|mps|speed`.
  - Also return `display_name` and `avatar_url`. This is how co-members see names, so `profiles` needs **no** co-member SELECT policy. That satisfies CONTRACTS §10 with less exposure: RLS is per row, not per column, so a co-member policy would also reveal `locale`, `units_pref` and `adult_confirmed`.
- **`get_my_data_inventory()`** (DPDP §11 "summary of personal data"): counts and date ranges per table for the caller. The full export is the app reading each table under RLS plus the Worker's raw-file URLs.
- **Housekeeping**, for `service_role` only:
  - `private.purge_expired()`: `group_ride_events` older than 365 days, and anything in the outbox that has been processed.
  - `public.claim_r2_deletes(limit int)`: the Worker's scheduled job drains `private.r2_delete_outbox` and deletes the R2 objects. This covers rides deleted by the user directly under RLS, which otherwise orphan R2 files.

  Schedule it with pg_cron on Supabase, in a migration guarded by `if exists (select 1 from pg_available_extensions where name = 'pg_cron')`. Locally, test the function directly.

### 1.7 Free-tier size budget (measured)

Everything was measured on PG16 with `pg_total_relation_size`, including indexes and TOAST. It uses the CONTRACTS §5 example payloads with real 6.9 KB polylines and randomised numeric values. Per-ride footprint:

| Component | Measured | Note |
|---|---|---|
| `rides` row (summary 6.9 KB incl. polyline, route + route_shared quantised 2 × 14.5 KB, 3 indexes) | **41.9 KB** | 1,834-point route (3 h, 182 km). Scales about 20 B per route point. |
| style profile (RIDE) | 2.2 KB | |
| corners, **row per corner** (CONTRACTS v1) | **2.06 KB per corner**, so 304.6 KB for 148 corners | Rows are ~1.7 KB jsonb, **below the ~2 KB TOAST threshold, so never compressed**. **Measured:** `toast_tuple_target = 128` did not change this, and lz4 did not either. |
| corners, **one jsonb array per ride**, numbers rounded to 3 dp | **0.25 KB per corner**, so 37.2 KB for 148 | TOAST pglz compresses the array. At full double precision: 86.8 KB. |

So bytes per ride ≈ `R + c·n`, where:
- `R` ≈ 44 KB for a 3 h ride (≈ 20 B × route points + ~7 KB)
- `n` is the number of corners
- `c` is 2.06 KB with row-per-corner, or 0.25 KB with the array

Usable space ≈ 500 MB − ~60 MB (project baseline) − ~7 MB (PostGIS `spatial_ref_sys`) − 20% headroom ≈ **350 MB**.

| Design | Typical ride (60 corners, R≈30 KB) | Long ride (148 corners) | Rides that fit in 350 MB (typical) | Beta at 15 riders × 3 rides/week |
|---|---|---|---|---|
| Row per corner (contract v1) | ~154 KB | ~350 KB | ~2,300 | **~1 year** |
| Array per ride, 3-dp rounding | ~45 KB | ~83 KB | ~7,800 | ~3.3 years |

ARCHITECTURE §5 assumed ~0.4 KB per corner (60 KB per ride, about 8,000 rides). That holds **only** with the array layout. With row-per-corner it is about 5× worse. The beta still fits for about a year either way, but I recommend the array layout (§3, pitfall 2) and rounding the JSON numbers (§3, pitfall 3).

Group-ride tables are small: about 200 events × ~0.3 KB ≈ 60 KB per group ride. OBD snapshots are about 2 KB per ride.

**Budget guard:** `private.db_budget()` returns `pg_database_size(current_database())` and the top tables. A weekly check (the Worker cron, or a GitHub Action calling an RPC restricted to `service_role`) alerts at 350 MB. Supabase only refreshes its disk metrics daily.

### 1.8 Time-series without TimescaleDB

- High-rate series (IMU, GNSS, OBD 1 Hz) stay on the phone and in R2 `.rbr` files (ARCHITECTURE). Postgres only stores **per-ride aggregates**: rides, style profiles, sparse OBD snapshots and DTC episodes.
- Trend queries ("progress vs my own history", coolant max per ride, battery min) are per-user range scans on `btree (user_id, started_at desc)` / `(user_id, bike_id, captured_at desc)`, bucketed with `date_trunc('week', started_at at time zone timezone)`, in `security_invoker` SQL functions such as `get_personal_trends(p_from, p_to, p_bucket)`.
- **Not BRIN.** BRIN pays off for huge append-only tables whose physical order matches the key. Here rows from many users interleave, and every query is per user. That conclusion is from knowledge.
- **Not partitioning or pg_partman.** The tables are thousands of rows, not millions.

### 1.9 DPDP Act 2023 / DPDP Rules 2025 → schema consequences

| Requirement | Source | Schema consequence |
|---|---|---|
| Consent must be specific per purpose, and withdrawing must be as easy as giving | §6 (snippet) | `consents` is append-only, one row per toggle change, with 5 purposes. The current state is a view. |
| The fiduciary must **prove** that notice was given and consent obtained | §6(10) (snippet) | `notice_version` plus `notice_sha256`, `app_version` and `install_id`. No UPDATE is allowed, enforced by a trigger. |
| Erase when consent is withdrawn or the purpose is served, and make processors erase too | §8(7) (snippet) | Every user FK is `on delete cascade` to `auth.users`. Withdrawing `raw_upload` triggers the Worker `DELETE /v1/rides/*/raw-segments` (outbox). Withdrawing `ride_recording` means account deletion, because it is the core purpose. Withdrawing `group_location_sharing` blocks joining a group ride (the Worker checks the latest consent through PostgREST). |
| Right to access a summary of personal data, and right to correction and erasure | §11, §12 (snippet) | `get_my_data_inventory()`. Owner U/D on own rows. `DELETE /v1/me`. |
| No processing of under-18s' data without verifiable parental consent, and no tracking or behavioural monitoring of children | §9 (snippet) | `profiles.adult_confirmed` gates `submit_ride` and group join. A ride-analytics app is behavioural monitoring by nature, so we do not serve children. |
| Keep logs (and personal data) for **one year** to detect, investigate and remediate unauthorised access | Rule 6(1)(e), Rule 8(3) + Seventh Schedule (snippet) | This **conflicts with immediate erasure**, and commentators flag the tension. Recommendation: a non-cascading `private.erasure_log(subject_id uuid, requested_at, completed_at, r2_purged bool)` and `private.access_log` (security events only: deletions, consent changes, admin actions). They hold **no location or content**, are not exposed, and are purged after 365 days by `private.purge_expired()`. **Needs legal confirmation.** |
| Third Schedule auto-erasure after 3 years of inactivity (with a 48 h warning) | Rule 8 (snippet) | Applies only to e-commerce, gaming and social-media fiduciaries with ≥ 2 crore / 50 lakh users. **Not us**, but we keep `profiles.last_active_at` so we could comply cheaply. |
| Security safeguards (encryption, access control) | Rule 6 (snippet) | RLS deny-by-default, encryption at rest (Supabase default), no client-held secrets, `search_path=''` definer functions, splinter lints in CI. |
| Data minimisation | §5–§6 purpose limitation (snippet) | No full VIN. No live positions in Postgres. Contacts are only name, phone and relation. No user id in `.rbr`. The fuzzed privacy-zone mask is the only zone data shared. |

The obligations take full effect about May 2027 (ARCHITECTURE §6); we design to them now.

---

## 2. Alternatives considered and rejected

| Alternative | Why rejected |
|---|---|
| `geometry(LineString,4326)` for routes | Distances would be in degrees. Using metres needs per-region SRIDs, and India spans multiple UTM zones. Geography gives correct metres for `ST_Length`/`ST_DWithin`. We cast to geometry only for overlay/simplify. |
| Storing every GNSS fix in a PostGIS `LineStringM` or point table | 3.6k points per hour per rider would break the 500 MB budget in weeks. Raw data belongs in R2 (ARCHITECTURE). |
| Server-side simplification with `ST_SimplifyPreserveTopology` | Routes self-intersect legitimately. It adds cost and topology guarantees we don't need. Simplification is the device's job; the server only guards. |
| TimescaleDB hypertables | Deprecated on Supabase PG17, and pointless at our row counts. |
| `pg_jsonschema` to validate payloads | Available on Supabase but not locally, so validation could not be tested here. Use explicit plpgsql checks instead; the JSON Schema can live in core/app tests. |
| Postgres `enum` types | Values cannot be removed, and adding them in a transaction is awkward. `text` + CHECK is simpler to migrate. |
| Columns only (no jsonb) for summary, corners and style | The contracts evolve with core. jsonb keeps the full, versioned object, and generated columns expose what we query and index. |
| GIN index on `summary`/`profile` jsonb | Nothing queries inside them by key. It would cost space for no reads. |
| `security definer` RPCs directly in `public` | The Supabase docs prohibit it, and splinter lint 0029 flags it. Use invoker wrapper + private definer instead. |
| Co-member SELECT policy on `profiles` | RLS is per row, so it would expose every profile column. Names go through the definer RPC instead. |
| Supabase Realtime for presence | Excluded by ARCHITECTURE (message limits). |
| pgsodium column encryption for contacts | Pending deprecation on Supabase. Encryption at rest is the platform default. |
| `supabase-test-helpers` (dbdev) for tests | Needs `pg_tle` and the `http` extension plus network access to database.dev. A 30-line shim (§4.1) gives the same `authenticate_as` behaviour and runs offline. |
| `supabase start` / `supabase test db` locally | Needs Docker, which is not available here. We run the same pgTAP files with `pg_prove` against a plain PG16 + shim. The files remain `supabase test db`-compatible. |

---

## 3. Pitfalls (with the fix)

1. **`route_shared geography(LineString)` cannot hold a trimmed route.** A zone in the middle of a route yields a MultiLineString (measured: 6 parts). **Contract change (minimal):** `route_shared geography(MultiLineString,4326)`, always wrapped in `ST_Multi`.
2. **Row-per-corner jsonb is about 8× larger than necessary** (2.06 KB vs 0.25 KB per corner, measured), because rows under about 2 KB are never TOAST-compressed. **Proposed contract change:** `ride_corners(ride_id uuid PK → rides on delete cascade, schema_version int, corners jsonb /* Corner[] in index order */, created_at)`. If per-corner SQL is ever needed, a small typed side table (`idx`, `direction`, `max_lean_rad`, `braking_pattern`, `smoothness_score`, `apex geography(Point)`, no jsonb) costs about 0.13 KB per corner. If the coordinator keeps v1, the budget still covers the beta for about a year (§1.7).
3. **Unrounded doubles bloat jsonb.** Measured: 86.8 KB vs 37.2 KB per 148 corners. **Recommend to core (CONTRACTS addition):**
   - lat/lon to 1e-6°
   - `Rad` to 1e-4
   - `Mps`, `Mps2`, `Mps3` and `M` to 1e-2
   - `S` to 1e-3
   - `sd` to 2 significant digits

   All of these are far below sensor error.
4. **`toast_tuple_target` does not lower the compression trigger for inserts.** Measured on PG16: setting it to 128 left 1.7 KB rows uncompressed. Don't rely on it.
5. **A stale `route_shared` after the user edits privacy zones.** Recompute all of that user's rides in a statement trigger on `privacy_zones` (≈ 32 ms per ride, measured).
6. **The inscribed buffer polygon leaks about 1 m into the zone.** Inflate the radius by 1/cos(π/32) + 1 m (measured 198.93 m → 200.89 m).
7. **Endpoint zones reveal home** when they are unfuzzed or re-randomised per ride (Hassan et al. 2018). Use a fixed, per-zone random mask that contains the true circle (§1.5).
8. **Unwrapped `auth.uid()`** costs about 18× here (measured). Splinter lint 0003 (`auth_rls_initplan`) catches it.
9. **No index on FK or policy columns.** The cascade on account deletion and RLS filters become sequential scans. Splinter lint 0001 catches unindexed FKs (seen locally).
10. **Recursive membership policies** cause `42P17`. Fix with the private definer helper (§1.3, rule 4).
11. **Default grants.**
    - Without explicit revokes, `anon` can INSERT into every new table.
    - Without `revoke execute from public`, anyone can call new functions.
    - Without explicit `service_role` grants, the Worker gets `42501` once defaults are revoked.
12. **A `search_path` hijack in definer functions.** Always use `set search_path = ''` and fully qualified names, including `operator(extensions.<->)`. Splinter lint 0011 catches a mutable search path.
13. **Generated columns cannot cast text to `timestamptz`** (not immutable, measured). Set the time columns in `submit_ride`.
14. **`submit_ride` with someone else's `rideId`.** `on conflict do update … where r.user_id = v_uid` returns no row, so raise `42501` explicitly. Measured in the prototype: the hijack is rejected and the row stays intact.
15. **Group injection.** Without the `(group_ride_id, user_id)` composite FK, any user could attach a ride to any group and appear in its style cards.
16. **Deleting a user does not revoke the access JWT** (valid ≤ 3600 s). After deletion, `submit_ride` fails with an FK violation, `23503` → 409. The app must treat that as signed out. The Worker removes the user from active DOs (CONTRACTS §8).
17. **Supabase Storage blocks user deletion** if the user owns objects. We don't use Supabase Storage; keep it that way, or delete those objects first.
18. **R2 orphans.** Deleting a ride directly (RLS DELETE) cascades `ride_raw_segments` but leaves the R2 objects. The outbox trigger plus the Worker drain fixes this.
19. **A leader's account deletion wiping group history** if `group_rides.created_by` cascades. Use `set null`.
20. **Free project pausing after 7 idle days.** During a quiet beta week the API goes down. Mitigations: a scheduled Worker keep-alive (one cheap RPC per day), or watch for the warning email. Note that it **counts as activity only if it hits the DB** (snippet-level wording in the docs: "a few user requests to the database each day").
21. **No backups on Free.** Run a weekly `supabase db dump` from GitHub Actions to an **encrypted** artifact (age or GPG). The dump contains personal data, so treat the destination as a processor under DPDP, and prefer R2 with the same APAC disclosure.
22. **PG and PostGIS version skew** (local 16 / 3.4.2 vs Supabase 17 / 3.3.7). Avoid PG17-only syntax and PostGIS ≥ 3.4-only functions. CI should also run on PG17.
23. **`auth.uid()` is formally deprecated** in favour of `auth.jwt()->>'sub'`. It still works and is used throughout the Supabase docs. Wrap it once in `private.uid()` so a future switch is a single change.
24. **Cross-border.** Supabase Mumbai is fine. R2 has no India location (ARCHITECTURE §6). That is not a DB issue, but `ride_raw_segments.object_key` points to data held abroad, so the privacy notice must say so.

---

## 4. Test and validation plan

### 4.1 Local harness (no Docker, no network)

`harness/run-tests.sh`:

1. **Preflight.** Check `/usr/share/postgresql/16/extension/{postgis,pgtap}.control` and `pg_prove`. If they are missing, print `apt-get update && apt-get install -y postgresql-16-postgis-3 postgresql-16-pgtap` and exit 2 ("SKIPPED: PostGIS/pgTAP unavailable"). Don't fake a pass. Verified today: both commands work on this machine and finish in under a minute.
2. Create a temp cluster as the `postgres` user in a world-traversable temp dir. **Not the scratchpad:** its parent directory is mode 0700, so `initdb` as `postgres` fails with "Permission denied" (seen today). Use `initdb -A trust` and `pg_ctl -o "-p <free port> -k <dir> -c listen_addresses=''"`.
3. Apply `harness/00_supabase_shim.sql`:
   - the three roles, plus `postgres` granted them
   - `auth` schema
   - `auth.users(id uuid pk, email text, raw_user_meta_data jsonb, is_anonymous bool default false)`
   - `auth.uid()`, `auth.jwt()` and `auth.role()` copied verbatim from supabase/auth
   - `grant usage on schema auth to anon, authenticated, service_role`
   - `create schema extensions`, then pgTAP `with schema extensions`, because splinter lint 0014 flags pgTAP in `public`
4. Apply `supabase/migrations/*.sql` in filename order with `psql -v ON_ERROR_STOP=1 -1` (each file in one transaction).
5. Apply the migrations a **second time into a fresh database**, the same way `supabase db reset` would. This catches any dependence on state from earlier runs.
6. `pg_prove -h <dir> -p <port> -d <db> supabase/tests/database/*.sql`.
7. Run `splinter.sql`, vendored with its commit hash. Fail on any `ERROR`-level result, and on any `WARN` not in an explicit allowlist keyed by `cache_key` (expected: the public invoker wrappers produce none; `feature_flags` lint 0024 if flagged). Measured: splinter runs on plain PG16 with the shim and reported 0001, 0004, 0014 and 0029 correctly on my prototype.
8. Stop the cluster and remove the dir.

Identity switching inside tests, the same as the Supabase docs:

```sql
set local role authenticated;
set local request.jwt.claims = '{"sub":"<uuid>","role":"authenticated","is_anonymous":false}';
-- anon: set local role anon; reset request.jwt.claims
-- worker: set local role service_role;
```

### 4.2 What the suites must assert

- **Schema guards:**
  - every table in `public` has `relrowsecurity`
  - every table has a PK
  - no function in `public` is `prosecdef`
  - every function in `public`/`private` has `proconfig` containing `search_path=`
  - `has_function_privilege('anon', …)` is false for every RPC
- **Per table (Supabase pattern):**
  - anon S/I/U/D → `42501` (no grant)
  - owner allowed writes are proved with `returning` + `results_eq` (never `lives_ok` alone)
  - stranger: `using`-filtered statements give `is_empty`, followed by a read proving the target row is intact; `with check` violations give `42501`
  - co-member cases for the group tables
  - anonymous-JWT user denied writes by the restrictive policy
- **`submit_ride`:**
  - happy path
  - resubmit replaces summary, corners and style while row counts stay the same
  - another user's rideId → `42501`, with the row intact
  - a non-v7 id, schemaVersion ≠ 1, endedAt < startedAt, a 2001-point route or a non-RIDE style → `PGRST` with `VALIDATION_FAILED`
  - a foreign bike id → rejected
  - a group the caller is not in → `NOT_A_MEMBER`
  - no consent or `adult_confirmed=false` → `FORBIDDEN`
  - generated columns equal the summary fields; JSON null → SQL null
- **PostGIS:**
  - every vertex of `route_shared` is ≥ `radius_m` from every true zone centre: assert `min(ST_Distance) ≥ radius_m` over `ST_DumpPoints`
  - a ride with no zones gives `route_shared = ST_Multi(route)`
  - a mid-route zone gives `ST_NumGeometries > 1`
  - editing a zone recomputes all of that user's old rides
  - the mask contains the true circle: `ST_Distance(center, mask_center) + radius_m ≤ mask_radius_m`
  - quantisation error ≤ 0.1 m (`ST_HausdorffDistance` on geography-projected points)
- **`get_group_style_cards`:**
  - join order is preserved with shuffled insert order
  - no key matching `score|mps|speed` in the output
  - tie within 3 points → both get the highlight
  - only 1 eligible rider → no comparative highlight
  - a low-confidence rider is excluded
  - a member without a ride gets a null row
  - a non-member gets `42501`
  - a left member can still read
- **Account deletion:**
  - `delete from auth.users where id = u` removes rows in every user-owned table: a count of 0 per table, discovered from `pg_constraint` so new tables are covered automatically
  - `group_rides.created_by` and event actor/subject become null
  - other members' rows are untouched
  - R2 keys land in the outbox
- **Consents:** UPDATE is blocked for every role, including `service_role`. The current-state view returns the latest row per purpose.
- **Budget regression:** insert one ride built from the CONTRACTS §5 examples (148 corners, 1,834-point route). Assert that the total for `rides` + `ride_corners` + `riding_style_profiles` is ≤ 100 KB with the array design, or ≤ 380 KB with v1 rows. This catches accidental bloat.

### 4.3 What I actually ran today (prototype, scratch DB only)

- `pg_prove … t1.sql` covered:
  - the shim
  - the private membership helper
  - the invoker/definer split (prototyped as a definer directly in `public`; the final design moves it to `private`)
  - `submit_ride` idempotency, hijack and no-direct-insert

  Result: **`All tests successful. Files=1, Tests=8 … Result: PASS`**.
- The size, quantisation, trimming, generated-column, composite-FK and RLS-timing measurements quoted above come from `psql` sessions against the same cluster. All of them used synthetic data: a random-walk route, and the CONTRACTS example JSON with randomised numbers.
- Splinter ran successfully against that prototype (see §4.1 step 7).

### 4.4 CI

- GitHub Actions `ubuntu-24.04` runs the same `run-tests.sh` after `apt-get install postgresql-16-postgis-3 postgresql-16-pgtap`, which matches local exactly.
- A second matrix job uses the PGDG repo (`postgresql-17`, `postgresql-17-postgis-3`, `postgresql-17-pgtap`) to catch PG17 differences before `supabase db push`.
- A `postgis/postgis:17-3.5` service container is an acceptable alternative, but then pgTAP has to be installed inside the container.

---

## 5. Sources

Supabase docs, read from the source at github.com/supabase/supabase @ `521881a`:
- [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [RLS performance](https://supabase.com/docs/guides/database/postgres/row-level-security-performance)
- [Securing your API (default privileges)](https://supabase.com/docs/guides/api/securing-your-api)
- [Database migrations](https://supabase.com/docs/guides/local-development/database-migrations)
- [Testing your database](https://supabase.com/docs/guides/database/testing)
- [Advanced pgTAP testing](https://supabase.com/docs/guides/local-development/testing/pgtap-extended)
- [PostGIS on Supabase](https://supabase.com/docs/guides/database/extensions/postgis)
- [TimescaleDB (deprecated on PG17)](https://supabase.com/docs/guides/database/extensions/timescaledb)
- [Database size and read-only mode](https://supabase.com/docs/guides/platform/database-size)
- [Egress quotas](https://supabase.com/docs/guides/platform/manage-your-usage/egress)
- [Free project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
- [Backups](https://supabase.com/docs/guides/platform/backups)
- [Managing user data / deleting users](https://supabase.com/docs/guides/auth/managing-user-data)
- [Anonymous sign-ins (restrictive policy)](https://supabase.com/docs/guides/auth/auth-anonymous)
- [Cascade deletes](https://supabase.com/docs/guides/database/postgres/cascade-deletes)
- [Deleting data safely](https://supabase.com/docs/guides/database/postgres/data-deletion)
- [Views with security_invoker](https://supabase.com/docs/guides/database/views)
- [pgsodium pending deprecation](https://supabase.com/docs/guides/database/extensions/pgsodium)
- [CLI reference (`--workdir`, `test db`, `migration new`)](https://supabase.com/docs/reference/cli/introduction)
- [CLI config (`db.major_version`, `auth.enable_anonymous_sign_ins`, `api.schemas`)](https://supabase.com/docs/guides/local-development/cli/config)

Supabase source repositories:
- [supabase/postgres](https://github.com/supabase/postgres) @ `e609021`: `ansible/vars.yml`, `nix/ext/versions.json`, `migrations/db/init-scripts/00000000000000-initial-schema.sql`
- [supabase/auth](https://github.com/supabase/auth) @ `ce9a8ee`: `migrations/20220224000811_update_auth_functions.up.sql`, `migrations/20220531120530_add_auth_jwt_function.up.sql`
- [supabase/splinter](https://github.com/supabase/splinter) @ `fccca4b`: `splinter.sql`, `lints/0001`, `0003`, `0011`, `0014`, `0024`, `0029`
- [usebasejump/supabase-test-helpers](https://github.com/usebasejump/supabase-test-helpers), considered and rejected

PostGIS manual, read from the source at github.com/postgis/postgis `doc/` @ `8d3ea73`:
- [Geography vs geometry](https://postgis.net/docs/using_postgis_dbmanagement.html#PostGIS_GeographyVSGeometry)
- [ST_Simplify](https://postgis.net/docs/ST_Simplify.html)
- [ST_SimplifyPreserveTopology](https://postgis.net/docs/ST_SimplifyPreserveTopology.html)
- [ST_QuantizeCoordinates](https://postgis.net/docs/ST_QuantizeCoordinates.html)
- [ST_AsEncodedPolyline](https://postgis.net/docs/ST_AsEncodedPolyline.html)
- [GiST indexes](https://postgis.net/docs/using_postgis_dbmanagement.html#gist_indexes)

PostgREST:
- [Errors and HTTP status mapping, RAISE PTxyz / PGRST](https://github.com/PostgREST/postgrest/blob/main/docs/references/errors.rst)

Privacy zones:
- Hassan, Hussain, Bates, ["Analysis of Privacy Protections in Fitness Tracking Social Networks — or — You can run, but can you hide?"](https://www.usenix.org/conference/usenixsecurity18/presentation/hassan), USENIX Security 2018 (abstract via search result)

DPDP Act 2023 and DPDP Rules 2025 (**snippets only**; official texts blocked):
- §6, §6(10): [myctrl.tools 6-10](https://myctrl.tools/frameworks/india-dpdpa/6-10), [DPDP Wiki §6](https://dpdp.myndsolution.com/wiki/act/section-6-consent/), [Khurana & Khurana](https://www.khuranaandkhurana.com/data-fiduciary-liability-for-inaccurate-consent-records)
- §8(7): [myctrl.tools 8-7-a](https://myctrl.tools/frameworks/india-dpdpa/8-7-a), [consent.in](https://www.consent.in/blog/regulatory-retention-dpdp)
- §9: [DPDP Wiki §9](https://dpdp.myndsolution.com/wiki/act/section-9-processing-of-personal-data-of-children/), [FPF catalogue](https://fpf.org/wp-content/uploads/2023/11/Verifiably-safe-processing-of-childrens-personal-data-under-the-DPDPA-2023-A-Catalogue-of-Measures2.pdf)
- §11, §12: [dpdpa.com §11](https://www.dpdpa.com/dpdpa2023/chapter-3/section11.html), [dpdpa.com §12](https://dpdpa.com/dpdpa2023/chapter-3/section12.html), [KSK](https://ksandk.com/data-protection-and-data-privacy/dpdp-act-2023-rights-of-data-principals-explained/)
- Rule 6(1)(e): [DPDP Wiki Rule 6](https://dpdp.myndsolution.com/wiki/rules/rule-6-reasonable-security-safeguards/), [SCC Online](https://www.scconline.com/blog/post/2025/12/26/digital-personal-data-protection-rules-2025-key-highlights/)
- Rule 8, Rule 8(3), Third/Seventh Schedule: [DPDP Wiki Rule 8](https://dpdp.myndsolution.com/wiki/rules/rule-8-time-period-for-specified-purpose-to-be-deemed-as-no-longer/), [Bar & Bench](https://www.barandbench.com/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025), [Mondaq](https://www.mondaq.com/data-retention-and-deletion-under-the-dpdp-act-how-long-can-businesses-retain-personal-data-in-india/1844062), [Lawrbit](https://www.lawrbit.com/article/digital-personal-data-protection-rules-2025)

PostgreSQL core behaviour cited "from knowledge": FK columns not auto-indexed, EXECUTE granted to PUBLIC by default, enum limitations, the BRIN use case. postgresql.org was blocked. Where it mattered, the behaviour was confirmed by a measurement on this machine.
