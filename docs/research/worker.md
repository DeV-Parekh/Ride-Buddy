# Research: live group-ride backend (Cloudflare Worker + GroupRide Durable Object)

Researcher note, 2026-10-05. Scope: `/backend/worker`. Read with [ARCHITECTURE.md](../ARCHITECTURE.md) and [CONTRACTS.md](../CONTRACTS.md) §7–§9 and §12.

## How the facts were checked

- `developers.cloudflare.com` is blocked by the proxy. I read the **Cloudflare docs source** directly instead, from a sparse clone of `github.com/cloudflare/cloudflare-docs` (branch `production`, commit `03f58703`, 2026-10-05). The links below use the public docs URLs, but the text comes from the matching `.mdx` sources at that commit. These count as primary sources.
- **Supabase docs** were read the same way from `github.com/supabase/supabase` (`apps/docs/content/guides/auth/*.mdx`, master, 2026-10-05).
- **Library behaviour** comes from the published npm tarballs, read locally: `jose@6.2.12`, `aws4fetch@1.0.20`, `firebase-admin@14.5.0` (used as the FCM reference), `@cloudflare/vitest-pool-workers@0.22.0` and `@cloudflare/vitest-plugin@1.3.6`. OkHttp behaviour comes from `square/okhttp` master, `RealWebSocket.kt`.
- `firebase.google.com`, `firebase.google.cn`, `where.durableobjects.live`, `cardosystems.com` and `riserapp.com` are blocked. Facts from those sites are taken **only from search-result snippets** and are marked **(snippet)**.
- Nothing here was deployed or measured on Cloudflare. Items marked **VERIFY-ON-DEPLOY** need a check against the real platform the first time we deploy.

---

## 1. Recommended approach

### 1.1 Platform facts the design relies on (primary sources)

| Fact | Value | Source |
|---|---|---|
| Free plan DO requests | 100,000/day. Includes HTTP, each RPC session, **each alarm invocation**, and incoming WS messages at **20:1**. Outgoing WS messages and incoming RFC 6455 protocol pings are free. | DO pricing |
| Free plan DO duration | 13,000 GB-s/day at 128 MB. Billed only while the DO is **actively running** or **idle but not hibernateable**. "Idle and eligible for hibernation" is **not billed, even before it actually hibernates**. | DO pricing, lifecycle |
| What blocks hibernation | Pending `setTimeout`/`setInterval`, unfinished I/O or `waitUntil` promises, open outbound connections, the standard (non-hibernatable) WebSocket API, or an in-flight event. A DO hibernates after **10 s** with no events. | DO lifecycle |
| Auto-response | `setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping","pong"))` answers without waking the DO and "will not incur additional wall-clock time". Request/response are ≤ 2,048 chars each. `getWebSocketAutoResponseTimestamp(ws)` returns the last auto-reply time. **The docs do not say whether auto-response frames count toward the 20:1 request billing.** Assume they do. | DO state API, pricing fn. 3 |
| Control frames | `webSocketMessage` is never called for RFC 6455 control frames. The runtime answers protocol pings itself, without interrupting hibernation. | DO base API |
| Attachments | `serializeAttachment` max **16,384 bytes** (current docs). The 2,048 bytes in CONTRACTS §7.1 is a safe, stricter self-limit. Lost when the socket closes. | DO WebSockets best practices |
| Tags | ≤ 10 tags per socket, ≤ 256 chars each. ≤ 32,768 sockets per DO. | DO state API |
| SQLite free limits | 5M rows read/day, **100k rows written/day**, 5 GB total. **Each `setAlarm()` = 1 row written.** Deletes count as writes. **Each index row update counts as an extra row.** | DO pricing, SQLite API |
| SQL limits | ≤ 100 bound params per query, ≤ 100 KB per statement, ≤ 2 MB per row | DO limits |
| Alarms | One alarm per DO, at-least-once delivery. Retries with exponential backoff from 2 s, **6 retries max**. Catch errors and reschedule yourself. `ctx.id.name` is available inside `alarm()` for alarms scheduled from 2026-03-15 on. | Alarms API, DO id API |
| Close handshake | With compat date ≥ **2026-04-07** (`web_socket_auto_reply_to_close`), the runtime completes the close itself. The close **reason must be ≤ 123 bytes UTF-8**, or `close()` throws (`websocket_close_reason_byte_limit`, 2026-03-03). | compat flags |
| `deleteAll()` | Atomic on SQLite. Also deletes the alarm on compat date ≥ 2026-02-24. | storage API |
| Deploys | **A code update disconnects every WebSocket.** Versions roll out eventually-consistently, so Worker↔DO calls must stay forward and backward compatible. | DO WebSockets, known issues |
| DO throughput | ~500–750 req/s with JSON parsing. Our peak is ~30 msg/s. | Rules of DOs |
| DO CPU | 30 s per request or message (the timer resets per message). The DO limits page lists no Free/Paid difference, but also says Workers limits apply by plan. **Ambiguous for Free.** Design every handler to stay below ~5 ms anyway. | DO limits |
| Worker (stateless) | Free plan: **10 ms CPU per request**, 50 subrequests per invocation, 128 MB, 100k requests/day. CPU excludes time spent waiting on I/O. | Workers limits |
| Location hints | `getByName(name, { locationHint })`. Only the first `get` that creates the object honours it. Values include `apac`, plus `apac-ne`/`apac-se` (added June 2026). Best effort only. | DO data location |

### 1.2 Free-tier budget, recomputed (reference ride: 15 riders, 4 h moving and 1 h stopped)

| Resource | Computation | Per ride | Free/day | Rides/day |
|---|---|---|---|---|
| DO requests | pos: 15 × (4·3600 + 3600/5) = 226,800 msgs ÷ 20 = 11,340. Alarms every 10 s: 1,800. Upgrades and RPC: < 200. | **≈ 13.3k** | 100k | **≈ 7.5 (binding)** |
| DO rows written | Alarms 1,800. Events ~200. Member/alert upserts ~300. Position snapshots: at 30 s ⇒ 15 × 600 = 9,000; at 120 s or on transition (recommended) ⇒ ~2,300. | 4.6k (recommended) to 11.3k (30 s) | 100k | 9–21 |
| DO duration | With hibernation-eligible idling, billed ≈ handler time: 226,800 × ~0.5–2 ms ≈ 115–450 s × 0.125 GB | **≈ 15–60 GB-s** | 13,000 | > 200 |
| Same, if a timer or long fetch keeps the DO non-hibernateable | 18,000 s × 0.125 GB | 2,250 GB-s | 13,000 | ~5.7 |

Conclusions:

- The binding constraint is **DO requests**, not rows written. ARCHITECTURE §5 / flag #2 assumed ~15k rows per ride from index writes. That figure only holds if we add secondary indexes or snapshot every 30 s.
- **Never use `setTimeout`/`setInterval` in the DO.** One periodic timer turns duration billing from ~40 GB-s per ride into ~2,250 GB-s per ride.
- During an active ride the DO is effectively never hibernated. With 15 riders it receives a message every ~70 ms, and the 10 s alarm also wakes it. That costs nothing, because an idle-but-hibernateable DO isn't billed. Hibernation still matters for long stops, overnight multi-day rides, and after everyone disconnects. The DO must therefore rebuild its state cheaply in the constructor (§1.4).

