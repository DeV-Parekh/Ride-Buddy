import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupRide } from "../../src/group/GroupRide";
import { google, supabase } from "./fakes";
import { advance, api, eventually, freezeTime, join, liveRide, newId, now, realTime, stub, type TestSocket } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("live positions (CONTRACTS §7.4 positions)", () => {
  it("coalesces positions at most once per second and never echoes a rider's own position", async () => {
    const { sockets, users } = await liveRide(["Asha", "Bob", "Cara"]);
    const [a, b, c] = sockets;
    advance(1001);
    a!.pos(0); // first frame of this second: runs the tick and flushes A to B and C
    await a!.barrier();
    b!.pos(100, { batteryPct: 55, courseRad: 1.5 });
    await b!.barrier();
    expect(a!.ofType("positions")).toHaveLength(0);
    expect((await b!.waitFor((f) => f.type === "positions")).items.map((i: { userId: string }) => i.userId)).toEqual([users[0]!.userId]);
    advance(1001);
    c!.pos(200);
    const toA = await a!.waitFor((f) => f.type === "positions");
    expect(toA.items.map((i: { userId: string }) => i.userId).sort()).toEqual([users[1]!.userId, users[2]!.userId].sort());
    expect(toA.items.find((i: { userId: string }) => i.userId === users[1]!.userId)).toMatchObject({
      lat: expect.any(Number), lon: expect.any(Number), hAccM: 5, speedMps: 15, courseRad: 1.5, moving: true, batteryPct: 55,
    });
    // C got A in the first flush and B in the second; never its own position.
    const toC = c!.ofType("positions").concat([await c!.waitFor((f) => f.type === "positions" && f.items.some((i: { userId: string }) => i.userId === users[1]!.userId))]);
    expect(toC.flatMap((f) => f.items.map((i: { userId: string }) => i.userId))).not.toContain(users[2]!.userId);
    expect(new Set(toC.flatMap((f) => f.items.map((i: { userId: string }) => i.userId)))).toEqual(new Set([users[0]!.userId, users[1]!.userId]));
  });

  it("drops positions that are not newer than the last one or far from server time (one error per minute)", async () => {
    const { sockets } = await liveRide(["Asha", "Bob"]);
    const [a] = sockets;
    advance(1001);
    a!.pos(0);
    a!.pos(10); // same tsMs → dropped
    a!.pos(20, { tsMs: now() - 400_000 }); // too old → dropped, but no second error within a minute
    await a!.waitFor((f) => f.type === "error" && f.code === "STALE_POSITION");
    await a!.settle(30);
    expect(a!.ofType("error").filter((e) => e.code === "STALE_POSITION")).toHaveLength(1);
  });

  it("limits positions to 2/s with a burst of 5", async () => {
    const { sockets, ride } = await liveRide(["Asha", "Bob"]);
    const [a, b] = sockets;
    advance(1001);
    const base = now();
    for (let i = 0; i < 8; i++) a!.pos(i, { tsMs: base + i });
    await a!.barrier();
    expect(a!.ofType("error").filter((e) => e.code === "RATE_LIMITED")).toHaveLength(1);
    // The first frame ran this second's tick and was flushed on its own.
    expect((await b!.waitFor((f) => f.type === "positions")).items[0].tsMs).toBe(base);
    advance(1001);
    b!.pos(0);
    // Frames 2..5 were accepted (burst of 5) and coalesced: only the newest is sent.
    const flush = await b!.waitFor((f) => f.type === "positions");
    expect(flush.items).toHaveLength(1);
    expect(flush.items[0].tsMs).toBe(base + 4);
    void ride;
  });
});

