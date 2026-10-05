# backend/worker

This is the live group-ride backend for Ride Buddy. It is a stateless **Cloudflare Worker** (HTTP API, auth, validation, rate limiting, R2 presigning) in front of one **GroupRide Durable Object** per group ride. The Durable Object uses SQLite storage and Hibernatable WebSockets.

- Contracts: [`docs/CONTRACTS.md`](../../docs/CONTRACTS.md) §7 (live protocol), §8 (HTTP API), §9 (auth), §12 (errors). This README summarises them and never overrides them.
- Research and sources: [`docs/research/worker.md`](../../docs/research/worker.md).

## Layout

```
src/index.ts              Worker entry: router, auth, rate limits, error mapping; exports GroupRide
src/env.ts                bindings, vars and secrets
src/auth/jwt.ts           Supabase JWT verification (jose, remote JWKS with cache/cooldown)
src/http/                 HTTP handlers: group rides, raw segments, account deletion, WS upgrade
src/group/GroupRide.ts    the Durable Object (protocol state machine, alarms, push, archive)
src/group/drift.ts        drift-from-group detector (pure)
src/group/redact.ts       privacy rules for events: live-erasure redaction, archive minimisation (pure)
src/group/protocol.ts     client frame schemas and server frame builders (pure)
src/group/store.ts        SQLite schema and repository (write-cost aware)
src/group/*.ts            presence, backlog paging, push queue, archive, views, limits
src/quota/UserQuota.ts    per-user daily quotas (Durable Object): group rides created, raw uploads
src/housekeeping/         hourly cron: R2 delete-outbox drain, daily Supabase budget check
src/push/fcm.ts           FCM HTTP v1 client (service-account JWT, token cache, error mapping)
src/r2/presign.ts         SigV4 presigned PUT/GET for R2 (aws4fetch)
src/supabase/rest.ts      PostgREST and Auth Admin client (secret key)
src/lib/                  validation, clock, UUIDv7, text cleaning, token bucket, errors, logs
test/unit/                Node tests of the pure modules
test/workers/             workerd integration tests (real Worker + Durable Object + R2, faked Supabase/FCM)
```

## HTTP API (CONTRACTS §8)

Every endpoint except `/v1/health` requires `Authorization: Bearer <Supabase access token>`. Errors use `{ "error": { "code", "message", "details" } }`.

| Method and path | Purpose |
|---|---|
| `GET /v1/health` | `{ok, version, serverTimeMs}` |
| `POST /v1/group-rides` | Create. The caller becomes LEADER. Returns `{groupRide, inviteCode, wsUrl}`. 403 `FORBIDDEN` without the 18+ confirmation or the live-location consent; 429 after 20 rides per UTC day |
| `POST /v1/group-rides/join` | Join by invite code (case-insensitive, idempotent). Returns 404 `INVITE_NOT_FOUND`, 410 `RIDE_ENDED`, 409 `GROUP_FULL`, or 403 `FORBIDDEN` for a removed member or a rider without the 18+ confirmation or the live-location consent |
| `GET /v1/group-rides/{id}` | Ride and members in join order, with live status. Falls back to the Supabase archive once the object has deleted its storage |
| `PATCH /v1/group-rides/{id}` | Leader only: `name`, `driftThresholdM`, `offlineAlertAfterS` |
| `PUT /v1/group-rides/{id}/members/{userId}/role` | Leader only. Making someone LEADER demotes the caller |
| `DELETE /v1/group-rides/{id}/members/{userId}` | The leader removes anyone, or a member removes themself. Sockets are closed with 4003 or 1000 |
| `POST /v1/group-rides/{id}/end` | Leader only, idempotent |
| `GET /v1/group-rides/{id}/ws` | WebSocket upgrade, subprotocol `ridebuddy.v1` |
| `POST /v1/rides/{rideId}/raw-segments` | Presigned R2 PUT (15 min). Signs content-type, content-length and **content-md5**. Needs the caller's `rides` row (409 `RIDE_NOT_SYNCED`), a current `raw_upload` consent (403 `FORBIDDEN`, `details.reason` `CONSENT_REQUIRED`, read with `group_ride_eligibility().rawUploadConsent`) and fits a daily quota (429) |
| `POST /v1/rides/{rideId}/raw-segments/complete` | Verifies size and MD5 through the R2 binding, then upserts `ride_raw_segments` |
| `GET /v1/rides/{rideId}/raw-segments/{index}` | Presigned R2 GET |
| `DELETE /v1/rides/{rideId}/raw-segments` | Deletes the ride's objects and rows |
| `DELETE /v1/me` | DPDP erasure. Needs `X-Confirm-Delete: <userId>`. 202 when done; 503 with `details.remaining: true` when it needs another call |