### 1.3 Worker entry (stateless)

```
GET /v1/group-rides/{id}/ws
  1. Upgrade == "websocket" and Sec-WebSocket-Protocol includes "ridebuddy.v1", else 426.
  2. verifySupabaseJwt(Authorization)   (§1.6). 401 on failure. Done here so invalid
     requests never cost a DO request (Cloudflare guidance: "validate requests in your Worker").
  3. id = parse UUID from path (lowercase). Else 404.
  4. headers = copy without any X-RB-*; set X-RB-User-Id = sub, X-RB-Token-Exp = exp.
  5. return env.GROUP_RIDE.getByName(id, { locationHint: "apac-se" }).fetch(new Request(req, { headers }))
```

- Use `stub.fetch()` for the WebSocket upgrade. Use RPC methods for everything else (`init`, `addMember`, `patchConfig`, `setRole`, `removeMember`, `end`, `eraseUser`), as "Rules of Durable Objects" recommends. Each RPC call is one billed request.
- `getByName()` also exposes the name inside the DO (`ctx.id.name`), and the alarm sees it too. Still persist `groupRideId` in the DO's SQLite on `init()`.
- **Location hint for India.**
  - (snippet) where.durableobjects.live reports that a DO created from Mumbai (BOM) most often spawns in **Singapore (~64 ms)**, and that the broad `apac` hint can land much further away from Mumbai (~196 ms quoted).
  - The leader's `POST /v1/group-rides` comes from India, so with no hint the DO would be created near the requesting colo anyway.
  - Recommendation: pass `locationHint: "apac-se"` on every `getByName`. It is harmless after creation, and it keeps placement deterministic if a create is ever routed through a non-Indian colo, for example over a VPN.
  - Then **measure**: the client computes RTT from `hello`→`welcome` and reports it in Sentry breadcrumbs (no coordinates). **VERIFY-ON-DEPLOY.**

### 1.4 GroupRide Durable Object design

**Constructor (runs again after every hibernation or eviction):**

```ts
constructor(ctx, env) {
  super(ctx, env);
  ctx.blockConcurrencyWhile(async () => { migrateSchema(ctx.storage.sql); });  // CREATE TABLE IF NOT EXISTS …, user_version
  ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
}
```

- Load state lazily on the first event: config, members, active alerts and `latestSseq`, using ~4 `SELECT`s that read under 100 rows. Per-connection volatile state (last `pos`, `lastFrameMs`, `cseq` high-water mark, rate-limit buckets) is rebuilt from `ws.deserializeAttachment()` for each `ctx.getWebSockets()`.
- Rate-limit token buckets may reset on hibernation. That is acceptable.

**SQLite schema (write-cost aware):**

| Table | Key | Notes |
|---|---|---|
| `ride` | single row | id, name, status, leaderUserId, config JSON, createdAtMs, firstConnectAtMs, endedAtMs, endReason, archivedAtMs |
| `members` | `user_id TEXT PRIMARY KEY` **`WITHOUT ROWID`** | display_name, role, join_order, status, last_seen_ms, last_pos JSON, push_token, install_id, drifted, left_at_ms |
| `events` | `sseq INTEGER PRIMARY KEY` (rowid alias, no extra index) | ts_ms, kind, payload JSON |
| `alerts` | `alert_id TEXT PRIMARY KEY WITHOUT ROWID` | kind, subject, raised_by, raised_at_ms, active, payload JSON, acked_by JSON, push_state JSON |
| `regroups` | `regroup_id TEXT PRIMARY KEY WITHOUT ROWID` | ≤ 10 rows |

- `WITHOUT ROWID` with a TEXT primary key avoids SQLite's hidden `sqlite_autoindex_*`. Index row updates are billed as extra rows written, so a rowid table with a TEXT PK would cost about 2 rows per insert. This is an **inference** from the documented billing rule and SQLite semantics. **Verify in tests** with `cursor.rowsWritten`.
- **No secondary indexes.** Every table is ≤ 2,000 rows, so scans are cheap. Rows read are 5M/day free.

**Gapless `sseq`.** Assign `sseq = latestSseq + 1` and `INSERT` the event inside `ctx.storage.transactionSync()`, together with the state change it describes, such as the alert row. Only then broadcast.

- The output gate holds outgoing messages until the write is durable. A client therefore never sees an `sseq` that a crash could lose.
- Prune to 2,000 events with `DELETE FROM events WHERE sseq <= ?`. Each delete costs a row write, and there are ~0 in a normal ride.

**Incoming message path (`webSocketMessage`)** for each text frame:

1. Size ≤ 8 KiB, else `BAD_MESSAGE`.
2. `JSON.parse` in try/catch.
3. Dispatch on `type`.
4. Validate with hand-written guards. Ten message types don't justify a schema library's cold-start CPU.
5. Update `lastFrameMs` (in memory). Re-serialize the attachment **at most every 5 s** per socket, so CPU stays flat.
6. Run `tick(now)` if ≥ 1,000 ms have passed since the last tick (§1.5). This piggybacks timer work on traffic.

Additional rules:
- `pos`: apply the per-member token bucket (2/s, burst 5), drop it if `tsMs` ≤ the last `tsMs` or |tsMs − now| > 300 s, store it in memory and mark it dirty. **No storage write.**
- Control frames:
  - Idempotency comes from the natural keys: `alertId` (PK conflict → `ack {duplicate:true}`) and `regroupId`. `alert_ack`, `config_update`, `leave` and `end_ride` are set-semantics or idempotent by design.
  - `cseq` is per connection and only used to match `ack`s. It is not deduplicated across connections. That is correct, because retransmits reuse `alertId`/`regroupId`.

**Positions flush** (at most 1 Hz):
- On a tick, build one `positions` frame from the dirty members.
- The contract excludes the recipient, so the server serialises once per recipient. That is n ≤ 30 small `JSON.stringify` calls per second, which is negligible.
- `ws.send` on a socket that is closing throws, so wrap each send.

**Presence.** `lastHeardMs(member) = max(lastFrameMs from memory/attachment, ctx.getWebSocketAutoResponseTimestamp(ws))`. `ping` never reaches `webSocketMessage`, which is why the auto-response timestamp is required.
- STALE at ≥ 15 s. OFFLINE at ≥ 30 s, or on `webSocketClose`/`webSocketError`.
- At OFFLINE, also `ws.close(1001, "stale")`. Mobile TCP half-opens after a cell handover often never deliver a close.
- After 120 s offline (not LEFT), raise an OFFLINE alert.
- Persist `members.last_pos`:
  - on close, on OFFLINE, and when a DRIFT is raised;
  - plus at most every **120 s** per moving member, as insurance against an unexpected eviction.
  - This satisfies the contract's "at most every 30 s" and cuts ~6,700 rows per ride. After a deploy or restart, every client reconnects and sends a fresh `pos` within ~1 s anyway.

