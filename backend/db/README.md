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

What the suites cover (281 assertions in 12 files):

| Suite | Covers |
|---|---|
| `010_schema_guards` | Guards discovered from the catalog: RLS on every table, a PK everywhere, no SECURITY DEFINER in `public`, a pinned `search_path` on every function, no PUBLIC/anon EXECUTE, exact anon / authenticated / service_role grants, `security_invoker` views, every FK indexed, every `auth.users` reference cascading or set-null, no rank/leaderboard columns or functions, flag defaults (OBD and crash detection OFF) |
| `020_people_rls` | profiles, bikes, consents (append-only, even for the owner role), privacy zones (mask contains the zone, fixed per zone), emergency contacts (E.164, max 5, not even the Worker can read them), devices (`register_device` moves an install between accounts), anonymous sign-ins denied |
| `030_crews_group_rides` | crew RPCs and roles, ownership succession, invite codes, Worker-only group writes, member / stranger / left-member / crew-member visibility, no policy recursion |
| `100_submit_ride` | happy path, generated columns, storage rounding, idempotent re-submit, rideId hijack (`42501`), 14 invalid payloads → `VALIDATION_FAILED` with the field path, >2 MiB, >2000-point routes, zero-length routes, JSON null → SQL NULL, foreign bike, group injection (`NOT_A_MEMBER`), age and consent gates, direct-write denials, rolling profiles, delete cascade + R2 outbox |
| `110_privacy_zones` | `route_shared` never comes within a zone (lines and vertices), multi-part trimming, re-trim on zone insert/delete, fully hidden rides, co-members only get trimmed routes |
| `120_group_style_cards` | join order, bands only, no score/speed/rank anywhere in the output, highlights shared within 3 points, confidence and 2-rider eligibility, unsynced member, restarted rider, left member, stranger/anon denied |
| `130_personal_stats` | totals with a root-sum-square distance uncertainty, filters, local-time weekly buckets, confidence-filtered trait averages, the DPDP inventory, per-user isolation |
| `140_safety_obd` | crash events, OBD snapshots, DTC episodes (one open per code), compatibility reports (no full VIN, rate limit) and the anonymous public aggregate |
| `200_account_deletion` | erasure leaves the user's id in **no** text/json/uuid column (checked from the catalog, not a hand-written list), shared history survives, crew succession, R2 keys queued, non-identifying erasure record |
| `210_worker_housekeeping` | what the Worker does through PostgREST: segment records and key checks, archive upserts, the outbox claim/complete protocol, retention purge, `db_budget`, group-ride eligibility, flags |
| `300_budget` | size regression: a 148-corner, 1,834-point ride must cost ≤ 100 KB (measured about 86 KB) |

## Schema overview

All tables are in `public`, and every one has RLS. Enumerations are `text` + `CHECK`, not enum types, because enum values cannot be dropped in a migration. Physical quantities are `float8` in SI units with the CONTRACTS unit suffix. Every user reference is `uuid → auth.users(id)`, either `on delete cascade` (owned data) or `set null` (shared history).

| Area | Tables | Notes |
|---|---|---|
| People | `profiles`, `bikes`, `consents`, `privacy_zones`, `emergency_contacts`, `devices` | `profiles` is created by a trigger on `auth.users`. `consents` is append-only, and the view `my_consents_current` shows the latest decision per purpose. `devices` holds the FCM push token (the "device push tokens" table). |
| Rides | `rides`, `ride_corners`, `riding_style_profiles`, `ride_raw_segments` | `rides.summary` is the full RideSummary JSON, and its columns (distance, times, lean, placement, versions...) are **generated** from it, so they cannot drift. Corners are one TOAST-compressed `Corner[]` array per ride. Raw sensor files live in R2; `ride_raw_segments` records their keys. |
| Groups | `crews`, `crew_members`, `group_rides`, `group_ride_members`, `group_ride_events` | Crews are persistent riding groups. A group ride is one live session; it is written by the Worker and can be linked to a crew. |
| Safety and bike health | `crash_events`, `obd_snapshots`, `dtc_events`, `obd_compat_reports` (+ view `obd_compat_summary`) | Only sparse OBD snapshots are stored (3–5 per ride), never the 1 Hz stream. Compatibility reports are a community "which PIDs work on which bike" base, exposed only as an aggregate without user ids. |
| Config | `feature_flags` | Readable by everyone; `obd_bike_health` and `crash_detection` default to off. |
| Internal (`private`, not exposed) | `r2_delete_outbox`, `erasure_log` | The R2 keys still to delete, and the non-identifying erasure records. |

