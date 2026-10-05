# backend/db — Supabase Postgres + PostGIS

This folder holds the Ride Buddy database: the SQL migrations, row-level security (RLS), the RPC functions, dev seed data and the SQL tests. It follows [docs/CONTRACTS.md](../../docs/CONTRACTS.md) §10 (v1.2) and the research note [docs/research/db.md](../../docs/research/db.md).

```
backend/db/
  supabase/                       Supabase CLI project (use --workdir backend/db)
    config.toml                   API exposes only `public`; Google sign-in only; anonymous sign-ins off
    migrations/                   applied in file-name order, each in one transaction
      20261005000100_foundation.sql            default-privilege revokes, PostGIS, `private` schema, helpers
      20261005000200_people.sql                profiles, bikes, consents, privacy_zones, emergency_contacts, devices
      20261005000300_crews_group_rides.sql     crews, crew_members, group_rides, group_ride_members, group_ride_events
      20261005000400_rides.sql                 rides, ride_corners, riding_style_profiles, ride_raw_segments, R2 outbox, zone trimming
      20261005000500_safety_obd.sql            crash_events, obd_snapshots, dtc_events, obd_compat_reports (+ public summary)
      20261005000600_feature_flags.sql         feature_flags with the CONTRACTS §11 defaults
      20261005000700_rpc.sql                   submit_ride, style profiles, group cards/routes, stats, devices, crews
      20261005000800_erasure_housekeeping.sql  account erasure trigger, Worker housekeeping RPCs, pg_cron purge
    seed.sql                      fictional local-dev data (3 riders, a crew, a group ride, 3 rides)
    tests/database/*.test.sql     pgTAP suites (also runnable with `supabase test db`)
  harness/
    00_supabase_shim.sql          minimal stand-in for Supabase's roles and auth schema (tests only)
    run-tests.sh                  throwaway cluster -> shim -> migrations -> pgTAP -> seed -> splinter lints
    splinter-allowlist.txt        intentional lint findings (currently none)
```

## Running the tests

Prerequisites (Ubuntu 24.04, PostgreSQL 16; no Docker, no network except a cached download of the lint SQL):

```sh
sudo apt-get update
sudo apt-get install -y postgresql-16 postgresql-16-postgis-3 postgresql-16-pgtap libtap-parser-sourcehandler-pgtap-perl
backend/db/harness/run-tests.sh                 # everything
backend/db/harness/run-tests.sh backend/db/supabase/tests/database/100_submit_ride.test.sql   # one suite
PG_MAJOR=17 backend/db/harness/run-tests.sh     # against PostgreSQL 17 (Supabase's version)
KEEP_CLUSTER=1 backend/db/harness/run-tests.sh  # leave the cluster running to poke at it
```

The script exits 0 when everything passed, 1 when a step failed, and 2 when prerequisites are missing. On exit 2 nothing was tested, and it says so: it never reports a skip as a pass.

The steps are:

1. Create a throwaway cluster in a temp dir. It listens on a Unix socket only.
2. Apply the shim, then every migration (`psql -1`, one transaction per file), into `rb_test`.
3. Run `pg_prove` over `supabase/tests/database/*.test.sql`. `000_setup` creates pgTAP and the `tests.*` helpers (identity switching, payload builders) and is committed. Every other file runs in a transaction that is rolled back.
4. Apply the migrations and `seed.sql` to a fresh database (`rb_seed`), as `supabase db reset` would.
5. Run Supabase's own linter ([splinter](https://github.com/supabase/splinter), pinned commit and SHA-256) against `rb_seed`. Any WARN or ERROR that is not allow-listed fails the run.

What the suites cover (356 assertions in 13 files):

