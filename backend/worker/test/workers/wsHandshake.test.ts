import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { GroupRide } from "../../src/group/GroupRide";
import { google, supabase } from "./fakes";
import { advance, api, connect, createRide, freezeTime, join, joinRide, newUser, processed, realTime, stub, upgrade } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("WebSocket upgrade (CONTRACTS §7.1)", () => {
  it("rejects requests that are not a ridebuddy.v1 upgrade with 426", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const noProtocol = await upgrade(ride.id, leader, { protocol: null });
    expect(noProtocol.status).toBe(426);
    expect((await noProtocol.json()) as object).toMatchObject({ error: { code: "UPGRADE_REQUIRED" } });
    expect((await upgrade(ride.id, leader, { protocol: "chat" })).status).toBe(426);
    const plain = await api("GET", `/v1/group-rides/${ride.id}/ws`, { user: leader });
    expect(plain.status).toBe(426);
  });

  it("rejects missing or invalid tokens with 401 before reaching the Durable Object", async () => {
    const ride = await createRide(await newUser());
    const res = await upgrade(ride.id, null);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("UNAUTHENTICATED");
    expect((await upgrade(ride.id, null, { token: "bad.token.here" })).status).toBe(401);
  });

  it("returns 404 for unknown rides, 403 for non-members and 410 for ended rides", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const stranger = await newUser();
    expect((await upgrade("0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b0404", stranger)).status).toBe(404);
    expect((await upgrade("not-a-uuid", stranger)).status).toBe(404);
    const forbidden = await upgrade(ride.id, stranger);
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: { code: string } }).error.code).toBe("NOT_A_MEMBER");
    await api("POST", `/v1/group-rides/${ride.id}/end`, { user: leader });
    const ended = await upgrade(ride.id, leader);
    expect(ended.status).toBe(410);
    expect(((await ended.json()) as { error: { code: string } }).error.code).toBe("RIDE_ENDED");
  });

  it("negotiates permessage-deflate when the client offers it (local runtime)", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const res = await upgrade(ride.id, leader, { headers: { "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits" } });
    expect(res.status).toBe(101);
    expect(res.headers.get("Sec-WebSocket-Extensions") ?? "").toMatch(/permessage-deflate/);
    res.webSocket!.accept();
    res.webSocket!.close(1000, "bye");
  });

  it("echoes the subprotocol and ignores client-supplied identity headers", async () => {
    const leader = await newUser("Asha");
    const ride = await createRide(leader);
    const other = await newUser("Mallory");
    await joinRide(other, ride.inviteCode);
    const res = await upgrade(ride.id, other, { headers: { "X-RB-User-Id": leader.userId } });
    expect(res.status).toBe(101);
    expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("ridebuddy.v1");
    const { TestSocket } = await import("./helpers");
    const socket = new TestSocket(res.webSocket!, other);
    const welcome = await socket.hello();
    expect(welcome.you).toEqual({ userId: other.userId, role: "MEMBER" });
  });
});

describe("hello / welcome", () => {
  it("returns a full snapshot and announces the member to others", async () => {
    const leader = await newUser("Asha");
    const ride = await createRide(leader, { name: "Nandi Hills Sunday", driftThresholdM: 2500 });
    const bob = await newUser("Bob");
    await joinRide(bob, ride.inviteCode);
    const a = await join(ride.id, leader);
    const b = await connect(ride.id, bob);
    const welcome = await b.hello({ displayName: "Bobby" });
    expect(welcome).toMatchObject({
      type: "welcome",
      protocol: 1,
      ackCseq: 1,
      latestSseq: 4, // 2 joins + 2 member_online
      groupRide: {
        id: ride.id,
        name: "Nandi Hills Sunday",
        status: "ACTIVE",
        leaderUserId: leader.userId,
        config: {
          driftThresholdM: 2500, driftClearRatio: 0.8, driftConfirmS: 20, driftClearConfirmS: 10, driftReraiseCooldownS: 60,
          staleAfterS: 15, offlineAfterS: 30, offlineAlertAfterS: 120, posIntervalMovingMs: 1000, posIntervalStoppedMs: 5000, stopRequestTtlS: 900,
        },
      },
      you: { userId: bob.userId, role: "MEMBER" },
      activeAlerts: [],
      regroupPoints: [],
    });
    expect(welcome.members.map((m: { displayName: string; role: string; status: string; joinOrder: number }) => [m.displayName, m.role, m.status, m.joinOrder])).toEqual([
      ["Asha", "LEADER", "ONLINE", 1],
      ["Bobby", "MEMBER", "ONLINE", 2],
    ]);
    expect(welcome.members[0]).toMatchObject({ pos: null, drifted: false, distanceToGroupM: null, styleCard: null });
    const online = await a.waitEvent("member_online", (e) => e.userId === bob.userId);
    expect(online.sseq).toBe(4);
    // The joining socket gets the welcome, not its own member_online event.
    expect(b.events("member_online")).toHaveLength(0);
  });

  it("requires hello first, within 10 s (4008), with protocol 1 (4009)", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const early = await connect(ride.id, leader);
    early.send({ type: "leave", cseq: 1 });
    const ack = await early.waitFor((f) => f.type === "ack");
    expect(ack).toEqual({ type: "ack", ackCseq: 1, ok: false, error: { code: "BAD_MESSAGE", message: "hello must be the first frame" } });

    advance(10_001);
    await runDurableObjectAlarm(stub(ride.id));
    expect((await early.waitClose()).code).toBe(4008);
    expect(early.ofType("error").at(-1)).toMatchObject({ code: "HELLO_TIMEOUT", fatal: true });

    const old = await connect(ride.id, leader);
    old.send({ type: "hello", cseq: 1, protocol: 2 });
    expect((await old.waitClose()).code).toBe(4009);
    expect(old.ofType("error")[0]).toMatchObject({ code: "UNSUPPORTED_PROTOCOL", fatal: true });
  });

  it("keeps one connection per user: the older socket is closed with 4010 and no offline event is emitted", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const bob = await newUser();
    await joinRide(bob, ride.inviteCode);
    const watcher = await join(ride.id, leader);
    const first = await join(ride.id, bob);
    await watcher.waitEvent("member_online", (e) => e.userId === bob.userId);
    const second = await connect(ride.id, bob);
    expect((await first.waitClose()).code).toBe(4010);
    expect(first.ofType("error").at(-1)).toMatchObject({ code: "REPLACED", fatal: true });
    await second.hello();
    await watcher.settle(50);
    expect(watcher.events("member_offline")).toHaveLength(0);
    expect(watcher.events("member_online")).toHaveLength(1);
  });

  it("answers the keepalive ping with pong without involving the handler", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const socket = await join(ride.id, leader);
    const before = await stub(ride.id).getMetrics();
    socket.send("ping");
    await socket.waitRaw("pong");
    const after = await stub(ride.id).getMetrics();
    expect(after.messagesIn).toBe(before.messagesIn);
  });
});

