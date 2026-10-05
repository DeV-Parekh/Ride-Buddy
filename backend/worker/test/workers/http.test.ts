import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { google, supabase } from "./fakes";
import { api, createRide, freezeTime, joinRide, newUser, realTime, signToken, stub } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("GET /v1/health", () => {
  it("needs no auth and reports version and server time", async () => {
    const res = await api("GET", "/v1/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, version: "0.1.0" });
    expect(typeof res.body.serverTimeMs).toBe("number");
  });
});

describe("authentication", () => {
  it("rejects a missing token with 401 UNAUTHENTICATED in the CONTRACTS §12 body", async () => {
    const res = await api("POST", "/v1/group-rides", { body: { name: "x" } });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: "UNAUTHENTICATED", message: "missing bearer token", details: {} } });
  });

  it("rejects an expired token with TOKEN_EXPIRED", async () => {
    const token = await signToken({ sub: "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d" }, { expInS: -120 });
    const res = await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { token });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("TOKEN_EXPIRED");
  });

  it("rejects tokens with an unknown key, a wrong role or an anonymous session", async () => {
    const sub = "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d";
    for (const token of [
      await signToken({ sub }, { kid: "unknown-kid" }),
      await signToken({ sub, role: "anon" }),
      await signToken({ sub, is_anonymous: true }),
      "not.a.jwt",
    ]) {
      const res = await api("POST", "/v1/group-rides", { token, body: { name: "x" } });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("UNAUTHENTICATED");
    }
  });

  it("returns 404 for unknown endpoints", async () => {
    const user = await newUser();
    expect((await api("GET", "/v1/nope", { user })).status).toBe(404);
    expect((await api("DELETE", "/v1/group-rides", { user })).status).toBe(404);
  });
});