**Hello timeout.** Store `connectedAtMs` in the attachment at accept. The next tick or alarm closes sockets that have no `hello` after 10 s with 4008. The effective timeout is 10–20 s, and no `setTimeout` is needed.

**One connection per (ride, user).** Accept with tags `[userId]`. On a new accept, close `ctx.getWebSockets(userId)` with 4010 "REPLACED", excluding the new socket, before sending `welcome`.

**Alarm strategy (budget-aware).**
- Keep `nextAlarmMs` in memory, and call `setAlarm` only when nothing is scheduled or an earlier deadline appears. Each `setAlarm` is a row write, so never reset it per message.
- The alarm runs `tick(now)` (presence, drift timers, TTL expiry, FCM retries, flush), then reschedules for now + 10 s while the ride is active and any member is connected or any alert is active.
- After the ride ends, the alarm handles the archive (§1.8), then a single wake at endedAt + 24 h runs `deleteAll()`.
- Wrap the whole handler in try/catch and always reschedule (§1.1: only 6 automatic retries).
- Make it idempotent: alarms can fire twice.

**Lifecycle.** `INACTIVITY` (no member connected for 6 h) and `MAX_DURATION` (48 h after first connect) are checked in `tick`.

### 1.5 Drift detection ("rider drifting from the group")

The contract's §7.5 algorithm, single-linkage clustering, is the right core. It is the same idea as density-connected "convoys" in trajectory mining (Jeung et al., VLDB 2008): riders A and B are in one group if a chain of riders exists in which each consecutive gap is ≤ ε. This matches how a riding pack actually strings out. A rider stuck at a signal opens one large gap, and the group behind them stays together.

**Distance.** Haversine on the mean Earth radius R = 6,371,008.8 m:

```
d = 2R·asin( sqrt( sin²(Δφ/2) + cos φ1 · cos φ2 · sin²(Δλ/2) ) )
```

Error is < 0.5% versus WGS84 at these ranges. With n ≤ 30 there are ≤ 435 pairs per evaluation, which is microseconds.

**Algorithm per tick.** `T` = driftThresholdM, `c` = driftClearRatio = 0.8.

1. **Eligible** = ONLINE/STALE members with `pos` age ≤ 60 s. Fewer than 2 → skip and freeze all timers.
2. Build components with **union-find** over pairs where d ≤ T.
3. Main group = the largest component. Ties go to the component containing the LEADER, then the one with the lowest `joinOrder`.
4. For each eligible member *m* outside the main group: `distanceToGroupM = min over g in main of d(m, g)`.
5. **Raise/clear with uncertainty-aware hysteresis.** This is my recommended refinement (§4 amendment A3). Let `u_i = hAccM_i + speedMps_i · age_i` be an upper bound on how far rider i may be from the reported point, where age = now − tsMs. Then:
   - **Raise condition**, a conservative lower bound to avoid false alarms: `d_lo = distanceToGroupM − u_m − u_g* > T`, where g* is the nearest main-group member.
   - **Clear condition**, on the point estimate so alerts never get stuck: `distanceToGroupM ≤ c·T`.
   - **Freshness gate:** state transitions for *m* only run when *m*'s fix is ≤ 15 s old (`staleAfterS`). An older fix freezes *m*'s confirm and clear timers rather than resetting them.
     - Why: at 25 m/s a 60 s-old fix can be 1.5 km off, which is close to T.
     - The main group may still be built from fixes up to 60 s old, so it does not vanish in a tunnel.
   - **Debounce:** raise after the raise condition holds continuously for `driftConfirmS` = 20 s. Clear after the clear condition holds for `driftClearConfirmS` = 10 s.
   - **Re-raise cooldown:** 60 s after a clear for the same member. This bounds the worst case to about one DRIFT per member per 90 s, even for a rider oscillating around the band.
6. A drifted member who goes OFFLINE keeps DRIFT active (contract rule 6).

**Why not flapping.**
- GNSS noise (σ ≈ 3–10 m) is ≪ the hysteresis band (1 − c)·T = 400 m at T = 2 km. Only a real oscillation of ±400 m over tens of seconds could flap, and the cooldown caps that case.
- Example: a toll-plaza stop of 60 s at 22 m/s opens a ~1.3 km gap that then closes. No alert at T = 2 km, which is correct.

**Group split (riders splitting on purpose, or a fuel stop).** If the pack splits 8/7, the contract raises 7 DRIFT alerts, which means 7 pushes per phone.
- Recommendation: add the **additive** fields `details.componentId` (the smallest userId in the component) and `details.componentSize`. Clients then group alerts with the same `componentId` into one notification, such as "7 riders are separated from the group". FCM fan-out is also limited to one push per component (§1.7).
- These are additive fields, which are allowed by §7.2 ("unknown fields are ignored").
- For a deliberate split, the leader raises `driftThresholdM` (500..20,000) or cancels the alerts. A per-member `drift_snooze` frame is a sensible **v1.1** addition (not v1).

**Known limitation and recommended v1.1 enhancement.**
- Straight-line distance **underestimates** road separation on ghats and switchbacks, so it can miss alerts but never produces false ones.
- A cheap fix: the DO keeps an in-memory ring buffer of the main group's front-runner track (1 Hz × 30 min ≤ 1,800 points, never written to storage).
- It computes an **along-trail gap**: the leader's cumulative distance minus the cumulative distance at the trail point nearest to the straggler (nearest-segment projection, gated to ≤ 100 m cross-track).
- Raise on max(straight-line, along-trail) − uncertainty. It can also be shown as a **time gap** = trail gap / group moving-average speed ("~3 min behind"), which riders understand better than metres.
- Keep this as v1.1 after field data, because it needs a shared route and ring-buffer logic that is lost on eviction.

**Alternatives compared** (see §2.4): centroid/median distance, distance-to-leader, and along-route progress gap.

### 1.6 Supabase JWT verification in the Worker

```ts
import { createRemoteJWKSet, jwtVerify, customFetch } from "jose";

const JWKS = createRemoteJWKSet(new URL(env.SUPABASE_JWKS_URL), {
  cacheMaxAge: 600_000,      // jose default; matches CONTRACTS §9 (≤ 10 min)
  cooldownDuration: 30_000,  // jose default; unknown kid → at most one refetch per 30 s
  timeoutDuration: 5_000,
  [customFetch]: (url, init) => fetch(url, { ...init, cf: { cacheTtl: 300, cacheEverything: true } }),
});
const { payload } = await jwtVerify(token, JWKS, {
  issuer: env.SUPABASE_JWT_ISSUER, audience: "authenticated",
  algorithms: ["ES256", "RS256"], clockTolerance: 30,
  requiredClaims: ["sub", "exp", "iat", "role"],
});
// then: payload.role === "authenticated", payload.is_anonymous !== true, UUID regex on sub
```

