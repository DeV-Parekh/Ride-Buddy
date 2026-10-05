/**
 * Minimal Supabase client for the Worker's privileged writes (CONTRACTS §9 "Database access"):
 * PostgREST with the secret key, plus the Auth Admin API for account deletion.
 *
 * Key handling (Supabase "API keys" guide): new `sb_secret_…` keys are not JWTs and must be
 * sent only on the `apikey` header; a legacy `service_role` key is a JWT and is also sent as
 * `Authorization: Bearer`.
 */
export class UpstreamError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** PostgreSQL error code from PostgREST (for example 23505 unique_violation). */
    readonly pgCode: string | null = null,
  ) {
    super(message);
  }

  /** Worth retrying later: network failures, 5xx, 408 and 429. Other 4xx fail the same way again. */
  get retryable(): boolean {
    return this.status >= 500 || this.status === 408 || this.status === 429 || this.status < 400;
  }

  get isUniqueViolation(): boolean {
    return this.status === 409 && this.pgCode === "23505";
  }
}

export interface SupabaseOptions {
  url: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Row = Record<string, unknown>;

export class SupabaseClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: SupabaseOptions) {
    if (!options.url || !options.secretKey) throw new UpstreamError(503, "Supabase is not configured");
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** GET /rest/v1/{table}?{query}. `query` must already be URL-encoded (use `eq()` etc.). */
  async select<T extends Row>(table: string, query: string): Promise<T[]> {
    const response = await this.request("GET", `/rest/v1/${table}?${query}`);
    return (await response.json()) as T[];
  }

  /** INSERT, optionally as an upsert (`onConflict` columns with merge or ignore semantics). */
  async insert(
    table: string,
    rows: Row | Row[],
    options: { onConflict?: string; resolution?: "merge-duplicates" | "ignore-duplicates" } = {},
  ): Promise<void> {
    const params = options.onConflict ? `?on_conflict=${encodeURIComponent(options.onConflict)}` : "";
    const prefer = ["return=minimal"];
    if (options.resolution) prefer.push(`resolution=${options.resolution}`);
    await this.request("POST", `/rest/v1/${table}${params}`, rows, { Prefer: prefer.join(",") });
  }

  /** PATCH rows matching `filter` (URL-encoded PostgREST filter). Returns the updated rows. */
  async update<T extends Row>(table: string, filter: string, patch: Row): Promise<T[]> {
    const response = await this.request("PATCH", `/rest/v1/${table}?${filter}`, patch, { Prefer: "return=representation" });
    return (await response.json()) as T[];
  }

  async delete(table: string, filter: string): Promise<void> {
    await this.request("DELETE", `/rest/v1/${table}?${filter}`, undefined, { Prefer: "return=minimal" });
  }

  /** Calls a PostgREST RPC (`public` schema function) with named arguments; returns its JSON result. */
  async rpc<T>(fn: string, args: Row = {}): Promise<T> {
    const response = await this.request("POST", `/rest/v1/rpc/${fn}`, args);
    return (await response.json()) as T;
  }

  /** Auth Admin API: deletes the user; user-owned rows cascade (CONTRACTS §10). 404 = already gone. */
  async deleteAuthUser(userId: string): Promise<void> {
    try {
      await this.request("DELETE", `/auth/v1/admin/users/${encodeURIComponent(userId)}`);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return;
      throw error;
    }
  }

  private async request(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> {
    const headers: Record<string, string> = { apikey: this.options.secretKey, accept: "application/json", ...extraHeaders };
    if (!this.options.secretKey.startsWith("sb_")) headers.authorization = `Bearer ${this.options.secretKey}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 8000),
      });
    } catch (error) {
      throw new UpstreamError(503, `Supabase request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.ok) return response;
    let pgCode: string | null = null;
    let message = `Supabase responded ${response.status}`;
    try {
      const data = (await response.json()) as { code?: unknown; message?: unknown; msg?: unknown };
      if (typeof data.code === "string") pgCode = data.code;
      const detail = data.message ?? data.msg;
      if (typeof detail === "string") message = `${message}: ${detail.slice(0, 200)}`;
    } catch {
      // Non-JSON error body: keep the status-only message.
    }
    throw new UpstreamError(response.status, message, pgCode);
  }
}

/** PostgREST `eq` filter with a URL-encoded value. */
export function eq(column: string, value: string | number | boolean): string {
  return `${column}=eq.${encodeURIComponent(String(value))}`;
}

/** PostgREST `in` filter for UUIDs/identifiers (values must not contain commas or parentheses). */
export function inList(column: string, values: readonly string[]): string {
  return `${column}=in.(${values.map((v) => encodeURIComponent(v)).join(",")})`;
}
