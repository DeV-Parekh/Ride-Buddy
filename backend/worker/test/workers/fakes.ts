/**
 * In-memory stand-ins for the services the Worker talks to: Supabase (PostgREST + Auth Admin +
 * JWKS) and Google (OAuth token + FCM v1). Installed by replacing global fetch, which the
 * Workers Vitest integration shares with the Worker and its Durable Objects.
 */
import { env } from "cloudflare:workers";

type Row = Record<string, unknown>;

const UNIQUE_KEYS: Record<string, string[]> = {
  group_rides: ["id"],
  group_ride_members: ["group_ride_id", "user_id"],
  group_ride_events: ["group_ride_id", "sseq"],
  ride_raw_segments: ["ride_id", "segment_index"],
  rides: ["id"],
  profiles: ["id"],
};

function pgError(status: number, code: string, message: string): Response {
  return Response.json({ code, message }, { status });
}

function matches(row: Row, filters: Array<[string, string]>): boolean {
  return filters.every(([column, expression]) => {
    const value = row[column];
    if (expression.startsWith("eq.")) return String(value) === expression.slice(3);
    if (expression.startsWith("in.(")) return expression.slice(4, -1).split(",").includes(String(value));
    if (expression === "is.null") return value === null || value === undefined;
    // ISO-8601 timestamps written by the Worker compare correctly as strings.
    if (expression.startsWith("gte.")) return value !== null && value !== undefined && String(value) >= expression.slice(4);
    throw new Error(`fake PostgREST: unsupported filter ${column}=${expression}`);
  });
}

export class FakeSupabase {
  tables: Record<string, Row[]> = {};
  deletedUsers: string[] = [];
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  /** Number of upcoming requests to fail with 503. */
  failNext = 0;
  /** Number of upcoming requests to reject with 400 (a PostgREST client error). */
  rejectNext = 0;
  jwksFetches = 0;
  /** private.r2_delete_outbox, drained through claim_r2_deletes / complete_r2_deletes. */
  outbox: Array<{ id: number; kind: "OBJECT" | "PREFIX"; r2_key: string; claimed: boolean; attempts: number }> = [];
  databaseBytes = 1_000_000;
  /** Users without the 18+ confirmation, the group_location_sharing or the raw_upload consent (default: all given). */
  eligibility = new Map<string, { adultConfirmed: boolean; groupLocationSharingConsent: boolean; rawUploadConsent?: boolean }>();

  reset(): void {
    this.eligibility.clear();
    this.tables = { group_rides: [], group_ride_members: [], group_ride_events: [], ride_raw_segments: [], rides: [], profiles: [] };
    this.deletedUsers = [];
    this.requests = [];
    this.failNext = 0;
    this.rejectNext = 0;
    this.outbox = [];
    this.databaseBytes = 1_000_000;
  }

  /** PostgREST RPCs used by the Worker's scheduled housekeeping (backend/db migration 0800). */
  private rpc(fn: string, args: Record<string, unknown>): Response {
    switch (fn) {
      case "claim_r2_deletes": {
        const batch = this.outbox.filter((e) => !e.claimed).slice(0, Number(args.p_limit ?? 100));
        for (const e of batch) Object.assign(e, { claimed: true, attempts: e.attempts + 1 });
        return Response.json(batch.map(({ id, kind, r2_key, attempts }) => ({ id, kind, r2_key, attempts })));
      }
      case "complete_r2_deletes": {
        const ids = args.p_ids as number[];
        const before = this.outbox.length;
        this.outbox = this.outbox.filter((e) => !ids.includes(e.id));
        return Response.json(before - this.outbox.length);
      }
      case "group_ride_eligibility": {
        // Like private.group_ride_eligibility: no profile means not confirmed.
        const userId = String(args.p_user_id);
        const hasProfile = this.table("profiles").some((p) => p.id === userId);
        const flags = this.eligibility.get(userId) ?? { adultConfirmed: true, groupLocationSharingConsent: true };
        return Response.json({
          adultConfirmed: hasProfile && flags.adultConfirmed,
          groupLocationSharingConsent: flags.groupLocationSharingConsent,
          rawUploadConsent: flags.rawUploadConsent ?? true,
        });
      }
      case "db_budget":
        return Response.json({ databaseBytes: this.databaseBytes, alertAtBytes: 350 * 1024 * 1024, limitBytes: 500 * 1024 * 1024, largestRelations: [{ relation: "public.rides", bytes: 4096 }] });
    }
    return pgError(404, "PGRST202", `function ${fn} not found`);
  }