- `jose@6.2.12` defaults, read in `dist/webapi/jwks/remote.js`: `cacheMaxAge` 600,000 ms, `cooldownDuration` 30,000 ms, `timeoutDuration` 5,000 ms. On `JWKSNoMatchingKey` it reloads only if the cache is older than the cooldown. That is exactly the contract's "unknown kid → one refetch ≤ 1/30 s".
- Create the `JWKS` object once at module scope, so it is reused per isolate.
- `customFetch` serves two purposes: it uses the colo cache, so far fewer origin fetches, and **tests inject a local JWKS without network access**.
- Supabase serves `GET https://<ref>.supabase.co/auth/v1/.well-known/jwks.json`, and **its edge caches it for 10 min**. Self-verifiers must make sure all caches have picked up a new standby key before a rotation (Supabase signing-keys guide). Our worst-case staleness is 10 min (edge) + 10 min (jose) = 20 min, which matches the contract's "keep a standby key ≥ 20 min".
- Claims, from Supabase `jwt-fields.mdx`: `iss = https://<ref>.supabase.co/auth/v1`, `aud = "authenticated"`, `role = "authenticated"`, `sub` = user UUID, `exp`, `iat`, `aal`, `session_id`, `is_anonymous`.
- ES256 verification goes through WebCrypto and costs well under 1 ms of CPU, so it fits in the 10 ms Free limit. **Measure** it in the integration test with `performance.now()`. Note that time only advances across I/O in Workers, so wall-clock timing inside the isolate is coarse.
- **Long-lived sockets outlive the token** (1 h TTL, rides last hours).
  - v1, per the contract: check only at upgrade. Removal by the leader (4003) and `DELETE /v1/me` close sockets.
  - Documented residual risk: a user who signs out on another device keeps their socket until it next reconnects.
  - Option for v1.1: the DO closes with 4001 at `X-RB-Token-Exp` + 15 min. The client already refreshes and reconnects on 4001, at a cost of one reconnect per hour.

### 1.7 FCM HTTP v1 from the DO

**Who sends.** The DO knows each socket's state and push token, so the DO sends.
- RS256 signing costs ~1–2 ms of CPU. That is fine inside the DO, and the Worker never runs it.
- ≤ 29 recipients + 1 token call stays within 50 subrequests per invocation.

**OAuth token (service-account JWT bearer flow):**
- `assertion` = RS256 JWT `{iss: client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat, exp: iat+3600}`, signed with `jose` (`importPKCS8(private_key, "RS256")` + `SignJWT`).
- `POST https://oauth2.googleapis.com/token` with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=…`.
- The scope `https://www.googleapis.com/auth/firebase.messaging` is the one firebase-admin uses (`lib/app/credential-internal.js`).
- Cache the access token **in DO memory** until `expires_in − 300 s`. Don't persist it, since that costs rows written and puts a secret in storage. On a 401 from FCM, refetch once.

**Send:** `POST https://fcm.googleapis.com/v1/projects/{FCM_PROJECT_ID}/messages:send` (firebase-admin `messaging.js`):

```json
{ "message": {
    "token": "<pushToken>",
    "data": { "type": "group_alert", "groupRideId": "…", "alertId": "…", "kind": "STOP_REQUEST", "subjectUserId": "…" },
    "notification": { "title": "Stop requested", "body": "Asha: fuel" },
    "android": { "priority": "HIGH", "ttl": "900s", "collapse_key": "STOP_REQUEST",
                 "notification": { "channel_id": "group_alerts", "tag": "<alertId>" } } } }
```

- `ttl` goes on the wire as a duration string in seconds (`"900s"`). firebase-admin converts milliseconds to `"Xs"`. All `data` values must be strings.
- **Collapse keys.** The firebase-admin typings document that **"a maximum of four different collapse keys may be active at any given time"** per device.
  - The contract's `collapse_key = alertId` would exceed that during a busy ride.
  - Recommendation: `collapse_key` = alert kind for STOP_REQUEST/DRIFT, so the newest replaces older pending ones.
  - **Omit** `collapse_key` for SOS, so it is non-collapsible and never dropped.
  - Use `android.notification.tag = alertId` so later updates for the same alert replace the shade entry. (§4 amendment A2.)
- **Notification + data, HIGH priority.**
  - (snippet) FCM deprioritises high-priority messages to normal priority when they don't lead to user-visible notifications. It judges this per app instance over 7 days.
  - Our pushes are always user-visible, so keep the `notification` block. It is also displayed when the HyperOS-killed app process isn't running.
- **Errors**, mapped like firebase-admin `messaging-errors-internal.js` does:
  - 404/`UNREGISTERED`, or 400 `INVALID_ARGUMENT` on the token → drop the token from the member row.
  - 401 → refresh the OAuth token once.
  - 429 `QUOTA_EXCEEDED` → honour `Retry-After`.
  - 500/503 `INTERNAL`/`UNAVAILABLE` → retry with exponential backoff and jitter, driven by alarm ticks and capped by the message TTL. SOS retries every tick (10 s) for 10 min. Other kinds back off 10 s → 20 s → 40 s → 80 s.
  - (snippet) The FCM error page says "use exponential backoff with a minimum initial delay of 1 minute to retry rejected messages". Use ≥ 60 s for 429, but faster for 5xx on safety alerts. Each retry is one subrequest, so this is cheap.
- **Recipients.** The contract sends to every member whose socket is down. Recommendation: for **DRIFT**, push only to LEADER, SWEEP and the subject, and once per `componentId`. STOP_REQUEST, SOS and ride_ended go to everyone. (§4 A3.)
- Delivery is "at most once per alert per member": record the attempts in `alerts.push_state`, written once per alert, not per retry.

### 1.8 R2 raw-segment upload

**Recommended: presigned PUT.** The Worker never touches the bytes. `aws4fetch` (`AwsV4Signer`), on endpoint `https://{ACCOUNT_ID}.r2.cloudflarestorage.com/{bucket}/{key}`, region `auto`, service `s3`:

```ts
const signer = new AwsV4Signer({
  url: `${endpoint}/${bucket}/${objectKey}?X-Amz-Expires=900`,
  method: "PUT", service: "s3", region: "auto",
  accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  headers: { "content-type": "application/vnd.ridebuddy.rbr",
             "content-length": String(sizeBytes),
             "content-md5": contentMd5B64 },          // see amendment A1
  signQuery: true, allHeaders: true,                    // REQUIRED, see pitfall P1
});
const { url } = await signer.sign();
```

- **Pitfall found in the source:** aws4fetch 1.0.20 has `UNSIGNABLE_HEADERS = {authorization, content-type, content-length, user-agent, presigned-expires, expect, x-amzn-trace-id, range, connection}`. **Without `allHeaders: true`, content-type and content-length are silently left unsigned.**
  - The Cloudflare example output shows `SignedHeaders=content-type;host`, but the library code would not produce that.
  - Assert `X-Amz-SignedHeaders=content-length;content-md5;content-type;host` in a unit test.