describe("group ride lifecycle over HTTP", () => {
  it("creates a ride: DO initialised, rows written to Supabase, invite code and wsUrl returned", async () => {
    const leader = await newUser("Asha");
    const res = await api("POST", "/v1/group-rides", { user: leader, body: { name: "  Nandi Hills Sunday  ", driftThresholdM: 3000 } });
    expect(res.status).toBe(201);
    const ride = res.body.groupRide;
    expect(ride).toMatchObject({ name: "Nandi Hills Sunday", status: "ACTIVE", leaderUserId: leader.userId, endedAt: null, config: { driftThresholdM: 3000, offlineAlertAfterS: 120 } });
    expect(res.body.inviteCode).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    expect(res.body.wsUrl).toBe(`wss://api.test/v1/group-rides/${ride.id}/ws`);
    expect(supabase.table("group_rides")).toEqual([
      expect.objectContaining({ id: ride.id, created_by: leader.userId, invite_code: res.body.inviteCode, status: "ACTIVE", drift_threshold_m: 3000 }),
    ]);
    expect(supabase.table("group_ride_members")).toEqual([
      expect.objectContaining({ group_ride_id: ride.id, user_id: leader.userId, role: "LEADER", join_order: 1 }),
    ]);
  });

  it("validates the body and lists invalid fields", async () => {
    const leader = await newUser();
    const res = await api("POST", "/v1/group-rides", { user: leader, body: { name: "", driftThresholdM: 100 } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(res.body.error.details.fields.sort()).toEqual(["driftThresholdM", "name"]);
    expect((await api("POST", "/v1/group-rides", { user: leader, body: "{oops" })).body.error.code).toBe("VALIDATION_FAILED");
    expect((await api("POST", "/v1/group-rides", { user: leader, body: { name: "x".repeat(20_000) } })).status).toBe(413);
  });

  it("retries the invite code on a unique collision among active rides", async () => {
    const leader = await newUser();
    const first = await createRide(leader);
    // Force the next generated code to collide by making every code look taken once.
    const original = supabase.handle.bind(supabase);
    let collisions = 0;
    supabase.handle = async (request: Request) => {
      if (request.method === "POST" && new URL(request.url).pathname === "/rest/v1/group_rides" && collisions === 0) {
        collisions++;
        return Response.json({ code: "23505", message: "dup" }, { status: 409 });
      }
      return original(request);
    };
    try {
      const second = await createRide(leader, { name: "Second" });
      expect(second.inviteCode).not.toBe(first.inviteCode);
      expect(collisions).toBe(1);
    } finally {
      supabase.handle = original;
    }
  });

  it("joins by invite code (case-insensitive, idempotent) and lists members in join order", async () => {
    const leader = await newUser("Asha");
    const ride = await createRide(leader);
    const bob = await newUser("Bob");
    const res = await api("POST", "/v1/group-rides/join", { user: bob, body: { inviteCode: ride.inviteCode.toLowerCase() } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: "MEMBER", groupRide: { id: ride.id }, wsUrl: `wss://api.test/v1/group-rides/${ride.id}/ws` });
    expect((await api("POST", "/v1/group-rides/join", { user: bob, body: { inviteCode: ride.inviteCode } })).status).toBe(200);

    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: bob });
    expect(state.status).toBe(200);
    expect(state.body.members.map((m: { displayName: string; joinOrder: number; role: string; status: string }) => [m.displayName, m.joinOrder, m.role, m.status])).toEqual([
      ["Asha", 1, "LEADER", "OFFLINE"],
      ["Bob", 2, "MEMBER", "OFFLINE"],
    ]);
    expect(supabase.table("group_ride_members").filter((m) => m.group_ride_id === ride.id)).toHaveLength(2);
  });

  it("reports unknown invite codes, ended rides and full rides", async () => {
    const leader = await newUser();
    const user = await newUser();
    expect((await api("POST", "/v1/group-rides/join", { user, body: { inviteCode: "ZZZZZZ" } })).body.error.code).toBe("INVITE_NOT_FOUND");
    expect((await api("POST", "/v1/group-rides/join", { user, body: { inviteCode: "0O1IL!" } })).status).toBe(404);

    const ride = await createRide(leader);
    for (let i = 0; i < 29; i++) await joinRide(await newUser(`R${i}`), ride.inviteCode);
    const full = await api("POST", "/v1/group-rides/join", { user, body: { inviteCode: ride.inviteCode } });
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe("GROUP_FULL");

    expect((await api("POST", `/v1/group-rides/${ride.id}/end`, { user: leader })).status).toBe(200);
    const ended = await api("POST", "/v1/group-rides/join", { user, body: { inviteCode: ride.inviteCode } });
    expect(ended.status).toBe(410);
    expect(ended.body.error.code).toBe("RIDE_ENDED");
  });

  it("keeps non-members out of ride state", async () => {
    const ride = await createRide(await newUser());
    const stranger = await newUser();
    const res = await api("GET", `/v1/group-rides/${ride.id}`, { user: stranger });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("NOT_A_MEMBER");
    expect((await api("GET", "/v1/group-rides/not-a-uuid", { user: stranger })).status).toBe(404);
    expect((await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { user: stranger })).status).toBe(404);
  });

  it("lets only the leader patch the ride, and syncs the change to Supabase", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const member = await newUser();
    await joinRide(member, ride.inviteCode);
    expect((await api("PATCH", `/v1/group-rides/${ride.id}`, { user: member, body: { name: "Mine" } })).body.error.code).toBe("NOT_LEADER");
    expect((await api("PATCH", `/v1/group-rides/${ride.id}`, { user: leader, body: {} })).status).toBe(400);
    const res = await api("PATCH", `/v1/group-rides/${ride.id}`, { user: leader, body: { name: "Coorg loop", driftThresholdM: 5000, offlineAlertAfterS: 300 } });
    expect(res.status).toBe(200);
    expect(res.body.groupRide).toMatchObject({ name: "Coorg loop", config: { driftThresholdM: 5000, offlineAlertAfterS: 300 } });
    expect(supabase.table("group_rides").find((r) => r.id === ride.id)).toMatchObject({ name: "Coorg loop", drift_threshold_m: 5000 });
  });

  it("transfers leadership with PUT role and demotes the old leader", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const bob = await newUser();
    await joinRide(bob, ride.inviteCode);
    const res = await api("PUT", `/v1/group-rides/${ride.id}/members/${bob.userId}/role`, { user: leader, body: { role: "LEADER" } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: bob.userId, role: "LEADER" });
    const rows = supabase.table("group_ride_members").filter((m) => m.group_ride_id === ride.id);
    expect(rows.find((m) => m.user_id === bob.userId)?.role).toBe("LEADER");
    expect(rows.find((m) => m.user_id === leader.userId)?.role).toBe("MEMBER");
    // The old leader can no longer change roles.
    expect((await api("PUT", `/v1/group-rides/${ride.id}/members/${bob.userId}/role`, { user: leader, body: { role: "SWEEP" } })).body.error.code).toBe("NOT_LEADER");
    expect((await api("PUT", `/v1/group-rides/${ride.id}/members/${leader.userId}/role`, { user: bob, body: { role: "BOSS" } })).status).toBe(400);
    expect((await api("PUT", `/v1/group-rides/${ride.id}/members/${bob.userId}/role`, { user: bob, body: { role: "MEMBER" } })).body.error.code).toBe("CONFLICT");
  });

  it("removes members: leader removes anyone (no rejoin), members remove themselves (can rejoin)", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const bob = await newUser();
    const cara = await newUser();
    await joinRide(bob, ride.inviteCode);
    await joinRide(cara, ride.inviteCode);
    expect((await api("DELETE", `/v1/group-rides/${ride.id}/members/${cara.userId}`, { user: bob })).body.error.code).toBe("NOT_LEADER");
    expect((await api("DELETE", `/v1/group-rides/${ride.id}/members/${cara.userId}`, { user: leader })).status).toBe(204);
    expect((await api("POST", "/v1/group-rides/join", { user: cara, body: { inviteCode: ride.inviteCode } })).body.error.code).toBe("FORBIDDEN");
    expect((await api("DELETE", `/v1/group-rides/${ride.id}/members/${bob.userId}`, { user: bob })).status).toBe(204);
    expect(supabase.table("group_ride_members").find((m) => m.user_id === bob.userId)?.left_at).not.toBeNull();
    await joinRide(bob, ride.inviteCode);
    expect(supabase.table("group_ride_members").find((m) => m.user_id === bob.userId)?.left_at).toBeNull();
    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: leader });
    expect(state.body.members.map((m: { status: string }) => m.status)).toEqual(["OFFLINE", "OFFLINE", "LEFT"]);
  });

  it("passes leadership to the first SWEEP when the leader leaves", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const bob = await newUser();
    const sweep = await newUser();
    await joinRide(bob, ride.inviteCode);
    await joinRide(sweep, ride.inviteCode);
    await api("PUT", `/v1/group-rides/${ride.id}/members/${sweep.userId}/role`, { user: leader, body: { role: "SWEEP" } });
    expect((await api("DELETE", `/v1/group-rides/${ride.id}/members/${leader.userId}`, { user: leader })).status).toBe(204);
    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: bob });
    expect(state.body.groupRide.leaderUserId).toBe(sweep.userId);
    expect(supabase.table("group_ride_members").find((m) => m.user_id === sweep.userId)?.role).toBe("LEADER");
  });

  it("ends a ride (leader only, idempotent) and archives it to Supabase from the alarm", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const bob = await newUser();
    await joinRide(bob, ride.inviteCode);
    expect((await api("POST", `/v1/group-rides/${ride.id}/end`, { user: bob })).body.error.code).toBe("NOT_LEADER");
    const ended = await api("POST", `/v1/group-rides/${ride.id}/end`, { user: leader });
    expect(ended.status).toBe(200);
    expect(ended.body.groupRide.status).toBe("ENDED");
    expect((await api("POST", `/v1/group-rides/${ride.id}/end`, { user: leader })).status).toBe(200);
    expect(supabase.table("group_rides").find((r) => r.id === ride.id)?.status).toBe("ENDED");

    const { runDurableObjectAlarm } = await import("cloudflare:test");
    expect(await runDurableObjectAlarm(stub(ride.id))).toBe(true);
    const events = supabase.table("group_ride_events").filter((e) => e.group_ride_id === ride.id);
    expect(events.map((e) => e.kind)).toEqual(["member_joined", "member_joined", "ride_ended"]);
    expect(events.map((e) => e.sseq)).toEqual([1, 2, 3]);
  });

  it("returns 503 UPSTREAM_UNAVAILABLE when Supabase is down", async () => {
    const leader = await newUser();
    supabase.failNext = 1;
    const res = await api("POST", "/v1/group-rides", { user: leader, body: { name: "x" } });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("UPSTREAM_UNAVAILABLE");
  });

  it("serves an archived ride from Supabase after the Durable Object deleted its storage", async () => {
    const leader = await newUser("Asha");
    const id = "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b0001";
    supabase.table("group_rides").push({ id, name: "Old ride", status: "ENDED", created_by: leader.userId, drift_threshold_m: 2000, created_at: "2026-10-01T01:00:00+00:00", ended_at: "2026-10-01T05:00:00+00:00", invite_code: "ABCDEF" });
    supabase.table("group_ride_members").push({ group_ride_id: id, user_id: leader.userId, role: "LEADER", join_order: 1, joined_at: "2026-10-01T01:00:00+00:00", left_at: null });
    supabase.table("profiles").push({ id: leader.userId, display_name: "Asha" });
    const res = await api("GET", `/v1/group-rides/${id}`, { user: leader });
    expect(res.status).toBe(200);
    expect(res.body.groupRide).toMatchObject({ name: "Old ride", status: "ENDED", leaderUserId: leader.userId, endedAt: "2026-10-01T05:00:00.000Z" });
    expect(res.body.members).toEqual([{ userId: leader.userId, displayName: "Asha", role: "LEADER", joinOrder: 1, status: "OFFLINE", joinedAt: "2026-10-01T01:00:00.000Z" }]);
    expect((await api("GET", `/v1/group-rides/${id}`, { user: await newUser() })).status).toBe(403);
  });
});

describe("HTTP rate limiting", () => {
  it("allows 60 requests per minute per user, then 429 with Retry-After", async () => {
    const user = await newUser();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { user })).status);
    expect(statuses.slice(0, 60).every((s) => s === 404)).toBe(true);
    const limited = await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { user });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(env.HTTP_RATE_LIMITER).toBeUndefined();
  });
});