describe("presence (CONTRACTS §7.5)", () => {
  it("marks silent members STALE at 15 s, OFFLINE at 30 s (socket closed 1001), raises OFFLINE at 120 s and resolves on reconnect", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    const [a, b] = sockets;
    advance(1000);
    b!.pos(0);
    await b!.barrier();
    advance(15_500);
    await a!.barrier(); // A stays fresh and runs a tick
    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: users[0]! });
    expect(state.body.members.map((m: { status: string }) => m.status)).toEqual(["ONLINE", "STALE"]);

    advance(15_000);
    await a!.barrier();
    expect((await b!.waitClose()).code).toBe(1001);
    const offline = await a!.waitEvent("member_offline");
    expect(offline.event).toMatchObject({ userId: users[1]!.userId, lastPos: { hAccM: 5, moving: true } });
    expect(offline.event.lastSeenMs).toBe(now() - 30_500 - 0);

    // Keep A alive and run alarms until 120 s after B went offline.
    for (let t = 0; t < 12; t++) {
      advance(10_000);
      await a!.barrier();
      await runDurableObjectAlarm(stub(ride.id));
    }
    const raised = await a!.waitEvent("alert_raised");
    expect(raised.event.alert).toMatchObject({ kind: "OFFLINE", subjectUserId: users[1]!.userId, raisedBy: null, details: { lastSeenMs: offline.event.lastSeenMs } });
    expect(google.sent).toHaveLength(0); // OFFLINE alerts are not pushed

    const back = await join(ride.id, users[1]!);
    expect((await a!.waitEvent("member_online", (e) => e.userId === users[1]!.userId)).event.userId).toBe(users[1]!.userId);
    expect((await a!.waitEvent("alert_cleared")).event).toMatchObject({ alertId: raised.event.alert.alertId, reason: "RESOLVED", clearedBy: null });
    expect(back.ofType("welcome")[0].members[1].status).toBe("ONLINE");
  });
});

describe("drift through the Durable Object", () => {
  async function tick(sockets: TestSocket[], positions: number[]): Promise<void> {
    advance(1000);
    for (const [i, s] of sockets.entries()) {
      s.pos(positions[i]!, { speedMps: 0, moving: false });
      await s.barrier();
    }
  }

  it("raises DRIFT with a componentId, pushes only to leader/sweep/subject, and resolves with hysteresis", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Sid", "Bob", "Dev"]);
    const [leader, sweep, bob, dev] = sockets;
    await api("PUT", `/v1/group-rides/${ride.id}/members/${users[1]!.userId}/role`, { user: users[0]!, body: { role: "SWEEP" } });
    // The sweep and Bob drop off with push tokens; Asha and Dev stay connected.
    sweep!.close();
    bob!.close();
    await leader!.waitEvent("member_offline", (e) => e.userId === users[2]!.userId);
    const live = [leader!, dev!];

    for (let s = 0; s < 3; s++) await tick(live, [0, 50]);
    // Dev is 3 km away for 25 s with fresh fixes.
    for (let s = 0; s < 25; s++) await tick(live, [0, -3000]);
    const raised = await leader!.waitEvent("alert_raised", (e) => e.alert.kind === "DRIFT");
    expect(raised.event.alert).toMatchObject({
      kind: "DRIFT", subjectUserId: users[3]!.userId, raisedBy: null,
      details: { thresholdM: 2000, componentId: users[3]!.userId, componentSize: 1 },
    });
    expect(raised.event.alert.details.distanceToGroupM).toBeGreaterThan(2900);
    await eventually(() => expect(google.sent.map((s) => s.token)).toEqual([`push-${users[1]!.userId}`]));
    expect(google.sent[0]!.message.data.kind).toBe("DRIFT");
    expect(google.sent[0]!.message.android).toMatchObject({ collapse_key: "DRIFT", ttl: "900s" });

    // Back to 1.9 km: inside T but not inside 0.8·T, so nothing clears.
    for (let s = 0; s < 15; s++) await tick(live, [0, -1900]);
    expect(leader!.events("alert_cleared")).toHaveLength(0);
    const snapshot = await join(ride.id, users[2]!);
    const devState = snapshot.ofType("welcome")[0].members.find((m: { userId: string }) => m.userId === users[3]!.userId);
    expect(devState).toMatchObject({ drifted: true });
    expect(devState.distanceToGroupM).toBeGreaterThan(1800);

    for (let s = 0; s < 12; s++) await tick(live, [0, -100]);
    expect((await leader!.waitEvent("alert_cleared")).event).toMatchObject({ alertId: raised.event.alert.alertId, reason: "RESOLVED" });
  });

  it("does not re-raise a DRIFT the leader cancelled until the rider has rejoined", async () => {
    const { sockets, users } = await liveRide(["Asha", "Dev"]);
    const [leader, dev] = sockets;
    for (let s = 0; s < 25; s++) await tick([leader!, dev!], [0, -3000]);
    const raised = await leader!.waitEvent("alert_raised", (e) => e.alert.kind === "DRIFT");
    expect(await dev!.control({ type: "alert_cancel", alertId: raised.event.alert.alertId })).toMatchObject({ ok: false, error: { code: "NOT_LEADER" } });
    expect(await leader!.control({ type: "alert_cancel", alertId: raised.event.alert.alertId })).toMatchObject({ ok: true });
    for (let s = 0; s < 120; s++) await tick([leader!, dev!], [0, -3000]);
    expect(leader!.events("alert_raised").filter((e) => e.event.alert.kind === "DRIFT")).toHaveLength(1);
    void users;
  });
});