Raw-segment upload, from the client side:

0. Submit the ride summary (`submit_ride`) first: URLs are signed only for a ride the caller owns.
1. Compute the MD5 (base64) and SHA-256 of the file.
2. Call `POST …/raw-segments` with `{segmentIndex, sizeBytes, sha256, contentMd5, formatVersion: "1.0"}`.
3. `PUT` the bytes to `uploadUrl` with **exactly** the returned `headers`.
4. Call `…/complete`.

Account erasure (`DELETE /v1/me`) runs in this order, and every step is idempotent:
1. It purges `raw/{userId}/` from R2.
2. It erases the user from each ACTIVE group ride they have not left, because live data about them is still flowing there. Each erasure sets `left_at` on their membership row, so a retry continues where the previous call stopped instead of repeating it.
   - In each ride the object also redacts what it still holds: the user's name, positions, notes and style card disappear from the retained events, alerts and regroup points, and their id becomes the nil UUID. Events keep their `sseq`, so a client's `resync` never sees a gap.
3. It clears the user's quota object, then deletes the Supabase auth user. Rows cascade, and the DB's erasure trigger scrubs history that was already archived.

Ended rides need no call: their object deletes its storage 24 h after the end, and its archive skips any member whose account no longer exists. Each call stays within 45 subrequests (the Free plan allows 50), so a large purge answers 503 `remaining` and the client calls again.

Rate limits: 60 requests/min per user, plus 30 failed authentications/min per IP. Successful requests are never limited per IP, because Indian mobile carriers put many riders behind one CGNAT address. Both limits are per isolate and best effort. If an `HTTP_RATE_LIMITER` [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) is configured, it replaces the per-user bucket.

Daily quotas: the operations that consume account-wide free tiers are capped exactly, per user and per UTC day, by the `UserQuota` Durable Object (one per user, one request and about one row write per call):
- 20 group rides created;
- 150 distinct raw objects and 768 MiB presigned. Re-signing the same segment counts once, at its largest size.

Over a quota the answer is 429 `RATE_LIMITED`, with `details.limit` and a `Retry-After` that points to 00:00 UTC.

Group-ride eligibility (DPDP): create and join call `group_ride_eligibility(p_user_id)` (one subrequest) and refuse with 403 `FORBIDDEN`, `details.reason` `ADULT_CONFIRMATION_REQUIRED` or `CONSENT_REQUIRED`.

## Live protocol (CONTRACTS §7)

1. Connect with `Authorization` and `Sec-WebSocket-Protocol: ridebuddy.v1`.
2. Within 10 s, send `hello` (protocol 1, `lastSseq`, push token). If not, the server closes with 4008.
3. The server answers with `welcome`, a full snapshot: members in join order, active alerts, regroup points and config. Missed events follow as `backlog` pages (≤ 100 events, ≤ 64 KiB) when `0 < lastSseq < latestSseq`.

Client frames:
- `pos`: 1 Hz while moving, every 5 s while stopped. No ack. The latest wins.
- Control frames, each with a `cseq` and exactly one `ack`: `stop_request`, `sos`, `alert_ack`, `alert_cancel`, `regroup_set`, `regroup_clear`, `config_update`, `resync`, `leave`, `end_ride`, `signal`, `style_card_share`.

Server frames:
- `positions`: coalesced, at most 1/s, never echoing a rider's own position.
- `event`: durable, with a gapless per-ride `sseq`.
- `ack` and `error`.
- The literal `"ping"` gets `"pong"` from the runtime without waking the object.