- **Integrity without Worker CPU.**
  - R2's PutObject supports `Content-MD5` (R2 S3 API compatibility table). With `content-md5` signed into the URL, R2 must reject a corrupted body with S3's `BadDigest`.
  - `complete` then compares `RAW_BUCKET.head(key)`'s `size` and its MD5 (`checksums.md5`, or the single-part `etag`) with what the client declared. That is O(1) CPU.
  - The client-reported `sha256` stays as the end-to-end checksum stored in `ride_raw_segments`, and the `.rbr` per-record CRC32s remain.
  - **VERIFY-ON-DEPLOY:** that R2 enforces both signed `content-length` and `Content-MD5` on presigned PUTs. Test a wrong length → 403, a wrong MD5 → 400 BadDigest, and an expired URL → 403.
- R2 limits: presigned URLs work only on the S3 domain, not custom domains. Expiry is 1 s to 7 days, and we use 900 s. GET, HEAD, PUT and DELETE are supported. **POST (policy uploads with `content-length-range`) is not**, which is why the exact size is signed.
- R2 also supports full-object SHA-256 checksums only as `COMPOSITE` (multipart). So a single-PUT SHA-256 cannot be verified by R2; MD5 can.
- Downloads: a presigned GET with the same signer, `X-Amz-Expires=900`, `allHeaders` not needed.
- **Lifecycle pitfall.** R2 lifecycle rules filter by **prefix only**.
  - A 90-day rule on `raw/` will also delete "pinned" rides, which conflicts with ARCHITECTURE §5 ("unless the user pins a ride").
  - Options:
    - (a) A Worker Cron Trigger (5 allowed on Free) sweeps `raw/` objects older than 90 days, skips rides pinned in Postgres, and deletes in batches of ≤ 1,000 keys.
    - (b) Pinned rides move to a `pinned/` prefix, which is a contract key change.
  - Recommend (a). (§4 A5.)
- `DELETE /v1/me`: `list({prefix:"raw/{userId}/", limit:1000})` plus `delete(keys[])` in a loop. Each call is one subrequest, so 50 subrequests ≈ 24k objects per invocation. Continue via `waitUntil`, or report 202 and resume from a cron.

### 1.9 Protocol practice for flaky Indian mobile networks (contract §7 review)

The contract already follows the established pattern used by Socket.IO's connection-state recovery: the server numbers its events, the client resends its last offset on reconnect, and the server replays within a retention window (Socket.IO's default window is 2 min; ours is the whole ride, capped at 2,000 events). Specific confirmations and recommendations:

- **Backoff.** Use "full jitter", `sleep = random(0, min(cap, base·2^attempt))`, with base 0.5 s and cap 30 s (AWS Architecture blog, snippet). This spreads the reconnect storm after a deploy (every socket drops at once) over ~0–30 s. Reset after 60 s connected.
- **Dead-socket detection, client side.**
  - OkHttp's `pingInterval` sends RFC 6455 pings and **fails the socket if the pong isn't received within the interval** (`RealWebSocket.kt`: "sent ping but didn't receive pong within …").
  - Those protocol pings are **free and never wake the DO**. Recommend `pingInterval(15 s)` in addition to the contract's app-level `ping` text frame. The app-level frame is still needed because protocol pings are invisible to the DO's presence logic.
  - In practice the app-level `ping` rarely fires: `pos` goes at least every 5 s, which already covers the 20 s rule.
- **Compression.**
  - OkHttp offers `permessage-deflate` by default (`RealWebSocket.kt`), and workerd supports it (`web_socket_compression`, default since 2023-08-15).
  - Downlink estimate without compression: each `positions` item is ~170 B, and 14 items/s ≈ 2.4 KB/s ≈ **8.6 MB per rider-hour**. Uplink: `pos` ~180 B/s ≈ 0.65 MB/h.
  - Deflate with context takeover should cut the downlink several-fold, because UUIDs repeat across frames.
  - **Verify in an integration test** that the 101 response from the DO carries `Sec-WebSocket-Extensions: permessage-deflate`. VERIFY-ON-DEPLOY for production.
  - If not, a v1.1 option is to replace `userId` in `positions.items` with `joinOrder`.
- **Subprotocol.** The DO's 101 response must echo `Sec-WebSocket-Protocol: ridebuddy.v1`.
- **Close reasons** ≤ 123 bytes. Use the bare code names.
- **No offline buffering of `pos`.** The latest position wins. After `welcome` the client sends its current `pos` immediately.
  - Control frames are queued and retransmitted after reconnect with the same `alertId`/`regroupId`. The contract already says this, and it is correct.
- **Time.** The client estimates its server-clock offset from `welcome.serverTimeMs` with NTP-style RTT/2. It is used only for "last seen x s ago" displays. All server rules use server time.
- **Rate limiting.**
  - In the DO: per-member token buckets in memory. A reset on hibernation is harmless.
  - HTTP API: consider the Workers **Rate Limiting binding** (`ratelimits`, period 10 or 60 s, key = userId). It is per-location and "permissive, eventually consistent", but better than a per-isolate bucket. Free-plan availability is not stated in the docs. If it is unavailable, keep the in-memory bucket.
- **Stop-request flow.** What I found about comparable apps (marketing pages and snippets only, no thresholds published):
  - Cardo Ride "Pack Ride" (ex-RISER): notifies when someone falls behind, "warn your Pack", and "need a break" (snippet).
  - REVER: Live friend tracking with a fallen-behind alert (snippet).
  - Wolfes Club (India): instant stop alerts and falls-behind visibility (snippet).
  - Traeser: a break request broadcast to all (snippet).
  - **RideClan:** I found no public documentation. Searches returned nothing specific.

  Our flow follows the contract: one tap with a reason → `stop_request` → durable `alert_raised` to all, with TTS on the engine side because the phone is in a pocket → members `alert_ack` ("seen") → the leader answers with a `regroup_set` (where to stop), or cancels. TTL is 900 s.

  Recommended v1.1 (needs a contract change): **auto-resolve** a STOP_REQUEST when ≥ 60% of eligible members (including the requester) are `moving=false` within 300 m of each other for ≥ 60 s.

---

## 2. Alternatives considered and why rejected