describe("durability across hibernation and reconnects", () => {
  it("rebuilds state after eviction: sockets keep working, positions and alerts survive, sseq stays gapless", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    const [a, b] = sockets;
    advance(1000);
    a!.pos(500);
    await a!.barrier();
    advance(6000);
    a!.pos(510); // attachment rewritten (≥ 5 s since the last write)
    await a!.barrier();
    const alertId = newId();
    await b!.control({ type: "stop_request", alertId, reason: "FUEL", lat: 1, lon: 1, tsMs: 1 });
    const before = (await b!.waitEvent("alert_raised")).sseq;

    await evictDurableObject(stub(ride.id));

    expect(await b!.control({ type: "alert_ack", alertId })).toMatchObject({ ok: true });
    const acked = await a!.waitEvent("alert_acked");
    expect(acked.sseq).toBe(before + 1);
    const cara = await join(ride.id, users[0]!);
    const welcome = cara.ofType("welcome")[0];
    expect(welcome.activeAlerts.map((x: { alertId: string }) => x.alertId)).toEqual([alertId]);
    expect(welcome.members[0].pos.lat).toBeCloseTo(12.9716 + 510 / 111_195.08, 5);
    expect(welcome.members.map((m: { status: string }) => m.status)).toEqual(["ONLINE", "ONLINE"]);
  });

  it("keeps the 10 s alarm chain going when the first event after an eviction is the alarm itself", async () => {
    const { ride } = await liveRide(["Asha", "Bob"]);
    await evictDurableObject(stub(ride.id));
    advance(10_000);
    expect(await runDurableObjectAlarm(stub(ride.id))).toBe(true);
    const next = await runInDurableObject(stub(ride.id), (_instance: GroupRide, state: DurableObjectState) => state.storage.getAlarm());
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThan(now());
    advance(10_000);
    expect(await runDurableObjectAlarm(stub(ride.id))).toBe(true);
  });

  it("replays missed events as backlog after a reconnect, and on resync", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    const [a, b] = sockets;
    await a!.settle(20);
    const lastSeen = Math.max(...b!.events().map((e) => e.sseq), b!.ofType("welcome")[0].latestSseq);
    b!.close();
    await a!.waitEvent("member_offline");
    for (let i = 0; i < 3; i++) await a!.control({ type: "signal", signalId: newId(), code: "HAZARD_AHEAD" });

    const again = await join(ride.id, users[1]!, { lastSseq: lastSeen });
    const backlog = await again.waitFor((f) => f.type === "backlog");
    expect(backlog.fromSseq).toBe(lastSeen + 1);
    expect(backlog.events.map((e: { event: { kind: string } }) => e.event.kind)).toEqual(["member_offline", "signal", "signal", "signal", "member_online"]);
    expect(backlog.events.map((e: { sseq: number }) => e.sseq)).toEqual([1, 2, 3, 4, 5].map((i) => lastSeen + i));
    expect(backlog).toMatchObject({ more: false, truncated: false });

    // A resync inside the 10 s backlog cooldown is acked at once; its backlog follows on the
    // first tick after the cooldown (amendment A10).
    expect(await again.control({ type: "resync", lastSseq: 0 })).toMatchObject({ ok: true });
    await again.settle(30);
    expect(again.ofType("backlog")).toHaveLength(1);
    advance(10_000);
    await again.barrier(); // runs a tick
    const full = await again.waitFor((f) => f.type === "backlog");
    expect(full.fromSseq).toBe(1);
    expect(full.toSseq).toBe(lastSeen + 5);
  });

  it("throttles backlog reads per rider across reconnects: cooldown, coalescing and a rows budget", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    await runInDurableObject(stub(ride.id), (instance: GroupRide) => {
      const internal = instance as unknown as { commit(fn: () => unknown[]): unknown[]; appendEvent(now: number, e: object): unknown };
      internal.commit(() => Array.from({ length: 2000 }, () => internal.appendEvent(now(), { kind: "regroup_cleared", regroupId: "x" })));
    });
    let bob = sockets[1]!;
    const fullReads = () => bob.ofType("backlog").filter((p) => p.fromSseq === 1).length;

    // Read 1 (≈ 2,000 rows).
    expect(await bob.control({ type: "resync", lastSseq: 0 })).toMatchObject({ ok: true });
    await bob.waitFor((f) => f.type === "backlog" && f.fromSseq === 1);

    // Reconnecting does not reset the cooldown: both resyncs are acked, and coalesced into one
    // deferred backlog from the smallest lastSseq once the cooldown has passed (read 2).
    bob.close();
    bob = await join(ride.id, users[1]!);
    expect(await bob.control({ type: "resync", lastSseq: 5 })).toMatchObject({ ok: true });
    expect(await bob.control({ type: "resync", lastSseq: 0 })).toMatchObject({ ok: true });
    await bob.settle(30);
    expect(bob.ofType("backlog")).toHaveLength(0);
    advance(10_000);
    await bob.barrier(); // runs a tick
    await bob.waitFor((f) => f.type === "backlog" && f.fromSseq === 1);
    await bob.settle(30);
    expect(fullReads()).toBe(1);

    // Read 3 exhausts the 6,000-row budget for this 10 min window; the next resync is refused.
    advance(10_000);
    expect(await bob.control({ type: "resync", lastSseq: 0 })).toMatchObject({ ok: true });
    await bob.waitFor((f) => f.type === "backlog" && f.fromSseq === 1);
    advance(10_000);
    expect(await bob.control({ type: "resync", lastSseq: 0 })).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
    advance(10 * 60_000);
    expect(await bob.control({ type: "resync", lastSseq: 0 })).toMatchObject({ ok: true });
  });

  it("prunes the event log beyond 2,000 events and reports truncation in backlog pages of ≤ 100", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    await runInDurableObject(stub(ride.id), (instance: GroupRide) => {
      const internal = instance as unknown as { commit(fn: () => unknown[]): unknown[]; appendEvent(now: number, e: object): unknown };
      internal.commit(() => Array.from({ length: 2200 }, () => internal.appendEvent(now(), { kind: "regroup_cleared", regroupId: "x" })));
    });
    sockets[1]!.close();
    const again = await join(ride.id, users[1]!, { lastSseq: 2 });
    const latest = again.ofType("welcome")[0].latestSseq;
    await again.waitFor((f) => f.type === "backlog" && f.more === false, 5000);
    const pages = again.ofType("backlog");
    expect(pages.every((p) => p.truncated === true && p.events.length <= 100)).toBe(true);
    const sseqs = pages.flatMap((p) => p.events.map((e: { sseq: number }) => e.sseq));
    expect(sseqs[sseqs.length - 1]).toBe(latest);
    expect(sseqs.length).toBeLessThanOrEqual(2100);
    expect(sseqs.length).toBeGreaterThanOrEqual(2000);
    expect(sseqs.every((s: number, i: number) => i === 0 || s === sseqs[i - 1] + 1)).toBe(true);
  });
});