Server behaviour:
- **Presence.** STALE at 15 s of silence. OFFLINE at 30 s, and the socket is closed with 1001, since half-open mobile TCP never sends a close. An `OFFLINE` alert is raised at 120 s offline and resolved when the rider reconnects. The auto-answered `ping` counts as a frame.
- **Drift.** Riders are grouped by single-linkage clustering at threshold T (2 km default, 0.5–20 km). The main group is the one with the most riders who are not currently drifted; ties go to the larger group, then to the leader's, then to the lowest join order. With nobody drifted that is simply the largest group. This keeps the main group stable: riders of the real group losing their socket in a tunnel can no longer turn a drifted pack into "the group", which used to clear stragglers still kilometres behind and raise the leader's pack. A drifted rider is never cleared against drifted riders only; with no non-drifted rider of the main group in reach, their timers freeze. Fix age is measured on the server clock, corrected by the phone's clock offset from `hello`, so a phone clock that runs fast or slow neither keeps a frozen fix fresh nor makes a live rider look stale. A rider is raised only when `d − u_m − u_g > T`, where `u = hAcc + speed × fixAge`, for 20 s on fresh fixes (≤ 15 s old). The confirm and clear timers count only time observed on fresh fixes. Time with a stale fix (a tunnel), offline, or with fewer than 2 eligible riders is frozen: it is neither counted nor does it reset the timer. It clears when the distance to the non-drifted core is ≤ 0.8 T for 10 s. After a clear there is a 60 s cooldown before a re-raise. A DRIFT the leader has cancelled stays quiet until the rider rejoins. `details.componentId` and `componentSize` let a 7-rider split produce one notification instead of seven.
- **Stop requests.** One active per rider: a new one replaces the old (CANCELLED). They expire after 900 s. They are idempotent on `alertId`. At most 20 can be active, and each rider may send 6 per 10 min (kept on the member record, so reconnecting does not reset it).
- **SOS.** It is never refused and never expires; only the subject or the leader clears it. A rider has at most one active SOS: a new one supersedes the previous one (CANCELLED by the subject) with the newer location. Only the first 3 SOS per rider per 10 min are pushed, so one rider cannot flood the group's phones with alarm-channel notifications.
- **Limits.** `pos` 2/s with a burst of 5. Control frames 20/min. More than 3× the allowance (420 frames) within a 60 s window gets close 4029 at once. The rider's upgrades are then refused with 429 + `Retry-After` for 60 s, doubling for each repeat within an hour, up to 15 min. The penalty is kept on the member record, and each Worker isolate also remembers it, so a reconnect loop costs about one request per attempt instead of hundreds of billed frames. Backlogs (`hello` and `resync`) are limited to one per rider per 10 s: a resync inside that time is acked and its backlog follows after the cooldown, coalesced. Each rider may read at most 6,000 backlog rows per 10 min; beyond that, resync answers `RATE_LIMITED`. 10 malformed frames in 60 s get close 4000. Frames are limited to 8 KiB. A ride holds 30 members, 10 regroup points and 2,000 retained events; older events are pruned, and the backlog then reports `truncated: true`. There is one connection per (ride, user): a new one closes the old with 4010.
- **Membership.** If the leader leaves, leadership passes to the first SWEEP, otherwise to the earliest-joined active member. If no active member is left, the next joiner becomes leader. A member removed by the leader cannot rejoin.
- **Push (FCM HTTP v1).** STOP_REQUEST, SOS, DRIFT and ride end are pushed to members who are not ONLINE and have a push token. Ride end skips the member who ended it. DRIFT pushes go only to LEADER, SWEEP and the subject, and leaders hear about each split only once. `collapse_key` is the alert kind (FCM allows at most 4 per device). SOS is never collapsible. `tag = alertId`. Channels are `sos_alerts` and `group_alerts`. UNREGISTERED tokens are dropped, unless a `hello` already replaced the token while that request was in flight. 429 and 5xx are retried from alarms: SOS every 10 s for 10 min, others with 10 → 80 s backoff, always honouring `Retry-After`.
- **Lifecycle.** A ride auto-ends after 6 h with nobody connected, or 48 h after the first connection. After it ends, the alarm archives the ride, members and events to Supabase, retrying with backoff. The event log is deleted once archived, and all storage 24 h after the end.
  - The archive writes the ride's final name and drift threshold (a leader may have changed them over the socket). Archived payloads carry no rider positions: `member_offline.lastPos` and signal coordinates are nulled, and alerts other than SOS lose their coordinates and position details. An SOS keeps its location as the record of a safety incident. Group-ride events are kept 365 days and every member can read them, so live location must not outlive the ride there (ARCHITECTURE §6).
  - Members who were erased, or whose account no longer exists (no `profiles` row), are never archived. Events about them are dropped, and their id is replaced with the nil UUID inside the remaining payloads, as the DB's `erase_user_data()` does. This also keeps one deleted account from failing the whole archive on the `auth.users` foreign keys.