### 2.1 Live transport
- **Supabase Realtime.** Already rejected in ARCHITECTURE because of message-count limits. There is also no server-side alert logic or ordering.
- **Standard WebSocket API in the DO (`ws.accept()`)** "will incur duration charges for the entire time the WebSocket is connected" (pricing footnote 4). That is ~2,250 GB-s per ride. Rejected.
- **Client → server batching** (several positions per frame, Cloudflare's "batch messages" guidance). It would cut requests by the batch factor, but breaks the 1 Hz live requirement. Revisit only if requests become the binding cost at scale, for example batching 2 s while `moving=false`.
- **Binary framing (CBOR/protobuf).** Smaller frames, but JSON plus permessage-deflate gets most of the saving, and it keeps the contract debuggable. Not worth it in v1.

### 2.2 Uploads
- **Worker-proxied upload** (`RAW_BUCKET.put(key, request.body, { sha256 })`).
  - Pros: R2 verifies the SHA-256 on put, and no S3 keys are needed.
  - Cons: the Worker is in the data path on a 10 ms CPU budget, and how much CPU stream piping costs is undocumented. Slow Indian uplinks keep a Worker invocation open for minutes. It also gives no benefit over presigned PUT + Content-MD5.
  - Rejected for v1. Keep it as a fallback if presigned headers turn out not to be enforced.
- **R2 temporary credentials** (scoped S3 sessions). These are more powerful than needed, and clients would hold S3 credentials. Rejected.
- **Multipart presigned upload** (resumable).
  - Segments are ≤ 16 MiB and uploads are Wi-Fi-preferred via WorkManager. Multipart adds three endpoints and a COMPOSITE checksum.
  - Revisit if field data shows repeated failures of 16 MiB PUTs on mobile data.

### 2.3 Auth
- **HS256 shared secret.** Rejected by the contract. Supabase also marks it "not recommended for production".
- **Calling Supabase `/auth/v1/user` per upgrade.** That is one network round-trip per connection, and Auth would sit in the hot path. Offline JWKS verification is what Supabase recommends for self-hosted verifiers.
- **Hand-rolled WebCrypto verification.** jose is small, has no Node dependencies, and its JWKS cache and cooldown semantics are exactly what we need.

### 2.4 Drift metrics
| Metric | Pros | Cons | Verdict |
|---|---|---|---|
| Distance to the group **centroid** (mean lat/lon) | Simple | Pulled by outliers. A strung-out pack puts the centroid on empty road, so everyone looks "far". | Rejected |
| Distance to the group **median** (coordinate-wise) | Robust to one outlier | Still wrong for long strung-out packs on curves, and the median is not on the road | Rejected |
| Distance to the **leader** | Matches "follow the leader" | Penalises the tail of a long but intact pack. Breaks when the leader is the one who is separated, or offline. | Rejected as primary. Leader still breaks ties. |
| **Single-linkage component** (contract) | Matches pack physics (gap-based), symmetric, leader-independent, O(n²) with n ≤ 30 | Chaining: a pack can be very long without alerting. Straight line under-reads on switchbacks. | **Chosen.** Optional "pack spread" info later. |
| **Along-route progress gap** | Correct on ghats; gives a natural time gap | Needs a planned route or a leader breadcrumb, map matching, and memory state | v1.1 enhancement (§1.5) |
| DBSCAN with minPts ≥ 3 | Ignores sparse noise | Two riders together would count as "noise". Wrong for small groups. | Rejected |

Debounce alternatives: an EWMA of distance (smooths but adds lag that is hard to reason about), and count-based k-of-n (depends on message rate). **Time-based confirm/clear windows plus a hysteresis band** are rate-independent and easy to test.

### 2.5 Testing framework
- **`@cloudflare/vitest-pool-workers` → renamed `@cloudflare/vitest-plugin`.** Use `@cloudflare/vitest-plugin@^1.3`, which needs `vitest@^4.1`. The docs' migration guide says "`@cloudflare/vitest-plugin` replaces `@cloudflare/vitest-pool-workers`. The package API and Vitest configuration are unchanged". The config uses `cloudflareTest()`.
- Outbound mocking moved to **`@msw/cloudflare`** (msw ≥ 2.14). The old `fetchMock` is gone.
- `wrangler dev` / `unstable_startWorker` E2E: slower. Use it only for a smoke test.

---

## 3. Pitfalls checklist (for implementer and auditor)

1. **P1 — aws4fetch unsigned headers.** Without `allHeaders: true`, content-type and content-length are not signed (§1.8).
2. **P2 — timers in the DO.** Any `setTimeout`/`setInterval`, or a long-pending fetch, makes the DO non-hibernateable and billed by wall clock (§1.2). Use alarms plus piggybacked ticks.
3. **P3 — `setAlarm` per message.** Each call is a row write. Keep `nextAlarmMs` in memory and set it only when moving the alarm earlier.
4. **P4 — alarm retries are finite** (6). Catch everything and reschedule. Make the handler idempotent: alarms can fire twice.
5. **P5 — presence must read `getWebSocketAutoResponseTimestamp`.** `"ping"` frames never reach `webSocketMessage`.
6. **P6 — in-memory state disappears** after hibernation, eviction or deploy. Rebuild from SQLite plus attachments. Never assume the constructor ran only once.
7. **P7 — a deploy disconnects every socket.** Expect a reconnect storm. Clients use full-jitter backoff, and the server's `welcome` + `backlog` path must be cheap: a few SELECTs, ≤ 100 events per frame.
8. **P8 — SQL cursors across `await`** have no snapshot isolation. `.toArray()` before any await. `sql.exec` can't run `BEGIN`; use `transactionSync`.
9. **P9 — 100 bound parameters per query.** Chunk multi-row inserts. The archive to Supabase is batched over HTTP, not SQL.
10. **P10 — close reason ≤ 123 bytes** or `close()` throws. `ws.send` on a closing socket throws; guard every send.
11. **P11 — compat date ≥ 2026-04-07** for the automatic close reply. If pinned earlier, `webSocketClose` must call `ws.close(code, reason)` or clients see 1006.
12. **P12 — FCM collapse keys** (4 max per device). SOS must be non-collapsible. All `data` values must be strings, and TTL is `"900s"`.
13. **P13 — R2 lifecycle is prefix-only.** It can't honour "pinned" rides (§1.8).
14. **P14 — the vitest plugin injects `nodejs_compat`.** Tests may pass with `node:` imports that then fail on deploy. Ban `node:` imports with a lint rule, and don't add `nodejs_compat` to `wrangler.jsonc` (jose and aws4fetch are Web-API only).
15. **P15 — WebSocket tests** need `--max-workers=1 --no-isolate` (known issue: WebSockets + DOs are not supported with per-file storage isolation). Vitest fake timers do not drive DO alarms. Inject a `Clock` and call `runDurableObjectAlarm()`.
16. **P16 — `Date.now()` in Workers advances only across I/O.** Fine for ms-level server rules, but don't micro-benchmark with it.
17. **P17 — forwarding the upgrade.** Build `new Request(request, { headers })` so the `Upgrade` header is kept. Strip client `X-RB-*`. The DO must echo the subprotocol.
18. **P18 — the Free plan has no partial overage.** "If you exceed any one of the free tier limits, further operations of that type will fail". Limits reset at 00:00 UTC, which is 05:30 IST. That is right around early-morning ride starts in India, so a ride crossing 05:30 IST gets a fresh budget partway through, while rides over the rest of the day share one budget.
    - Add a per-day usage counter in the Worker logs, and alert at 70% using the Cloudflare analytics GraphQL API later (VERIFY-ON-DEPLOY).
19. **P19 — Supabase JWKS edge cache is 10 min.** Rotation needs the standby key published ≥ 20 min before it is used.
20. **P20 — invite-code brute force.** 31⁶ ≈ 8.9 × 10⁸ codes. Per-user rate limiting (60/min) makes guessing impractical. Also use a constant-time-ish lookup with no "ride exists but ended" oracle beyond 410.

---

## 4. Recommended contract amendments (for the coordinator; I did not edit CONTRACTS.md)

| # | Section | Change | Why | Breaking? |
|---|---|---|---|---|
| A1 | §8 raw-segments | Add `contentMd5` (base64, 24 chars) to the presign request. Sign `content-md5`. `headers` in the response includes it. `complete` compares it with `head()`'s MD5 and size. | R2 verifies integrity for free; the Worker's 10 ms CPU can't hash 16 MiB | Additive request field; the app must send it |
| A2 | §7.5 Push | `collapse_key` = kind for STOP_REQUEST/DRIFT, omitted for SOS; `android.notification.tag = alertId` | FCM allows ≤ 4 active collapse keys per device | No (server-only) |
| A3 | §7.5 Drift | Freshness gate (subject fix ≤ 15 s for transitions); uncertainty-aware raise `d − u_m − u_g > T`; 60 s re-raise cooldown; additive `details.componentId/componentSize`; DRIFT pushes only to LEADER/SWEEP/subject, once per component | Fewer false and spam alerts; honest about uncertainty | Behaviour change to normative text; payload additive |
| A4 | §7.5 Persistence | Snapshot `last_pos` on close/offline/drift, plus ≤ every 120 s | Saves ~6.7k rows per ride; still within "at most 30 s" | No |
| A5 | ARCH §5 / §6.5 | 90-day retention by cron sweep (skipping pinned rides) instead of a bucket lifecycle rule | Lifecycle rules are prefix-only | No |
| A6 | ARCH §5, §7 | Budget table: DO requests (~13.3k per ride) is the binding limit, and DO duration is ~15–60 GB-s per ride if there are no timers. Test package becomes `@cloudflare/vitest-plugin` + vitest 4.1 + `@msw/cloudflare`. | Corrected facts | Docs only |
| A7 | §7.1 | Attachment limit is now 16 KiB in the docs. Keep the 2 KiB self-limit. | Accuracy | No |

---

## 5. Test and validation plan

**Layering.** Keep all logic in pure, clock-injected TypeScript modules so most tests run in plain Vitest/Node:
- `drift.ts` (union-find, hysteresis state machine)
- `presence.ts`
- `rateLimit.ts`
- `protocol/validate.ts`
- `backlog.ts` (paging ≤ 100 events / 64 KiB)
- `fcm.ts` (message build, error classifier, backoff)
- `presign.ts`
- `jwt.ts`

Then run integration tests in workerd via `@cloudflare/vitest-plugin`: `SELF`/`exports.default.fetch`, `runInDurableObject`, `runDurableObjectAlarm`, `evictDurableObject`. Use `--max-workers=1 --no-isolate` for the WebSocket suites.

**Unit (Node):**
- **Haversine:** known pairs, such as Bengaluru–Mysuru, and 1 km meridian steps. Error < 0.5% vs a Vincenty reference.
- **Drift scenarios** (scripted multi-rider traces at 1 Hz with GNSS noise σ = 5 m):
  - (a) intact pack on a straight road: 0 alerts;
  - (b) rider stuck 60 s at a toll: 0 alerts at T = 2 km;
  - (c) rider stopped 5 min: exactly 1 raise, about 20 s after crossing T; 1 clear about 10 s after returning inside 0.8T;
  - (d) oscillation ±450 m around T: ≤ 1 alert per 90 s;
  - (e) tunnel: the subject's fixes stop, timers freeze, no raise or clear from stale data;
  - (f) 8/7 split: 7 DRIFT alerts sharing one `componentId`, and FCM fan-out = 1 per component to leader/sweep;
  - (g) leader alone ahead: the leader becomes the subject;
  - (h) two riders only: the tie goes to the leader's side;
  - (i) member LEFT: excluded;
  - (j) a drifted member goes OFFLINE: alert stays;
  - (k) hAcc 150 m near the threshold: no raise.
  - Property test (fast-check): the number of raises never exceeds `elapsed / (confirm + cooldown) + 1` per member.
- **Presence:** STALE at 15 s, OFFLINE at 30 s, OFFLINE alert at 120 s, cleared on reconnect with RESOLVED. An auto-response timestamp counts as a frame.
- **Protocol validation:** every message type is checked for valid input, missing fields, wrong types, oversize strings, over 8 KiB, unknown type → `UNKNOWN_TYPE`, and 10 malformed frames in 60 s → 4000.
- **JWT:** sign tokens with a locally generated `generateKeyPair("ES256")` and serve the JWKS via `customFetch`. Cases:
  - valid;
  - expired within the 30 s leeway, and expired beyond it;
  - wrong `iss` or `aud`;
  - `role = anon`;
  - `is_anonymous = true`;
  - non-UUID `sub`;
  - `alg: none` or HS256 → reject;
  - unknown `kid` → exactly one refetch, then a second unknown `kid` within 30 s → no refetch.
- **Presign:**
  - With a fixed `datetime`, the URL is byte-identical to an independent SigV4 implementation (`@aws-sdk/s3-request-presigner` in the Node test project only).
  - `X-Amz-SignedHeaders` = `content-length;content-md5;content-type;host`.
  - `X-Amz-Expires` = 900.
  - The key is always under `raw/{sub}/` (path traversal: rideId must be a UUID, segmentIndex 0..999).
- **FCM:**
  - message JSON shape (strings only, `ttl` "900s", SOS has no collapse_key);
  - the OAuth assertion's claims;
  - token cache reuse until `expires_in − 300`;
  - the error classifier (UNREGISTERED → drop, 429 → Retry-After, 5xx → backoff, 401 → one refresh).

**Integration (workerd):**
- **Upgrade path:** 426 without Upgrade or subprotocol, 401 bad JWT, 403 non-member, 404, 410 ended; 101 echoes `ridebuddy.v1`; check the `Sec-WebSocket-Extensions` negotiation.
- **Handshake:** `hello` → `welcome` snapshot; no `hello` within 10 s → 4008; protocol 2 → 4009; a second connection for the same user → the old one closed with 4010.
- **Durability:**
  - `sseq` gapless across 1,000 events with interleaved acks;
  - reconnect with `lastSseq` → `backlog` pages ≤ 100 / ≤ 64 KiB;
  - pruning beyond 2,000 → `truncated: true`;
  - `resync` mid-session.
- **Idempotency:** a retransmitted `stop_request` with the same `alertId` → `ack {duplicate:true}` and no second event; second stop request from the same member replaces the first (CANCELLED).
- **Hibernation:** `evictDurableObject(stub)` mid-ride, then the next frame rebuilds members, alerts and lastPos from SQLite plus attachments with no event loss.
- **Alarms:** `runDurableObjectAlarm` drives presence, drift timers, STOP_REQUEST expiry (900 s via the injected clock), INACTIVITY/MAX_DURATION end, the archive (MSW-mocked PostgREST, with a 5xx retry), and `deleteAll()` at +24 h.
- **Budget meter:**
  - Simulate 15 riders × 1 Hz for 30 simulated minutes through the real DO.
  - Sum `cursor.rowsWritten` over every `sql.exec`, and count `setAlarm` calls and incoming messages.
  - Assert extrapolated per-ride totals: rows ≤ 6,000 and requests ≤ 14,000.
  - Assert **no `setTimeout` is pending** (spy on globalThis).
- **R2 `complete`:** with a Miniflare R2 binding, put an object of the wrong size → 409 `UPLOAD_INCOMPLETE`; correct → 200 + PostgREST upsert (MSW).
- **`DELETE /v1/me`:** R2 prefix purge across more than 1,000 objects (paging), DO `eraseUser` RPC, Supabase admin call (MSW).

**VERIFY-ON-DEPLOY checklist** (first real deploy, not possible from this machine):
1. Presigned PUT with a wrong length/MD5 or an expired URL is rejected by R2.
2. Whether auto-response `ping` counts toward DO requests (Cloudflare analytics vs a client-side count).
3. DO placement and RTT from Bengaluru/Mumbai with `apac-se`.
4. permessage-deflate negotiated in production.
5. FCM delivery on the POCO X5 Pro (HyperOS) with the app swiped away.
6. Free-plan availability of the Rate Limiting binding.
7. DO CPU limit on Free (30 s vs 10 ms) — the design doesn't depend on it, but record it.

---

## 6. Sources

Primary, read from the docs source at cloudflare-docs commit `03f58703` (2026-10-05):
- Cloudflare — [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) (incl. partial `durable-objects-pricing.mdx`, `do-faq-pricing.mdx`)
- Cloudflare — [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- Cloudflare — [Lifecycle of a Durable Object](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
- Cloudflare — [Use WebSockets (Hibernation API, attachments, auto ping/pong, batching)](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- Cloudflare — [Durable Object State API (acceptWebSocket, setWebSocketAutoResponse, getWebSocketAutoResponseTimestamp, blockConcurrencyWhile)](https://developers.cloudflare.com/durable-objects/api/state/)
- Cloudflare — [Durable Object base class handlers](https://developers.cloudflare.com/durable-objects/api/base/)
- Cloudflare — [SQLite-backed storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- Cloudflare — [Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms/)
- Cloudflare — [Durable Object ID (`name`)](https://developers.cloudflare.com/durable-objects/api/id/) and [Namespace (`getByName`, `locationHint`)](https://developers.cloudflare.com/durable-objects/api/namespace/)
- Cloudflare — [Data location / location hints](https://developers.cloudflare.com/durable-objects/reference/data-location/)
- Cloudflare — [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)
- Cloudflare — [Durable Objects known issues](https://developers.cloudflare.com/durable-objects/platform/known-issues/)
- Cloudflare — [Compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) (`web_socket_auto_reply_to_close`, `websocket_close_reason_byte_limit`, `delete_all_deletes_alarm`, `web_socket_compression`, `durable_object_io_tasks_prevent_eviction`)
- Cloudflare — [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- Cloudflare — [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- Cloudflare — [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [R2 aws4fetch example](https://developers.cloudflare.com/r2/examples/aws/aws4fetch/), [R2 S3 API compatibility (Content-MD5, checksum types)](https://developers.cloudflare.com/r2/api/s3/api/), [R2 Workers API (head, checksums)](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), [R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), [R2 data location](https://developers.cloudflare.com/r2/reference/data-location/)
- Cloudflare — [Vitest integration configuration](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/), [Test APIs (runInDurableObject, runDurableObjectAlarm, evictDurableObject)](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/), [Known issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/), [Isolation and concurrency](https://developers.cloudflare.com/workers/testing/vitest-integration/isolation-and-concurrency/), [Migrate to Vitest plugin](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/), [Mock outbound requests (@msw/cloudflare)](https://developers.cloudflare.com/workers/testing/vitest-integration/mock-outbound-requests/)
- Supabase — [JWT signing keys](https://supabase.com/docs/guides/auth/signing-keys), [JWT claims reference](https://supabase.com/docs/guides/auth/jwt-fields), [JWTs (jose example)](https://supabase.com/docs/guides/auth/jwts). Read from `github.com/supabase/supabase` `apps/docs/content/guides/auth/`.
- Libraries, read from published packages: [jose](https://github.com/panva/jose) 6.2.12 (`dist/webapi/jwks/remote.js`); [aws4fetch](https://github.com/mhart/aws4fetch) 1.0.20 (`dist/aws4fetch.esm.mjs`); [firebase-admin-node](https://github.com/firebase/firebase-admin-node) 14.5.0 (`lib/messaging/*`, `lib/app/credential-internal.js`); [OkHttp RealWebSocket.kt](https://github.com/square/okhttp/blob/master/okhttp/src/commonJvmAndroid/kotlin/okhttp3/internal/ws/RealWebSocket.kt); npm registry versions as of 2026-10-05 (wrangler 4.147.0, @cloudflare/vitest-plugin 1.3.6, @cloudflare/workers-types 5.20261005.1).
- Jeung, Yiu, Zhou, Jensen, Shen — [Discovery of Convoys in Trajectory Databases (VLDB 2008, arXiv:1002.0963)](https://arxiv.org/abs/1002.0963). Definition of density-connected groups seen in a search snippet; the paper itself was not read.

**Search snippets only** (sites blocked; treat as unverified):
- [FCM error codes](https://firebase.google.com/docs/cloud-messaging/error-codes): 429 `QUOTA_EXCEEDED`, 500 `INTERNAL`, "exponential backoff with a minimum initial delay of 1 minute" (snippet)
- [FCM Android message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority): high-priority deprioritised without visible notifications, 7-day window (snippet); [Firebase blog, Apr 2025](https://firebase.blog/posts/2025/04/fcm-on-android) (snippet)
- [where.durableobjects.live — BOM](https://where.durableobjects.live/colo/BOM): Mumbai-originated DOs often spawn in Singapore, ~64 ms (snippet); [apac-ne/apac-se changelog, 2026-06-19](https://developers.cloudflare.com/changelog/post/2026-06-19-apac-ne-apac-se-location-hints/) (snippet; the hint values themselves are confirmed in the primary data-location doc)
- [AWS Architecture Blog — Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) (snippet: full jitter formula)
- [Socket.IO connection state recovery](https://socket.io/docs/v4/connection-state-recovery) (snippet: offsets, 2 min default `maxDisconnectionDuration`)
- [Cardo Ride launch (Pack Ride)](https://cardosystems.com/blogs/cardo-blog/cardo-ride-app-launch/), [Ultimate Motorcycling first look](https://ultimatemotorcycling.com/2026/04/27/cardo-ride-app-first-look-goodbye-riser/), [RISER journal](https://journal.riserapp.com/?p=5454) (snippets: falls-behind and break notifications)
- [REVER LiveRIDE press release](https://www.rever.co/press-releases/rever-introduces-liveride-a-collection-of-safety-features-to-keep-friends-and-family-informed-while-you-ride) (snippet)
- [Wolfes Club](https://alternativeto.net/software/wolfes-club/about/) (snippet: India pack tracking, instant stop alerts)
- [Autocar India — group-ride app launch](https://www.autocarindia.com/bike-news-amp/a-new-mobile-app-for-organising-group-rides-launched-408890) (snippet; Traeser break request)
- [cloudflare-docs issue #24138](https://github.com/cloudflare/cloudflare-docs/issues/24138): a past dispute over hibernation billing examples. The current pricing partial resolves it ("eligible for hibernation are not billed … even before").