describe("leaving and ending (CONTRACTS §7.3)", () => {
  it("leave: ack, close 1000, member_left to others, leadership passes on", async () => {
    const { sockets, users } = await liveRide(["Asha", "Bob", "Cara"]);
    const [leader, bob] = sockets;
    expect(await leader!.control({ type: "leave" })).toMatchObject({ ok: true });
    expect((await leader!.waitClose()).code).toBe(1000);
    expect((await bob!.waitEvent("member_left")).event).toEqual({ kind: "member_left", userId: users[0]!.userId, reason: "LEFT" });
    expect((await bob!.waitEvent("role_changed", (e) => e.role === "LEADER")).event.userId).toBe(users[1]!.userId);
  });

  it("end_ride: leader only; everyone gets ride_ended then close 4011; further upgrades get 410", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    const [leader, bob] = sockets;
    expect(await bob!.control({ type: "end_ride" })).toMatchObject({ ok: false, error: { code: "NOT_LEADER" } });
    expect(await leader!.control({ type: "end_ride" })).toMatchObject({ ok: true });
    expect((await bob!.waitEvent("ride_ended")).event).toEqual({ kind: "ride_ended", endedBy: users[0]!.userId, reason: "LEADER" });
    expect((await bob!.waitClose()).code).toBe(4011);
    expect((await leader!.waitClose()).code).toBe(4011);
    const { upgrade } = await import("./helpers");
    expect((await upgrade(ride.id, users[1]!)).status).toBe(410);
  });

  it("closes a removed member's socket with 4003", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    expect((await api("DELETE", `/v1/group-rides/${ride.id}/members/${users[1]!.userId}`, { user: users[0]! })).status).toBe(204);
    expect((await sockets[1]!.waitClose()).code).toBe(4003);
    expect((await sockets[0]!.waitEvent("member_left")).event.reason).toBe("REMOVED");
  });
});