  table(name: string): Row[] {
    return (this.tables[name] ??= []);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/auth/v1/.well-known/jwks.json") {
      this.jwksFetches++;
      return new Response(env.TEST_JWKS, { headers: { "content-type": "application/json" } });
    }
    const body = request.method === "GET" || request.method === "DELETE" ? null : await request.json().catch(() => null);
    this.requests.push({ method: request.method, path: `${url.pathname}${url.search}`, body });
    if (request.headers.get("apikey") !== env.SUPABASE_SECRET_KEY) return pgError(401, "PGRST301", "missing apikey");
    // New secret keys are not JWTs; Supabase rejects them on the Authorization header.
    if (request.headers.has("authorization")) return pgError(401, "PGRST301", "Invalid JWT");
    if (this.failNext > 0) {
      this.failNext--;
      return pgError(503, "PGRST000", "unavailable");
    }
    if (this.rejectNext > 0) {
      this.rejectNext--;
      return pgError(400, "22P02", "invalid input syntax for type integer");
    }
    const admin = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
    if (admin && request.method === "DELETE") {
      // Account deletion cascades from auth.users to every user-owned row (CONTRACTS §10).
      const userId = admin[1]!;
      this.deletedUsers.push(userId);
      for (const name of Object.keys(this.tables)) {
        this.tables[name] = this.table(name).filter((row) => row.user_id !== userId && row.id !== userId);
      }
      return Response.json({});
    }
    const rpc = /^\/rest\/v1\/rpc\/([a-z_0-9]+)$/.exec(url.pathname);
    if (rpc && request.method === "POST") return this.rpc(rpc[1]!, (body ?? {}) as Record<string, unknown>);
    const rest = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname);
    if (!rest) return pgError(404, "PGRST", "not found");
    const name = rest[1]!;
    const rows = this.table(name);
    const filters: Array<[string, string]> = [];
    for (const [key, value] of url.searchParams) {
      if (!["select", "order", "limit", "on_conflict"].includes(key)) filters.push([key, value]);
    }
    const prefer = request.headers.get("Prefer") ?? "";
    switch (request.method) {
      case "GET": {
        let result = rows.filter((row) => matches(row, filters));
        const order = url.searchParams.get("order");
        if (order) {
          const [column, direction] = order.split(".") as [string, string];
          result = [...result].sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : 1) * (direction === "desc" ? -1 : 1));
        }
        const limit = url.searchParams.get("limit");
        if (limit) result = result.slice(0, Number(limit));
        return Response.json(result);
      }
      case "POST": {
        const incoming = (Array.isArray(body) ? body : [body]) as Row[];
        const keyColumns = (url.searchParams.get("on_conflict") ?? UNIQUE_KEYS[name]?.join(",") ?? "").split(",").filter(Boolean);
        for (const row of incoming) {
          if (name === "group_rides" && rows.some((r) => r.status === "ACTIVE" && r.invite_code === row.invite_code)) {
            return pgError(409, "23505", "duplicate key value violates unique constraint group_rides_invite_code_active");
          }
          const existing = keyColumns.length > 0 ? rows.find((r) => keyColumns.every((c) => r[c] === row[c])) : undefined;
          if (existing) {
            if (prefer.includes("resolution=merge-duplicates")) Object.assign(existing, row);
            else if (!prefer.includes("resolution=ignore-duplicates")) return pgError(409, "23505", "duplicate key");
          } else {
            rows.push({ ...row });
          }
        }
        return new Response(null, { status: 201 });
      }
      case "PATCH": {
        const updated = rows.filter((row) => matches(row, filters));
        for (const row of updated) Object.assign(row, body as Row);
        return Response.json(prefer.includes("return=representation") ? updated : []);
      }
      case "DELETE": {
        this.tables[name] = rows.filter((row) => !matches(row, filters));
        return new Response(null, { status: 204 });
      }
    }
    return pgError(405, "PGRST", "method");
  }
}

export interface FcmSent {
  token: string;
  message: Record<string, unknown> & { data: Record<string, string>; android: Record<string, unknown> };
}

export class FakeGoogle {
  sent: FcmSent[] = [];
  tokenRequests = 0;
  /** Per device token: responses to return (consumed in order); default is success. */
  responses = new Map<string, Array<() => Response | Promise<Response>>>();

  reset(): void {
    this.sent = [];
    this.tokenRequests = 0;
    this.responses.clear();
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.host === "oauth2.googleapis.com") {
      this.tokenRequests++;
      const form = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
      if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" || !form.get("assertion")) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ access_token: `access-${this.tokenRequests}`, expires_in: 3600, token_type: "Bearer" });
    }
    if (url.pathname !== "/v1/projects/ride-buddy-test/messages:send") return new Response("not found", { status: 404 });
    if (!request.headers.get("authorization")?.startsWith("Bearer access-")) return new Response("{}", { status: 401 });
    const { message } = (await request.json()) as { message: FcmSent["message"] & { token: string } };
    const queued = this.responses.get(message.token);
    const next = queued?.shift();
    if (next) return next();
    this.sent.push({ token: message.token, message });
    return Response.json({ name: `projects/ride-buddy-test/messages/${this.sent.length}` });
  }

  sentTo(token: string): FcmSent[] {
    return this.sent.filter((s) => s.token === token);
  }
}

export const supabase = new FakeSupabase();
export const google = new FakeGoogle();
supabase.reset();

const realFetch = globalThis.fetch;
let installed = false;

export function installFakeNetwork(): void {
  if (installed) return;
  installed = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const host = new URL(request.url).host;
    if (host === "supabase.test") return supabase.handle(request);
    if (host === "oauth2.googleapis.com" || host === "fcm.googleapis.com") return google.handle(request);
    if (host.endsWith(".r2.cloudflarestorage.com")) throw new Error("tests must not call R2 over HTTP");
    return realFetch(input, init);
  }) as typeof fetch;
}