describe("malformed traffic (CONTRACTS §7.2, §7.7)", () => {
  it("answers unknown types with UNKNOWN_TYPE and keeps the connection", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const socket = await join(ride.id, leader);
    socket.send({ type: "chat", cseq: 2, text: "hi" });
    expect(await socket.waitFor((f) => f.type === "error")).toMatchObject({ code: "UNKNOWN_TYPE", fatal: false });
    expect(await socket.waitFor((f) => f.type === "ack")).toMatchObject({ ackCseq: 2, ok: false, error: { code: "UNKNOWN_TYPE" } });
    expect(socket.closeEvent).toBeNull();
  });

  it("rejects binary and oversize frames, and closes with 4000 after 10 malformed frames in 60 s", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const socket = await join(ride.id, leader);
    socket.ws.send(new Uint8Array([1, 2, 3]));
    expect(await socket.waitFor((f) => f.type === "error")).toMatchObject({ code: "BAD_MESSAGE", message: "binary frames are not supported" });
    socket.send(JSON.stringify({ type: "signal", cseq: 2, pad: "x".repeat(9000) }));
    expect(await socket.waitFor((f) => f.type === "error")).toMatchObject({ code: "BAD_MESSAGE", message: "frame exceeds 8 KiB" });
    for (let i = 0; i < 8; i++) socket.send("{not json");
    expect((await socket.waitClose()).code).toBe(4000);
    expect(socket.ofType("error").at(-1)).toMatchObject({ code: "BAD_MESSAGE", fatal: true });
  });

  it("rate-limits control frames to 20 per minute", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const socket = await join(ride.id, leader); // hello used one token
    const acks = [];
    for (let i = 0; i < 20; i++) acks.push(await socket.control({ type: "resync", lastSseq: 999 }));
    expect(acks.slice(0, 19).every((a) => a.ok)).toBe(true);
    expect(acks[19]).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
    advance(3000);
    expect((await socket.control({ type: "resync", lastSseq: 999 })).ok).toBe(true);
  });

  it("closes with 4029 as soon as a 60 s window exceeds 3× the limit, then refuses upgrades with a growing penalty", async () => {
    const leader = await newUser();
    const ride = await createRide(leader);
    const socket = await join(ride.id, leader);
    const baseline = (await stub(ride.id).getMetrics()).messagesIn;
    // 420 frames (3 × (2/s × 60 + 20/min)) in the window are tolerated: the hello was frame 1.
    for (let i = 0; i < 419; i++) socket.send({ type: "pos", tsMs: 1, lat: 0, lon: 0, hAccM: 1, speedMps: 0, moving: false });
    await processed(ride.id, baseline, 419);
    expect(socket.closeEvent).toBeNull();
    advance(30_000); // still the same window: the close must not wait for it to end
    socket.send({ type: "pos", tsMs: 1, lat: 0, lon: 0, hAccM: 1, speedMps: 0, moving: false });
    expect((await socket.waitClose()).code).toBe(4029);

    // Reconnecting at once is refused with 429 + Retry-After (60 s for a first offence).
    const refused = await upgrade(ride.id, leader);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    // The Worker remembers the penalty: even with the object's record cleared, it refuses
    // without asking the object until the penalty ends. Then the record is restored.
    const saved = await runInDurableObject(stub(ride.id), (instance: GroupRide) => {
      const record = (instance as unknown as { members: Map<string, { record: { penaltyUntilMs: number | null } }> }).members.get(leader.userId)!.record;
      const until = record.penaltyUntilMs;
      record.penaltyUntilMs = null;
      return until;
    });
    expect((await upgrade(ride.id, leader)).status).toBe(429);
    await runInDurableObject(stub(ride.id), (instance: GroupRide) => {
      (instance as unknown as { members: Map<string, { record: { penaltyUntilMs: number | null } }> }).members.get(leader.userId)!.record.penaltyUntilMs = saved;
    });

    // After the penalty the rider reconnects; a repeat offence within the hour doubles it.
    advance(60_000);
    const again = await join(ride.id, leader);
    for (let i = 0; i < 420; i++) again.send({ type: "pos", tsMs: 1, lat: 0, lon: 0, hAccM: 1, speedMps: 0, moving: false });
    expect((await again.waitClose(5000)).code).toBe(4029);
    const second = await upgrade(ride.id, leader);
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe("120");
  });
});