- **Welcome size.** If the snapshot exceeds 64 KiB, shared style cards are left out first, then members who have left. Alerts and current members are never dropped.
- **Unknown ride ids.** The object creates its SQLite tables on the first write, so a request for an id that does not exist leaves no schema behind.
- **Failure model.** Storage is the source of truth. If any handler throws, its SQLite transaction is rolled back, the in-memory cache is dropped and reloaded on the next event, and the client gets a non-fatal `INTERNAL` error. There is no `setTimeout` or `setInterval` anywhere, enforced by lint and a test, because a pending timer would make the object non-hibernatable and billed by wall clock.

## Scheduled housekeeping

One cron trigger (`17 * * * *`, hourly) runs `src/housekeeping/scheduled.ts`. It uses one of the account's 5 free cron triggers.

- **R2 delete outbox, every hour.** The DB queues an R2 key whenever a reference to raw data is dropped: a deleted segment row (OBJECT), a deleted ride (PREFIX `raw/{user}/{ride}/`, which also covers uploads that were never completed) or a deleted account (PREFIX `raw/{user}/`).
  - The Worker claims entries with `claim_r2_deletes`, deletes the objects through the R2 binding, and confirms with `complete_r2_deletes`.
  - An entry it cannot finish, because of an error or because the 45-subrequest budget ran out partway through a large prefix, is reclaimed by a later run once its 15-min claim expires.
  - Only keys under `raw/` are ever deleted.
  - Without this drain, a ride deleted in the app would leave its raw files in R2 forever.
- **Database budget, daily (the 03:17 UTC run).** `db_budget()` reports the database size. It logs `db_budget.alert` at a warning level at 350 MB, against the 500 MB free limit.
  - The hourly claim call also counts as database activity, so a quiet free project is not paused after 7 idle days.

## Configuration

Bindings (`wrangler.jsonc`): `GROUP_RIDE` (Durable Object, SQLite class `GroupRide`, migration `v1`), `USER_QUOTA` (Durable Object, SQLite class `UserQuota`, migration `v2`) and `RAW_BUCKET` (R2 bucket `ride-buddy-raw`). Cron trigger: `17 * * * *`. Var: `DO_LOCATION_HINT` (default `apac-se`). Optional: `HTTP_RATE_LIMITER` (a Rate Limiting binding; free-plan availability is not stated in the docs).

Secrets (CONTRACTS §8). Set them with `wrangler secret put` or the deploy workflow. Never commit them. Copy `.dev.vars.example` to `.dev.vars` for `wrangler dev`.

| Secret | Value |
|---|---|
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_SECRET_KEY` | `sb_secret_…` (sent on `apikey` only), or the legacy `service_role` JWT |
| `SUPABASE_JWKS_URL` | `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json` |
| `SUPABASE_JWT_ISSUER` | `https://<project-ref>.supabase.co/auth/v1` |
| `R2_ACCOUNT_ID`, `R2_BUCKET` | Cloudflare account id; `ride-buddy-raw` |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | An R2 API token with *Object Read & Write* on that bucket only |
| `FCM_PROJECT_ID` | Firebase project id |
| `FCM_SERVICE_ACCOUNT_JSON` | Service-account JSON with the Firebase Cloud Messaging API role. Push is disabled (logged) if unset |
| `API_PUBLIC_HOST` | Public host used in `wsUrl`, e.g. `api.ridebuddy.app` |

The Supabase project MUST use asymmetric JWT signing keys (ES256). When you rotate keys, publish the standby key at least 20 min before using it: Supabase's edge caches the key set for 10 min, and this Worker caches it for another 10 min.

## Develop and test

```bash
cd backend/worker
pnpm install                 # pnpm 10; npm 10.9 trips over vitest's optional browser peers
pnpm typecheck               # tsc --noEmit for src and tests
pnpm lint                    # eslint (bans timers and node: imports in src)
pnpm test                    # unit (Node) + workers (workerd via @cloudflare/vitest-plugin)
pnpm dev                     # wrangler dev, with .dev.vars
```

