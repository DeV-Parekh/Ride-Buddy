// Regression tests for issues found in the post-build audit.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupRide } from "../../src/group/GroupRide";
import type { RideStore } from "../../src/group/store";
import { google, supabase } from "./fakes";
import { api, createRide, freezeTime, join, joinRide, liveRide, newId, newUser, realTime, signToken, stub } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("audit regressions", () => {
  it("announces a member who joins mid-ride to riders already connected", async () => {
    const { sockets, ride } = await liveRide(["Asha"]);
    const bob = await newUser("Bob");
    await joinRide(bob, ride.inviteCode);
    expect((await sockets[0]!.waitEvent("member_joined", (e) => e.userId === bob.userId)).event).toEqual({
      kind: "member_joined", userId: bob.userId, displayName: "Bob", role: "MEMBER", joinOrder: 2,
    });
  });

  it("promotes the next joiner when the ride has no active leader", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    expect((await api("DELETE", `/v1/group-rides/${ride.id}/members/${leader.userId}`, { user: leader })).status).toBe(204);
    const bob = await newUser("Bob");
    const res = await api("POST", "/v1/group-rides/join", { user: bob, body: { inviteCode: ride.inviteCode } });
    expect(res.body.role).toBe("LEADER");
    expect(res.body.groupRide.leaderUserId).toBe(bob.userId);
    expect((await api("POST", `/v1/group-rides/${ride.id}/end`, { user: bob })).status).toBe(200);
  });

  it("keeps a lone leader who left and rejoined as LEADER", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    await api("DELETE", `/v1/group-rides/${ride.id}/members/${leader.userId}`, { user: leader });
    const res = await api("POST", "/v1/group-rides/join", { user: leader, body: { inviteCode: ride.inviteCode } });
    expect(res.body).toMatchObject({ role: "LEADER", groupRide: { leaderUserId: leader.userId } });
    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: leader });
    expect(state.body.members[0].role).toBe("LEADER");
  });

  it("discards the Durable Object when the Supabase rows cannot be written", async () => {
    const leader = await newUser();
    let createdId: string | null = null;
    const original = supabase.handle.bind(supabase);
    supabase.handle = async (request: Request) => {
      const body = request.method === "POST" ? await request.clone().json().catch(() => null) : null;
      if (body && typeof body === "object" && "invite_code" in (body as object)) createdId = (body as { id: string }).id;
      return new URL(request.url).pathname === "/rest/v1/group_ride_members" ? Response.json({ code: "XX000", message: "boom" }, { status: 500 }) : original(request);
    };
    try {
      expect((await api("POST", "/v1/group-rides", { user: leader, body: { name: "x" } })).status).toBe(503);
    } finally {
      supabase.handle = original;
    }
    expect(createdId).not.toBeNull();
    const snapshot = await stub(createdId!).getSnapshot(leader.userId);
    expect(snapshot).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("throttles repeated authentication failures per IP without affecting other clients", async () => {
    const ip = "198.51.100.77";
    for (let i = 0; i < 30; i++) {
      expect((await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { token: "bad.token.x", headers: { "CF-Connecting-IP": ip } })).status).toBe(401);
    }
    const blocked = await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { token: "bad.token.x", headers: { "CF-Connecting-IP": ip } });
    expect(blocked.status).toBe(429);
    const good = await newUser();
    expect((await api("GET", "/v1/group-rides/0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d", { user: good })).status).toBe(404);
    void signToken;
  });

  it("refuses membership changes after the ride ended", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const bob = await newUser();
    await joinRide(bob, ride.inviteCode);
    await api("POST", `/v1/group-rides/${ride.id}/end`, { user: leader });
    const res = await api("DELETE", `/v1/group-rides/${ride.id}/members/${bob.userId}`, { user: leader });
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe("RIDE_ENDED");
  });

  it("survives an internal error in a frame handler and keeps the connection", async () => {
    const { sockets, ride } = await liveRide(["Asha", "Bob"]);
    await runInDurableObject(stub(ride.id), (instance: GroupRide) => {
      const store = (instance as unknown as { store: RideStore }).store;
      const original = store.saveAlert.bind(store);
      let failures = 1;
      store.saveAlert = (alert) => {
        if (failures-- > 0) throw new Error("disk on fire");
        original(alert);
      };
    });
    const alertId = newId();
    sockets[1]!.send({ type: "stop_request", cseq: 99, alertId, reason: "FUEL", lat: 1, lon: 1, tsMs: 1 });
    expect(await sockets[1]!.waitFor((f) => f.type === "error")).toMatchObject({ code: "INTERNAL", fatal: false });
    // The failed transaction left no gap: the retry gets the next sseq and both sides agree.
    expect(await sockets[1]!.control({ type: "stop_request", alertId, reason: "FUEL", lat: 1, lon: 1, tsMs: 1 })).toMatchObject({ ok: true });
    const raised = await sockets[0]!.waitEvent("alert_raised");
    const welcome = (await join(ride.id, (await newUser().then(async (u) => { await joinRide(u, ride.inviteCode); return u; })))).ofType("welcome")[0];
    expect(welcome.latestSseq).toBeGreaterThan(raised.sseq);
    expect(sockets[1]!.closeEvent).toBeNull();
  });
});