| Suite | Covers |
|---|---|
| `010_schema_guards` | Guards discovered from the catalog: RLS on every table, a PK everywhere, no SECURITY DEFINER in `public`, a pinned `search_path` on every function, no PUBLIC/anon EXECUTE, exact anon / authenticated / service_role grants, `security_invoker` views, every FK indexed, every `auth.users` reference cascading or set-null, no rank/leaderboard columns or functions, flag defaults (OBD and crash detection OFF), `group_rides.invite_code` not readable by riders, the secret/quota/allowlist tables readable by no API role |
| `020_people_rls` | profiles, bikes, consents (append-only, even for the owner role), privacy zones (mask contains the zone, also at worst-case grid corners; re-creating or nudging a zone reproduces the same mask), avatars (Google host only), emergency contacts (E.164, max 5, not even the Worker can read them), devices (`register_device` moves an install between accounts, refuses another rider's push token, keeps at most 10 installs), anonymous sign-ins denied |
| `030_crews_group_rides` | crew RPCs and roles, ownership succession, invite codes, Worker-only group writes, member / stranger / left-member / crew-member visibility, group-ride invite code hidden from the table (only current participants get it via RPC), linking only ACTIVE rides to crews the leader owns or administers, the 18+/live-location backstop on new members (and never on archive upserts), no policy recursion |
| `100_submit_ride` | happy path, generated columns, storage rounding, hidden route ends (200–500 m, stable across re-submits; short rides share nothing), idempotent re-submit, rideId hijack (`42501`), 43 invalid payloads → `VALIDATION_FAILED` with the field path (incl. 1e400 numbers, 3000-level nesting, POSIX time zones, moving > elapsed, string indexes, oversized parts, style scores/bands/shares/lean out of contract), >2 MiB, >2000-point routes, zero-length routes, JSON null → SQL NULL, foreign bike, group injection (`NOT_A_MEMBER`), age and consent gates, daily ride/byte quotas (429) and the storage quota, direct-write denials, rolling profiles (validated too), delete cascade + R2 outbox |
| `110_privacy_zones` | `route_shared` never comes within a zone (lines and vertices), multi-part trimming, re-trim on zone insert/delete restores exactly the same geometry, fully hidden rides, co-members only get trimmed routes, re-creating a home zone gives co-members the identical route, zone-change quota |
| `120_group_style_cards` | join order, bands only, no score/speed/rank anywhere in the output, highlights shared within 3 points, confidence and 2-rider eligibility, unsynced member, restarted rider, left member, withdrawn `ride_recording` consent (empty card, no route), stranger/anon denied |
| `130_personal_stats` | totals as MeasuredValues (Σ sd upper bound, minimum confidence, unknown rides counted and never treated as 0), lean records with their own confidence, filters, local-time weekly buckets with uncertainty and per-trait basis counts, confidence-filtered trait averages, the DPDP inventory, per-user isolation |
| `140_safety_obd` | crash events, OBD snapshots, DTC episodes (one open per code), daily caps, compatibility reports (no full VIN, no URLs in names, rate limit) and the anonymous public aggregate (only bikes with ≥ 3 reporters, month precision) |
| `150_signup_quotas` | closed-beta sign-up allowlist (refused, allowed case-insensitively, opened by an operator), bike and consent quotas (`RATE_LIMITED` 429), quota tables unreadable by every API role |
| `160_core_fixture` | **real core output** (`docs/fixtures/core-payloads.v1.json`, written by core's `CrossModuleFixtureTest`): a pocket ride with `vsBaseline`, a mounted ride, a ride without corners and an IMU-only ride without GNSS go through `submit_ride`; generated columns, corners, style profiles and routes match the payload; the rolling profiles go through `upsert_style_profile`; group cards and personal stats read them. `run-tests.sh` exports `RB_CORE_FIXTURE`, so this suite needs the harness (not `supabase test db`) |
| `200_account_deletion` | erasure leaves the user's id in **no** text/json/uuid column (checked from the catalog, not a hand-written list; this caught the allowlist e-mail), shared history survives, crew succession, R2 keys queued, pseudonymous erasure record with a keyed hash |
| `210_worker_housekeeping` | what the Worker does through PostgREST: segment records and key checks, archive upserts, the outbox claim/complete protocol, retention purge (incl. quota counters), `db_budget`, group-ride eligibility (incl. `rawUploadConsent`), `raw_upload` withdrawal (records deleted, objects + prefix queued) and the consent gate on new segments, flags (no user ids in public rollouts) |
| `300_budget` | size regression: a 148-corner, 1,834-point ride must cost ≤ 100 KB (measured about 86 KB) |

## Schema overview

All tables are in `public`, and every one has RLS. Enumerations are `text` + `CHECK`, not enum types, because enum values cannot be dropped in a migration. Physical quantities are `float8` in SI units with the CONTRACTS unit suffix. Every user reference is `uuid → auth.users(id)`, either `on delete cascade` (owned data) or `set null` (shared history).

| Area | Tables | Notes |
|---|---|---|
| People | `profiles`, `bikes`, `consents`, `privacy_zones`, `emergency_contacts`, `devices` | `profiles` is created by a trigger on `auth.users`. `consents` is append-only, and the view `my_consents_current` shows the latest decision per purpose. `devices` holds the FCM push token (the "device push tokens" table). |
| Rides | `rides`, `ride_corners`, `riding_style_profiles`, `ride_raw_segments` | `rides.summary` is the full RideSummary JSON, and its columns (distance, times, lean, placement, versions...) are **generated** from it, so they cannot drift. Corners are one TOAST-compressed `Corner[]` array per ride. Raw sensor files live in R2; `ride_raw_segments` records their keys. |
| Groups | `crews`, `crew_members`, `group_rides`, `group_ride_members`, `group_ride_events` | Crews are persistent riding groups. A group ride is one live session; it is written by the Worker and can be linked to a crew. |
| Safety and bike health | `crash_events`, `obd_snapshots`, `dtc_events`, `obd_compat_reports` (+ view `obd_compat_summary`) | Only sparse OBD snapshots are stored (3–5 per ride), never the 1 Hz stream. Compatibility reports are a community "which PIDs work on which bike" base, exposed only as an aggregate without user ids, for bikes reported by at least 3 riders, dated to the month. |
| Config | `feature_flags` | Readable by everyone; `obd_bike_health` and `crash_detection` default to off. `rollout` may never contain user ids or e-mail addresses (CHECK). |
| Internal (`private`, not exposed, no API role can read them) | `r2_delete_outbox`, `erasure_log`, `server_secrets`, `quota_limits`, `usage_counters`, `signup_allowlist`, `app_settings` | The R2 keys still to delete; the pseudonymous erasure records; the per-database HMAC key (generated by the migration, never in git); the tunable per-rider quotas and their daily counters; the closed-beta sign-up allowlist and mode. |

Ownership is enforced by the structure, not just by policies:
- `rides (bike_id, user_id) → bikes (id, user_id)`: a ride can only use the rider's own bike.
- `rides (group_ride_id, user_id) → group_ride_members`: a ride can only join a group ride its rider is a member of. Without this, anyone could inject a style card into a stranger's group.
- `ride_raw_segments.object_key` must be exactly `raw/{ride owner}/{ride id}/{index:04d}.rbr`.

### RPC functions

| Function | Caller | Purpose |
|---|---|---|
| `submit_ride(p_payload)` | rider | The only write path into rides (CONTRACTS §10). Idempotent on `rideId`. Validates the payload (every numeric range the schema reads, IANA time zones only, part sizes, the style profile's scores/bands/shares/lean), gates on 18+ and `ride_recording` consent, enforces the quotas below, rounds corner numbers for storage, quantises the route to 6 decimals and computes `route_shared` (hidden ends, then privacy zones). |
| `upsert_style_profile(p_profile)` | rider | ROLLING_30D / ALL_TIME profiles computed on the device, validated like per-ride ones, ≤ 50 per day |
| `get_group_style_cards(p_group_ride_id)` | members | Shared group analysis: one card per member in join order, bands not scores, no speeds, shared highlights. Members whose `ride_recording` consent is withdrawn show an empty card. |
| `get_group_ride_routes(p_group_ride_id)` | members | Each member's privacy-trimmed route as GeoJSON, in join order (null after a `ride_recording` withdrawal) |
| `get_group_ride_invite_code(p_group_ride_id)` | current participants | The invite code of an ACTIVE ride, to share it (`group_rides.invite_code` is not readable from the table) |
| `get_personal_stats(...)`, `get_personal_trends(...)` | rider | Progress against the rider's own history (no speed aggregates). Distance and elevation totals are MeasuredValues `{value, confidence, sd}`, with counts of rides whose value is unknown. |
| `get_my_data_inventory()` | rider | DPDP §11 summary of the data held about the caller |
| `register_device(...)` | rider | Registers an install and its push token. Moves an install between accounts (same phone), refuses another rider's push token (`CONFLICT`), keeps the rider's 10 most recent installs. |
| `create_crew`, `join_crew`, `set_crew_member_role`, `rotate_crew_invite_code`, `get_crew_members`, `link_group_ride_to_crew` | rider | Crews. Only an ACTIVE ride can be linked, by its leader, to a crew they own or administer; unlinking is always allowed. |
| `claim_r2_deletes`, `complete_r2_deletes`, `purge_expired`, `db_budget`, `group_ride_eligibility` | Worker only | Housekeeping, and the DPDP gates: `group_ride_eligibility` returns `{adultConfirmed, groupLocationSharingConsent, rawUploadConsent}` |

Errors use the CONTRACTS §12 codes. A function raises SQLSTATE `PGRST` with the §12 body, and PostgREST turns it into that HTTP status and body. supabase-js then shows `error.code === 'VALIDATION_FAILED'`, and so on. Ownership violations stay `42501`.

## RLS model

- **Deny by default.** The first migration revokes Supabase's default grants on `public`, so a new table or function is reachable by nobody until a migration grants it. Every function also revokes PUBLIC EXECUTE explicitly. `010_schema_guards` fails if one is forgotten.
- **Roles.** `anon` can read only `feature_flags` and `obd_compat_summary`. `authenticated` (a signed-in rider) reads and writes their own rows, with one policy per operation, `auth.uid()` wrapped as `(select auth.uid())` so it is evaluated once per query (18× faster, measured), and an index on every policy column. `service_role` (the Worker's secret key) gets exactly the grants CONTRACTS §9 lists: the group-ride tables, `ride_raw_segments`, read access to `rides`, `profiles` and `devices`, and flag writes. It has no access to emergency contacts, consents or anything else.
- **No anonymous sign-ins.** They are off in `config.toml`. As defence in depth, every table also has a `restrictive` policy that refuses JWTs with `is_anonymous = true`.
- **Elevated code lives in `private`.** That schema is not exposed by PostgREST. An RPC that must read across users (group cards, crew rosters) is a `public` SECURITY INVOKER wrapper around a SECURITY DEFINER function in `private`, with `search_path = ''` and fully qualified names. Group membership checks also go through `private` helpers, because a policy on `group_ride_members` that queried `group_ride_members` would recurse.
- **Write paths.** Riders never insert into `rides`, `ride_corners`, `group_*` or `devices` directly. They go through `submit_ride`, the crew RPCs, `register_device`, and the Worker.
- **Co-members** see group-ride rows, the roster and events (the events are for participants only, because they can hold SOS locations). They see each other's names, style cards and trimmed routes only through the RPCs. They never read each other's `rides` or `profiles` rows.

| Table | anon | owner | co-member / crew | Worker |
|---|---|---|---|---|
| profiles | – | select, update | names via RPCs | select |
| bikes, privacy_zones, emergency_contacts, crash_events, dtc_events | – | select/insert/update/delete | – | – |
| consents | – | select, insert (append-only) | – | – |
| devices | – | select, update, delete; insert via RPC | – | select |
| rides | – | select, delete, update `title`/`bike_id`; insert via `submit_ride` | via RPCs only | select |
| ride_corners, riding_style_profiles | – | select (+ delete profiles) | via RPCs only | – |
| ride_raw_segments | – | select | – | all; a segment of a rider without `raw_upload` consent is not recorded and its object is queued for deletion |
| group_rides | – | select every column except `invite_code` (member, ex-member, or linked crew) | select (same columns) | all |
| group_ride_members | – | select (member, ex-member, or linked crew) | select | all; new members of ACTIVE rides need 18+ and live-location consent (trigger) |
| group_ride_events | – | select (participants only) | select | all |
| crews, crew_members | – | select; role-based update/delete; writes via RPCs | select | – |
| obd_snapshots, obd_compat_reports | – (summary view: read) | select, insert, delete | – | – |
| feature_flags | select | select | select | select, insert, update |

## Privacy and DPDP

- **Hidden ends (privacy by default).** Zones are opt-in, yet rides usually start and end at home, and group members can be strangers. So `route_shared` always loses a head and a tail of 200–500 m each, measured along the route in its UTM zone. The lengths come from HMAC(server key, ride id): fixed per ride, so re-submits and zone re-trims cut the same lengths and nothing can be averaged out, and unpredictable to co-members, who know the ride id but not the key. A ride shorter than its two hidden ends shares no route.
- **Privacy zones.** The shared copy of a route (`route_shared`) is then the route minus the rider's zones. It is the only geometry anyone else ever gets. Each zone has a mask that still contains the true zone: the centre snapped to a 0.0005° grid point g, then a circle enlarged by 25–75 % of the radius plus 40 m (the worst snap distance is 39.3 m) and offset from g, all drawn from HMAC(server key, user, g, radius). Re-creating a zone, or nudging it within its grid cell, therefore reproduces the SAME mask: a co-member watching routes before and after such edits gets no second, independent mask to intersect with the first. With plain zones, 95 % of home locations could be recovered (Hassan et al., USENIX Security 2018). PostGIS buffers are inscribed polygons, so the mask radius is also inflated by 1/cos(π/32) + 1 m. Adding, moving or deleting a zone re-trims every one of the rider's rides (at most 30 zone changes a day).
- **Consent and age.** `submit_ride` and `upsert_style_profile` require `profiles.adult_confirmed` and a granted `ride_recording` consent. Consents are append-only, with `notice_version` and `notice_sha256` as proof of which notice text was shown. The Worker checks `group_ride_eligibility` before a rider creates or joins a group ride (18+ and live-location consent), and a trigger refuses a new member of an ACTIVE ride who fails either check (archive upserts and ENDED rides are exempt, so a later withdrawal can never break the archive).
- **Withdrawal (DPDP §6(4)/(6)).** Appending a `granted = false` row stops the processing:
  - `ride_recording`: no more submissions, and co-members no longer see the rider's style card or route (checked at read time, so a re-grant restores them). The rider's own rides stay until they delete them or their account.
  - `raw_upload`: the rider's segment records are deleted, each object and the prefix `raw/{userId}/` are queued for deletion from R2, and a segment recorded later without consent is dropped and its object queued instead of being orphaned. `group_ride_eligibility` reports `rawUploadConsent` so the Worker can refuse to presign.
  - `group_location_sharing`: new joins are refused (Worker check plus trigger). Removing the rider from a ride in progress is the Worker's job (see Known limitations).
- **Erasure.** `DELETE /v1/me` in the Worker ends by deleting the `auth.users` row, and the database does the rest in the same transaction:
  - all owned rows cascade;
  - group-ride events about the user are deleted, and their id inside other events' payloads becomes the nil UUID;
  - shared references become NULL, so the other riders keep their group history and crews;
  - the R2 prefix `raw/{userId}/` is queued for deletion;
  - the rider's beta invitation (their e-mail address in `signup_allowlist`) is removed;
  - an erasure record (HMAC-SHA256 of the id under the server key, plus counts) is kept for 365 days. It is **pseudonymous**, not anonymous: whoever can read `private.server_secrets` can link it to a known id (which is how "did you erase me?" is answered); someone holding only an old user id, or a copy of the log, cannot. The DPDP notes for the lawyer must describe it that way.

  The same happens if an operator deletes the user in the dashboard.
- **Retention.** `purge_expired()` removes group-ride events (which can hold SOS locations) and erasure records older than 365 days. pg_cron schedules it daily on Supabase.
- **Legal check needed:** whether DPDP Rules 6(1)(e) and 8(3) require keeping one year of logs is unresolved. The research could only read search snippets (db.md §1.9).

## Free-tier protection

One account must never be able to fill the 500 MB database: Supabase then puts the whole project into read-only mode for every rider. Measured before this protection, one junk ride cost 2.0 MB, so about 250 calls from one Google account would have done it.

- **Closed-beta sign-up.** Google sign-in is open to any Google account, so the sign-up trigger refuses addresses that are not in `private.signup_allowlist` (Supabase Auth then reports "Database error saving new user"). Operator steps, in the SQL editor:
  ```sql
  insert into private.signup_allowlist (email, note) values ('rider@gmail.com', 'beta wave 1');
  update private.app_settings set value = 'open' where key = 'signup_mode';   -- later, to open sign-up
  ```
  Add the founder's own address before the first sign-in.
- **Part caps in `submit_ride`.** Summary ≤ 48 KiB of JSON (a long ride's is ~10 KB), each corner ≤ 4 KiB (~0.9 KB real), style profile ≤ 16 KiB (~2 KB real), corners nested at most 6 levels, whole payload ≤ 2 MiB.
- **Per-rider quotas** (`private.quota_limits`, tunable without a migration; daily ones reset at 00:00 UTC; `RATE_LIMITED` 429 with `details.limit`, `max` and `retryAfterS`):

  | Quota | Limit |
  |---|---|
  | `ridesPerDay` / `rideSubmitsPerDay` / `rideSubmitBytesPerDay` | 30 new rides / 200 calls / 16 MiB of payload (re-submits rewrite every row, leaving dead tuples until vacuum) |
  | `rideStorageBytesPerUser` | 24 MiB of stored rides, corners and style profiles (about 280 long rides); over it, `FORBIDDEN` with `details.reason = STORAGE_QUOTA_EXCEEDED` |
  | `styleProfileUpsertsPerDay`, `privacyZoneChangesPerDay` | 50, 30 |
  | `consentsPerDay`, `crashEventsPerDay`, `obdSnapshotsPerDay`, `dtcEventsPerDay` (rolling 24 h) | 100, 20, 100, 100 |
  | `bikesPerUser`, `devicesPerUser` | 20 (`23514`), 10 (the oldest install is evicted) |

  Existing caps stay: 10 privacy zones, 5 emergency contacts, 20 OBD compatibility reports a day, 20 owned crews, 100 crew members.

## Free-tier size budget

These figures were measured by `300_budget` on PG 16 with `pg_total_relation_size` (indexes and TOAST included). They are the marginal cost per ride, after warm-up.

| Ride | Database space |
|---|---|
| Long: 3 h 12 min, 148 corners, 1,834-point route, 7.3 KB polyline | **≈ 86 KB** (corners ≈ 0.23 KB each) |
| Typical: 60 corners, 900-point route (one-off measurement, same method) | **≈ 47 KB** |

- **Usable space** is about 350 MB. That is the 500 MB limit, minus the ~60 MB project baseline, minus PostGIS's ~7 MB, minus 20 % headroom.
- **Ride capacity** is about 7,400 typical rides, or about 4,000 long ones. A 15-rider beta riding 3 times a week fills it in roughly 3 years.
- **Other tables** are small. A group ride's archive is about 60 KB, and OBD snapshots are about 2 KB per ride.
- **Corner layout.** A row per corner would cost 2.06 KB per corner (research measurement), about 9× more, because rows under the ~2 KB TOAST threshold are never compressed.
- **Monitoring.** `db_budget()` reports the size against the 350 MB alert level. The Worker's daily cron logs it, and that call also counts as the database activity that stops a free project being paused after 7 idle days.
- **Egress (5 GB/month).** List views should select explicit columns. Never fetch `summary`, `route` or corners in lists.

## Applying with the Supabase CLI from GitHub Actions

These settings cannot be set by migrations. Set them once in the hosted project:
- **Region:** ap-south-1 (Mumbai).
- **Postgres version:** 17. It must equal `db.major_version` in `config.toml`.
- **Asymmetric JWT signing keys (ES256)**, as CONTRACTS §9 requires.
- **Google provider:** enabled, with the Web client id and the Android client id(s).
- **Anonymous sign-ins:** off.
- **Email sign-up:** off.
- **Data API exposed schemas:** `public` only.

The workflow below belongs in `.github/workflows/db.yml`, which is outside this folder. It tests on PostgreSQL 16 and 17, then pushes the migrations on `main`.

```yaml
name: db
on:
  push:
    branches: [main]
    paths: ["backend/db/**"]
  pull_request:
    paths: ["backend/db/**"]
jobs:
  test:
    runs-on: ubuntu-24.04
    strategy:
      matrix:
        pg: [16, 17]
    steps:
      - uses: actions/checkout@v4
      - name: Install PostgreSQL ${{ matrix.pg }}, PostGIS and pgTAP (PGDG repository)
        run: |
          sudo apt-get update
          sudo apt-get install -y postgresql-common
          sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
          sudo apt-get install -y postgresql-${{ matrix.pg }} postgresql-${{ matrix.pg }}-postgis-3 \
            postgresql-${{ matrix.pg }}-pgtap libtap-parser-sourcehandler-pgtap-perl
      - run: PG_MAJOR=${{ matrix.pg }} backend/db/harness/run-tests.sh
  deploy:
    needs: test
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-24.04
    environment: production          # require a manual approval on this environment
    env:
      SUPABASE_ACCESS_TOKEN: ${{ secrets.SUPABASE_ACCESS_TOKEN }}
      SUPABASE_DB_PASSWORD: ${{ secrets.SUPABASE_DB_PASSWORD }}
      SUPABASE_PROJECT_ID: ${{ secrets.SUPABASE_PROJECT_ID }}
    steps:
      - uses: actions/checkout@v4
      - uses: supabase/setup-cli@v1
        with:
          version: 2.119.0
      - run: supabase link --project-ref "$SUPABASE_PROJECT_ID" --workdir backend/db
      - run: supabase db push --workdir backend/db --dry-run
      - run: supabase db push --workdir backend/db
```

- **Migrations are append-only once pushed.** Change the schema with a new timestamped file (`supabase migration new <name> --workdir backend/db`), never by editing a pushed one.
- **`db push` never runs `seed.sql`.**
- **Locally with Docker:** `supabase start --workdir backend/db`, then `supabase db reset --workdir backend/db` (migrations plus seed), then `supabase test db --workdir backend/db`.
- **Backups.** The free plan has none. Run a weekly `supabase db dump --workdir backend/db` from a scheduled workflow and encrypt the output (age or GPG) before storing it. It contains personal data.

## Known limitations

- The migrations were edited in place by the audit fixes. Nothing has been pushed to a hosted project yet (supabase.com is blocked here); once anything is pushed, further changes must go in new migration files.
- **Follow-ups outside this folder** (the database only provides the data and the backstops):
  - Done in the integration review: the Worker checks `rawUploadConsent` before presigning `POST /v1/rides/{id}/raw-segments` (403 `CONSENT_REQUIRED`); the DB backstop still covers a consent withdrawn while an upload URL is live.
  - Worker: re-check `group_ride_eligibility` when a rider (re)connects the WebSocket, so a rider who withdrew live-location consent mid-ride stops sending and receiving positions; the app should also leave the ride when the consent is withdrawn.
  - Done: the Worker's hourly cron calls `db_budget()` once a day (03:17 UTC) and logs `db_budget.alert` above `alertAtBytes`.
  - App: select explicit `group_rides` columns (`select=*` now fails because `invite_code` is not granted) and use `get_group_ride_invite_code`; handle `RATE_LIMITED` / `STORAGE_QUOTA_EXCEEDED`; send an IANA time zone (`ZoneId.systemDefault()` can be a `GMT+05:30` custom id when the user set a manual offset, which `submit_ride` refuses).

- The tests run against a shim of Supabase's `auth` schema, not a real Supabase stack, because this machine has no Docker. The SQL is the same and the files are `supabase test db`-compatible (except `160_core_fixture`, which reads the fixture path from the harness), but `supabase db reset` / `db push` against a real project has not been run from here (supabase.com is blocked). `config.toml` was loaded and type-checked by Supabase CLI 2.119.0.
- Tested locally on PostgreSQL 16.14 + PostGIS 3.4.2. Supabase uses 17 + PostGIS 3.3.7. Only functions available in PostGIS ≤ 3.3 are used. The PG 17 CI job above has not been run yet.
- The pg_cron schedule is created only where pg_cron exists (Supabase). Locally the purge function is tested by calling it directly.
- Splinter reports one INFO-level finding: the `ride_corners (ride_id, user_id)` foreign key is served by the primary key on `ride_id`, which splinter does not recognise. `010_schema_guards` accepts a unique index on a subset of the FK columns as covering.
