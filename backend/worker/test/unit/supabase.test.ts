import { describe, expect, it } from "vitest";
import { SupabaseClient, UpstreamError, eq, inList } from "../../src/supabase/rest";

function recorder(response: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return response();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("SupabaseClient", () => {
  it("sends a new sb_secret_ key only on the apikey header", async () => {
    const r = recorder(() => Response.json([]));
    await new SupabaseClient({ url: "https://p.supabase.co/", secretKey: "sb_secret_abc", fetchImpl: r.fetchImpl }).select("group_rides", "select=id");
    const headers = r.calls[0]!.init.headers as Record<string, string>;
    expect(r.calls[0]!.url).toBe("https://p.supabase.co/rest/v1/group_rides?select=id");
    expect(headers.apikey).toBe("sb_secret_abc");
    expect(headers.authorization).toBeUndefined();
  });

  it("also sends a legacy service_role JWT as a bearer token", async () => {
    const r = recorder(() => Response.json([]));
    await new SupabaseClient({ url: "https://p.supabase.co", secretKey: "eyJhbGciOi.legacy.jwt", fetchImpl: r.fetchImpl }).select("t", "select=id");
    expect((r.calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer eyJhbGciOi.legacy.jwt");
  });

  it("builds upserts with on_conflict and Prefer resolution", async () => {
    const r = recorder(() => new Response(null, { status: 201 }));
    await new SupabaseClient({ url: "https://p.supabase.co", secretKey: "sb_secret_x", fetchImpl: r.fetchImpl }).insert(
      "group_ride_members",
      [{ a: 1 }],
      { onConflict: "group_ride_id,user_id", resolution: "merge-duplicates" },
    );
    expect(r.calls[0]!.url).toBe("https://p.supabase.co/rest/v1/group_ride_members?on_conflict=group_ride_id%2Cuser_id");
    expect((r.calls[0]!.init.headers as Record<string, string>).Prefer).toBe("return=minimal,resolution=merge-duplicates");
    expect(r.calls[0]!.init.body).toBe('[{"a":1}]');
  });

  it("maps PostgREST errors, recognising unique violations", async () => {
    const r = recorder(() => Response.json({ code: "23505", message: "duplicate key value" }, { status: 409 }));
    const client = new SupabaseClient({ url: "https://p.supabase.co", secretKey: "sb_secret_x", fetchImpl: r.fetchImpl });
    const error = await client.insert("group_rides", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).isUniqueViolation).toBe(true);
  });

  it("turns network failures into a 503 UpstreamError", async () => {
    const client = new SupabaseClient({
      url: "https://p.supabase.co",
      secretKey: "sb_secret_x",
      fetchImpl: (async () => {
        throw new TypeError("dns");
      }) as unknown as typeof fetch,
    });
    const error = (await client.select("t", "").catch((e: unknown) => e)) as UpstreamError;
    expect(error.status).toBe(503);
  });

  it("treats deleting an already-deleted auth user as success", async () => {
    const r = recorder(() => Response.json({ msg: "User not found" }, { status: 404 }));
    const client = new SupabaseClient({ url: "https://p.supabase.co", secretKey: "sb_secret_x", fetchImpl: r.fetchImpl });
    await expect(client.deleteAuthUser("u1")).resolves.toBeUndefined();
    expect(r.calls[0]!.url).toBe("https://p.supabase.co/auth/v1/admin/users/u1");
    expect(r.calls[0]!.init.method).toBe("DELETE");
  });

  it("refuses to start without configuration", () => {
    expect(() => new SupabaseClient({ url: "", secretKey: "" })).toThrow(UpstreamError);
  });

  it("URL-encodes filter values", () => {
    expect(eq("invite_code", "A&B=C")).toBe("invite_code=eq.A%26B%3DC");
    expect(inList("id", ["a", "b"])).toBe("id=in.(a,b)");
  });
  it("marks only transient upstream failures as retryable", () => {
    expect(new UpstreamError(503, "x").retryable).toBe(true);
    expect(new UpstreamError(429, "x").retryable).toBe(true);
    expect(new UpstreamError(408, "x").retryable).toBe(true);
    expect(new UpstreamError(400, "x", "22P02").retryable).toBe(false);
    expect(new UpstreamError(404, "x", "PGRST202").retryable).toBe(false);
    expect(new UpstreamError(409, "x", "23505").retryable).toBe(false);
  });
});
