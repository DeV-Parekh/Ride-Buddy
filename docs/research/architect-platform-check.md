# Architect platform check (2026-10-05)

Purpose: confirm the current platform APIs and limits that CONTRACTS.md v1 depends on.

Method: the primary documentation domains `developers.cloudflare.com` and `supabase.com` are **blocked by the proxy** on this machine. The facts below come from web-search result snippets of those pages (marked "snippet") or from other sites. Implementers should re-check them against the live docs when they have access.

## Cloudflare Durable Objects

- **Hibernatable WebSocket API.** The API names are `ctx.acceptWebSocket(ws, tags?)`, `ctx.getWebSockets(tag?)`, `ctx.setWebSocketAutoResponse(...)`, `ws.serializeAttachment()` / `ws.deserializeAttachment()`, and the handlers `webSocketMessage`, `webSocketClose` and `webSocketError`. Limits per socket: at most **10 tags** of at most 256 characters each. At most **32,768** WebSockets per DO. (snippet: developers.cloudflare.com/durable-objects/api/state/, /best-practices/websockets/)
- **Attachments.** `serializeAttachment` values are limited to **2,048 bytes**. Larger state belongs in storage. (snippet: developers.cloudflare.com/durable-objects/api/websockets)
- **Free plan.** 100,000 requests/day and 13,000 GB-s/day. SQLite storage: 5M rows read/day, **100k rows written/day**, 5 GB stored. Incoming WS messages are billed **20:1**. Outgoing messages and protocol pings are free. The free plan can only use SQLite-backed DOs. (snippet: developers.cloudflare.com/durable-objects/platform/pricing; flarecalc.com)
- **Design consequence.** The 100k rows-written/day limit is the binding DO constraint. That is why `pos` frames are never persisted (CONTRACTS §7.5).

## Cloudflare R2

- Free tier: 10 GB-month of storage, 1M Class A and 10M Class B operations per month, and free egress. Presigned URLs work only on the S3 endpoint `{bucket}.{account}.r2.cloudflarestorage.com`. `aws4fetch` is the recommended signer inside Workers. (snippet: developers.cloudflare.com/r2/examples/aws/aws4fetch; filebase.com)
- Workers Free has a 10 ms CPU limit per request. That rules out hashing 16 MiB objects in the `complete` call. Integrity relies on the per-record CRC32 in `.rbr`, a size check, and the client-reported SHA-256. This is an inference, not verified in this session.

## Supabase Auth

- JWKS: `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json`. It returns public keys only, and only when asymmetric signing keys (ES256 or RS256) are enabled. Supabase's edge caches it for 10 min. Keep a standby key for at least 20 min before rotating or revoking. (snippet: supabase.com/docs/guides/auth/signing-keys, supabase.com/blog/jwt-signing-keys)
- Access-token claims: `iss = https://<ref>.supabase.co/auth/v1`, `aud = "authenticated"`, `role = "authenticated"`, `sub` (user UUID), `exp`, `iat`, `aal`, `session_id`, `email`, `phone`, `is_anonymous`. (snippet: supabase.com/docs/guides/auth/jwt-fields)

## Android

- Android 14+ requires a declared foreground-service type. `location` needs `FOREGROUND_SERVICE_LOCATION` and `connectedDevice` needs `FOREGROUND_SERVICE_CONNECTED_DEVICE`. From Android 15, `dataSync` is limited to 6 h per 24 h, which `location` is not. So raw uploads go through WorkManager and not a dataSync FGS. (developer.android.com/develop/background-work/services/fg-service-timeout; developer.android.com/guide/components/fg-service-types)

## DPDP

- The DPDP Rules 2025 were notified on 14 Nov 2025. Rule 4 (Consent Managers) applies after 12 months. Most obligations (Rules 3, 5–16, 22, 23) apply after 18 months. Breach reports are due within 72 h. (storyboard18.com; hoganlovells.com; azbpartners.com)

## Build machine

- PostgreSQL 16 is present, but **PostGIS is not installed**: there is no `postgis*.control` under `/usr/share/postgresql/16/extension`. pgcrypto is available. DB tests must skip PostGIS-specific checks locally, and CI must use a `postgis/postgis` image.