- The workerd tests run the real Worker, Durable Object, SQLite and R2 locally. Supabase (PostgREST, Auth Admin, JWKS) and Google (OAuth, FCM) are replaced by in-memory fakes through global `fetch`. Signing keys are generated per run in `vitest.workers.config.ts`.
- Time is driven by `src/lib/clock.ts`, which tests override, and by `runDurableObjectAlarm`.
- WebSocket suites must run with `--max-workers=1 --no-isolate`, a known limitation of the plugin. The `test:workers` script already passes these flags.
- The presign tests compare signatures byte for byte with an independent SigV4 implementation (`@smithy/signature-v4`).

## Deploy (GitHub Actions)

One-time setup in Cloudflare (not possible from the build machine):
1. Create the bucket: `npx wrangler r2 bucket create ride-buddy-raw --location apac`.
2. Create an **R2 API token** (Object Read & Write, this bucket only). Its key id and secret become the `R2_*` secrets.
3. Create a **Cloudflare API token** for CI with *Account › Workers Scripts › Edit* (plus *Workers R2 Storage › Edit* only if CI should manage buckets).
4. Store `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and every secret from the table above as GitHub Actions secrets.

Workflow for the coordinator to place in `.github/workflows/worker.yml` (versions checked on 2026-10-05: checkout v7, pnpm/action-setup v6, setup-node v7, wrangler-action v4.1.3):

```yaml
name: worker
on:
  push:
    branches: [main]
    paths: ["backend/worker/**"]
  pull_request:
    paths: ["backend/worker/**"]
jobs:
  test:
    runs-on: ubuntu-latest
    defaults: { run: { working-directory: backend/worker } }
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
        with: { version: 10.28.0 }
      - uses: actions/setup-node@v7
        with: { node-version: 22, cache: pnpm, cache-dependency-path: backend/worker/pnpm-lock.yaml }
      - run: pnpm install --frozen-lockfile
      - run: pnpm typecheck
      - run: pnpm lint
      - run: pnpm test
  deploy:
    needs: test
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
        with: { version: 10.28.0 }
      - uses: cloudflare/wrangler-action@v4.1.3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          workingDirectory: backend/worker
          packageManager: pnpm
          command: deploy
          secrets: |
            SUPABASE_URL
            SUPABASE_SECRET_KEY
            SUPABASE_JWKS_URL
            SUPABASE_JWT_ISSUER
            R2_ACCESS_KEY_ID
            R2_SECRET_ACCESS_KEY
            R2_ACCOUNT_ID
            R2_BUCKET
            FCM_PROJECT_ID
            FCM_SERVICE_ACCOUNT_JSON
            API_PUBLIC_HOST
        env:
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SUPABASE_SECRET_KEY: ${{ secrets.SUPABASE_SECRET_KEY }}
          SUPABASE_JWKS_URL: ${{ secrets.SUPABASE_JWKS_URL }}
          SUPABASE_JWT_ISSUER: ${{ secrets.SUPABASE_JWT_ISSUER }}
          R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
          R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}
          R2_BUCKET: ${{ secrets.R2_BUCKET }}
          FCM_PROJECT_ID: ${{ secrets.FCM_PROJECT_ID }}
          FCM_SERVICE_ACCOUNT_JSON: ${{ secrets.FCM_SERVICE_ACCOUNT_JSON }}
          API_PUBLIC_HOST: ${{ secrets.API_PUBLIC_HOST }}