Ownership is enforced by the structure, not just by policies:
- `rides (bike_id, user_id) → bikes (id, user_id)`: a ride can only use the rider's own bike.
- `rides (group_ride_id, user_id) → group_ride_members`: a ride can only join a group ride its rider is a member of. Without this, anyone could inject a style card into a stranger's group.
- `ride_raw_segments.object_key` must be exactly `raw/{ride owner}/{ride id}/{index:04d}.rbr`.

### RPC functions

| Function | Caller | Purpose |
|---|---|---|
| `submit_ride(p_payload)` | rider | The only write path into rides (CONTRACTS §10). Idempotent on `rideId`. Validates the payload, gates on 18+ and `ride_recording` consent, rounds corner numbers for storage, quantises the route to 6 decimals and trims `route_shared` by the rider's privacy zones. |
| `upsert_style_profile(p_profile)` | rider | ROLLING_30D / ALL_TIME profiles computed on the device |
| `get_group_style_cards(p_group_ride_id)` | members | Shared group analysis: one card per member in join order, bands not scores, no speeds, shared highlights |
| `get_group_ride_routes(p_group_ride_id)` | members | Each member's privacy-trimmed route as GeoJSON, in join order |
| `get_personal_stats(...)`, `get_personal_trends(...)` | rider | Progress against the rider's own history (no speed aggregates) |
| `get_my_data_inventory()` | rider | DPDP §11 summary of the data held about the caller |
| `register_device(...)` | rider | Registers an install and its push token |
| `create_crew`, `join_crew`, `set_crew_member_role`, `rotate_crew_invite_code`, `get_crew_members`, `link_group_ride_to_crew` | rider | Crews |
| `claim_r2_deletes`, `complete_r2_deletes`, `purge_expired`, `db_budget`, `group_ride_eligibility` | Worker only | Housekeeping and the DPDP gate for joining a group ride |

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
| ride_raw_segments | – | select | – | all |
| group_rides, group_ride_members | – | select (member, ex-member, or linked crew) | select | all |
| group_ride_events | – | select (participants only) | select | all |
| crews, crew_members | – | select; role-based update/delete; writes via RPCs | select | – |
| obd_snapshots, obd_compat_reports | – (summary view: read) | select, insert, delete | – | – |
| feature_flags | select | select | select | select, insert, update |

## Privacy and DPDP

- **Privacy zones.** The shared copy of a route (`route_shared`) is the route minus the rider's zones. It is the only geometry anyone else ever gets. Each zone has a fixed mask drawn once from a CSPRNG: a circle enlarged by 25–75 % of its radius and offset at random, which still contains the true zone. With plain zones, 95 % of home locations could be recovered (Hassan et al., USENIX Security 2018). PostGIS buffers are inscribed polygons, so the mask radius is also inflated by 1/cos(π/32) + 1 m. Adding, moving or deleting a zone re-trims every one of the rider's rides.
- **Consent and age.** `submit_ride` and `upsert_style_profile` require `profiles.adult_confirmed` and a granted `ride_recording` consent. Consents are append-only, with `notice_version` and `notice_sha256` as proof of which notice text was shown. The Worker can check `group_ride_eligibility` before a rider joins a group ride (live location consent).
- **Erasure.** `DELETE /v1/me` in the Worker ends by deleting the `auth.users` row, and the database does the rest in the same transaction:
  - all owned rows cascade;
  - group-ride events about the user are deleted, and their id inside other events' payloads becomes the nil UUID;
  - shared references become NULL, so the other riders keep their group history and crews;
  - the R2 prefix `raw/{userId}/` is queued for deletion;
  - a non-identifying erasure record (SHA-256 of the id plus counts) is kept for 365 days.

  The same happens if an operator deletes the user in the dashboard.
- **Retention.** `purge_expired()` removes group-ride events (which can hold SOS locations) and erasure records older than 365 days. pg_cron schedules it daily on Supabase.
- **Legal check needed:** whether DPDP Rules 6(1)(e) and 8(3) require keeping one year of logs is unresolved. The research could only read search snippets (db.md §1.9).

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

- The tests run against a shim of Supabase's `auth` schema, not a real Supabase stack, because this machine has no Docker. The SQL is the same and the files are `supabase test db`-compatible, but `supabase db reset` / `db push` against a real project has not been run from here (supabase.com is blocked). `config.toml` was loaded and type-checked by Supabase CLI 2.119.0.
- Tested locally on PostgreSQL 16.14 + PostGIS 3.4.2. Supabase uses 17 + PostGIS 3.3.7. Only functions available in PostGIS ≤ 3.3 are used. The PG 17 CI job above has not been run yet.
- The pg_cron schedule is created only where pg_cron exists (Supabase). Locally the purge function is tested by calling it directly.
- Splinter reports one INFO-level finding: the `ride_corners (ride_id, user_id)` foreign key is served by the primary key on `ride_id`, which splinter does not recognise. `010_schema_guards` accepts a unique index on a subset of the FK columns as covering.