describe("ride lifecycle on alarms", () => {
  it("ends after 6 h with nobody connected, archives (retrying on failure) and deletes storage 24 h later", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    for (const s of sockets) s.close();
    await eventually(async () => expect((await api("GET", `/v1/group-rides/${ride.id}`, { user: users[0]! })).body.members.every((m: { status: string }) => m.status === "OFFLINE")).toBe(true));

    advance(6 * 3600_000 + 1000);
    await runDurableObjectAlarm(stub(ride.id));
    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: users[0]! });
    expect(state.body.groupRide.status).toBe("ENDED");

    supabase.failNext = 1;
    await runDurableObjectAlarm(stub(ride.id)); // archive attempt fails
    expect(supabase.table("group_ride_events")).toHaveLength(0);
    advance(31_000);
    await runDurableObjectAlarm(stub(ride.id)); // retry succeeds
    const kinds = supabase.table("group_ride_events").map((e) => e.kind);
    expect(kinds.at(-1)).toBe("ride_ended");
    expect(supabase.table("group_ride_events").find((e) => e.kind === "ride_ended")?.payload).toMatchObject({ reason: "INACTIVITY", endedBy: null });

    advance(24 * 3600_000);
    await runDurableObjectAlarm(stub(ride.id));
    // The object is now empty (no alarm left); state is served from the Supabase archive.
    expect(await runDurableObjectAlarm(stub(ride.id))).toBe(false);
    expect((await stub(ride.id).getMetrics()).latestSseq).toBe(0);
    const archived = await api("GET", `/v1/group-rides/${ride.id}`, { user: users[0]! });
    expect(archived.status).toBe(200);
    expect(archived.body.groupRide.status).toBe("ENDED");
    expect(archived.body.members.map((m: { userId: string; status: string }) => [m.userId, m.status])).toEqual([
      [users[0]!.userId, "OFFLINE"],
      [users[1]!.userId, "OFFLINE"],
    ]);
  });

  it("ends after 48 h of ride time (MAX_DURATION)", async () => {
    const { sockets, ride } = await liveRide(["Asha", "Bob"]);
    advance(48 * 3600_000 + 1000);
    await runDurableObjectAlarm(stub(ride.id));
    expect((await sockets[0]!.waitClose()).code).toBeGreaterThanOrEqual(1001);
    const metrics = await stub(ride.id).getMetrics();
    expect(metrics.latestSseq).toBeGreaterThan(0);
    const { exports } = await import("cloudflare:workers");
    void exports;
    const state = await runInDurableObject(stub(ride.id), (instance: GroupRide) => (instance as unknown as { ride: { status: string; endReason: string } }).ride);
    expect(state).toMatchObject({ status: "ENDED", endReason: "MAX_DURATION" });
  });
});