```

Deploy notes:
- **A deploy disconnects every WebSocket.** Clients reconnect with full-jitter backoff and recover through `hello` + `backlog`. Avoid deploying during a group ride.
- Durable Object classes and migrations are append-only. Never rename `GroupRide` or `UserQuota`, and never edit migrations `v1` or `v2`; add `v3` instead.
- `pnpm exec wrangler deploy --dry-run --outdir dist` bundles offline. Today it is 229 KiB, or 59 KiB gzipped.

## Free-tier usage

Reference ride (ARCHITECTURE §5): 15 riders, 4 h moving (1 Hz) + 1 h stopped (`pos` every 5 s).

| Resource (free/day) | Per reference ride | Basis |
|---|---|---|
| DO requests (100,000) | **≈ 13.3k**: 226,800 incoming messages ÷ 20 = 11,340, plus 1,800 alarms (one per 10 s while connected), plus < 200 RPC/upgrades | Measured: 9,000 messages and 60 alarms per 10 simulated minutes (`test/workers/budget.test.ts`) |
| DO rows written (100,000) | **≈ 4.4k**: `setAlarm` 1,800 + position snapshots 15 × 150 + ~300 events and members | Measured 75 rows + 60 alarm writes per 10 minutes, with no per-position writes. `WITHOUT ROWID` inserts cost 1 row, verified with `cursor.rowsWritten` |
| DO duration (13,000 GB-s) | ≈ 15–60 GB-s (estimate) | An object that is idle but hibernatable is not billed; no timers anywhere. Not measurable locally: VERIFY-ON-DEPLOY |
| Workers requests (100,000) | < 1,000, plus 24 cron runs per day | Upgrades, REST and reconnects. Each create, join and raw presign also costs 1 Supabase subrequest; create and presign cost 1 `UserQuota` request |
| R2 (10 GB, 1M Class A/month) | ~8–10 MB per rider-hour, 1 PUT per 30-min segment | CONTRACTS §6.5 |

So DO requests are the binding limit, at **about 7 reference group rides per day**. Free-plan limits reset at 00:00 UTC (05:30 IST). `group_ride.ended` log lines carry each ride's `messagesIn`, `alarms`, `setAlarmCalls` and `rowsWritten`, to compare against the Cloudflare dashboard.

Downlink is about 8.6 MB per rider-hour of `positions` before compression. `permessage-deflate` is negotiated by the local runtime (`test/workers/wsHandshake.test.ts`); VERIFY-ON-DEPLOY for production.

## Verify on first deploy (not possible from this machine)

1. R2 rejects presigned PUTs with a wrong `Content-Length` (403), a wrong `Content-MD5` (400 BadDigest) or an expired URL (403).
2. Whether auto-answered `ping` frames count as billed requests (dashboard vs client counts).
3. Durable Object placement and round-trip time from Bengaluru and Mumbai with `apac-se`.
4. `permessage-deflate` is negotiated in production.
5. FCM delivery on the POCO X5 Pro (HyperOS) with the app swiped away.
6. Whether the Rate Limiting binding is available on the Free plan.
7. The Durable Object CPU limit on Free. The design keeps every handler to a few ms either way.

## Known limitations

- Drift uses straight-line distance. On ghats and switchbacks it under-reads road separation, so it can miss an alert but never produces a false one. An along-track gap is a v1.1 option (research §1.5).
- Positions newer than the last attachment write (≤ 5 s) are lost if the object is evicted; the client sends a fresh `pos` within 1 s anyway. Rate-limit buckets and drift timers restart after eviction.
- The JWT is checked only at upgrade (CONTRACTS §7.1). A socket outlives a sign-out until it reconnects.
- The 90-day raw-file retention that skips pinned rides (amendment A5) is **not implemented**. It needs a "pinned" flag in the DB contract first, and R2 lifecycle rules cannot express it. Once that flag exists, the sweep belongs in the hourly cron, next to the outbox drain.
- Eligibility is checked when a rider creates or joins a ride, not on each WebSocket upgrade. A rider who withdraws the `group_location_sharing` consent mid-ride must leave the ride (the app does this); the Worker does not re-check it until the next join.
- The `raw_upload` consent is checked when an upload URL is signed, not again at `complete`. A consent withdrawn within the 15 min an upload URL lives is handled by the database: it drops the segment row and queues the object for deletion (CONTRACTS §10 `ride_raw_segments`).
- `group_rides` has no column for `offlineAlertAfterS`. Once the object has deleted its storage, `GET /v1/group-rides/{id}` reports the default (120 s) for it, even if the leader changed it.
- A presigned PUT issued just before `DELETE /v1/me` stays valid for up to 15 min. If it is used after the account's `raw/{userId}/` prefix was purged, the object stays until a later delete. The DB queues that prefix for the hourly outbox drain, so it is normally caught, but a PUT after the last drain is not.
- Backlog throttling and the Worker-side penalty cache are in memory. They restart when the object is evicted or when another isolate serves the request. The member-record penalty and raise budgets are durable.
- Whether Cloudflare keeps any storage for an object that only ran read queries (an unknown ride id) cannot be observed locally. The code creates no tables in that case.
- Push text is English. The data payload lets the app localise when it renders notifications itself.
- After account erasure, an ended ride's object may still hold the user's member record and events until it deletes its storage: 24 h after the end, or up to 7 days if archiving keeps failing. They are never archived.
