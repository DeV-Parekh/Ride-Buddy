/**
 * Regressions for the second audit (privacy, abuse and free-tier findings). Each test names
 * the defect it pins down; see README "Server behaviour" and CONTRACTS amendments A8–A11.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupRide } from "../../src/group/GroupRide";
import { NIL_UUID } from "../../src/group/redact";
import { DAILY_QUOTAS } from "../../src/quota/UserQuota";
import { google, supabase } from "./fakes";
import { advance, api, createRide, eventually, freezeTime, join, joinRide, liveRide, newId, newUser, now, offset, realTime, stub } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("DPDP gate on group rides (CONTRACTS §10 group_ride_eligibility)", () => {
  it("refuses to create or join without the 18+ confirmation or the live-location consent", async () => {
    const leader = await newUser("Asha");
    supabase.eligibility.set(leader.userId, { adultConfirmed: false, groupLocationSharingConsent: true });
    const noAdult = await api("POST", "/v1/group-rides", { user: leader, body: { name: "Ride" } });
    expect(noAdult.status).toBe(403);
    expect(noAdult.body.error).toMatchObject({ code: "FORBIDDEN", details: { reason: "ADULT_CONFIRMATION_REQUIRED" } });
    supabase.eligibility.set(leader.userId, { adultConfirmed: true, groupLocationSharingConsent: false });
    const noConsent = await api("POST", "/v1/group-rides", { user: leader, body: { name: "Ride" } });
    expect(noConsent.body.error).toMatchObject({ code: "FORBIDDEN", details: { reason: "CONSENT_REQUIRED" } });
    expect(supabase.table("group_rides")).toHaveLength(0);

    supabase.eligibility.delete(leader.userId);
    const ride = await createRide(leader);
    const bob = await newUser("Bob");
    supabase.eligibility.set(bob.userId, { adultConfirmed: true, groupLocationSharingConsent: false });
    const join = await api("POST", "/v1/group-rides/join", { user: bob, body: { inviteCode: ride.inviteCode } });
    expect(join.status).toBe(403);
    expect(join.body.error.details.reason).toBe("CONSENT_REQUIRED");
    const snapshot = await api("GET", `/v1/group-rides/${ride.id}`, { user: leader });
    expect(snapshot.body.members.map((m: { userId: string }) => m.userId)).toEqual([leader.userId]);
    const rpc = supabase.requests.filter((r) => r.path === "/rest/v1/rpc/group_ride_eligibility");
    expect(rpc.at(-1)!.body).toEqual({ p_user_id: bob.userId });
  });

  it("caps group rides created per user per UTC day", async () => {
    const leader = await newUser();
    for (let i = 0; i < DAILY_QUOTAS.groupRidesPerDay; i++) await createRide(leader, { name: `Ride ${i}` });
    const refused = await api("POST", "/v1/group-rides", { user: leader, body: { name: "One more" } });
    expect(refused.status).toBe(429);
    expect(refused.body.error.details.limit).toBe("groupRidesPerDay");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});

describe("erasure of a rider during a live ride", () => {
  it("leaves nothing personal in the object's event log, alerts or archive (resync after DELETE /v1/me)", async () => {
    const { ride, users, sockets } = await liveRide(["Asha", "Bob", "Cara"]);
    const [leader, bob, cara] = sockets;
    const bobId = users[1]!.userId;
    advance(1001);
    bob!.pos(5000);
    await bob!.control({ type: "signal", signalId: newId(), code: "HAZARD_AHEAD", lat: 12.98, lon: 77.6 });
    const stopId = newId();
    await bob!.control({ type: "stop_request", alertId: stopId, reason: "FUEL", note: "near my home", lat: 12.99, lon: 77.61, tsMs: 1 });
    const caraStop = newId();
    await cara!.control({ type: "stop_request", alertId: caraStop, reason: "BREAK", lat: 12.9, lon: 77.5, tsMs: 1 });
    await bob!.control({ type: "alert_ack", alertId: caraStop });
    bob!.close();
    await leader!.waitEvent("member_offline", (e) => e.userId === bobId);

    const res = await api("DELETE", "/v1/me", { user: users[1]!, headers: { "X-Confirm-Delete": bobId } });
    expect(res.status).toBe(202);

    await leader!.control({ type: "resync", lastSseq: 0 });
    const backlog = await leader!.waitFor((f) => f.type === "backlog");
    const text = JSON.stringify(backlog.events);
    expect(text).not.toContain(bobId);
    expect(text).not.toContain("Bob");
    expect(text).not.toContain("near my home");
    expect(text).not.toContain("12.98");
    expect(text).not.toContain("12.99");
    expect(text).not.toContain(String(offset(5000).lat));
    const sseqs = backlog.events.map((e: { sseq: number }) => e.sseq);
    expect(sseqs.every((s: number, i: number) => s === i + 1)).toBe(true); // still gapless: no resync loop
    const kinds = backlog.events.map((e: { event: { kind: string } }) => e.event.kind);
    expect(kinds).toContain("signal");
    // Another rider's alert keeps its own data; only Bob's ack is anonymised.
    const caraRaised = backlog.events.find((e: { event: { kind: string; alert?: { alertId: string } } }) => e.event.alert?.alertId === caraStop);
    expect(caraRaised.event.alert).toMatchObject({ lat: 12.9, lon: 77.5 });
    const welcome = (await join(ride.id, users[2]!)).ofType("welcome")[0];
    expect(JSON.stringify(welcome)).not.toContain(bobId);
    expect(welcome.activeAlerts.find((a: { alertId: string }) => a.alertId === caraStop).ackedBy).toEqual([NIL_UUID]);

    // The archive drops the redacted events instead of storing nil-UUID copies.
    await api("POST", `/v1/group-rides/${ride.id}/end`, { user: users[0]! });
    await runDurableObjectAlarm(stub(ride.id));
    const archived = supabase.table("group_ride_events").filter((e) => e.group_ride_id === ride.id);
    expect(archived.length).toBeGreaterThan(0);
    expect(archived.some((e) => e.actor_user_id === NIL_UUID || e.subject_user_id === NIL_UUID)).toBe(false);
    expect(JSON.stringify(archived)).not.toContain(bobId);
  });
});

describe("per-member raise budgets (amendment A10)", () => {
  it("keeps one active SOS per rider and pushes at most 3 per 10 min, across reconnects; an SOS is never refused", async () => {
    const { ride, users, sockets } = await liveRide(["Asha", "Bob", "Cara"]);
    const caraToken = `push-${users[2]!.userId}`;
    sockets[2]!.close();
    await sockets[0]!.waitEvent("member_offline", (e) => e.userId === users[2]!.userId);
    let bob = sockets[1]!;
    const raised: string[] = [];
    for (let i = 0; i < 8; i++) {
      if (i === 4) {
        bob.close();
        bob = await join(ride.id, users[1]!);
      }
      const alertId = newId();
      raised.push(alertId);
      expect(await bob.control({ type: "sos", alertId, kind: "MANUAL", lat: 12.9 + i / 1000, lon: 77.6, hAccM: 5, tsMs: 1 })).toMatchObject({ ok: true });
    }
    const welcome = (await join(ride.id, users[0]!)).ofType("welcome")[0];
    const sos = welcome.activeAlerts.filter((a: { kind: string }) => a.kind === "SOS");
    expect(sos.map((a: { alertId: string }) => a.alertId)).toEqual([raised.at(-1)]);
    expect(sos[0].lat).toBeCloseTo(12.907);
    await eventually(() => expect(google.sentTo(caraToken).length).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(new Set(google.sentTo(caraToken).map((s) => s.message.data.alertId)).size).toBeLessThanOrEqual(3);

    // Ten minutes later the budget is back.
    advance(10 * 60_000);
    const fresh = newId();
    expect(await bob.control({ type: "sos", alertId: fresh, kind: "CRASH_DETECTED", lat: 12.9, lon: 77.6, hAccM: 5, tsMs: 1 })).toMatchObject({ ok: true });
    await eventually(() => expect(google.sentTo(caraToken).some((s) => s.message.data.alertId === fresh)).toBe(true));
  });

  it("allows 6 stop requests per rider per 10 min, even across reconnects", async () => {
    const { ride, users, sockets } = await liveRide(["Asha", "Bob"]);
    let bob = sockets[1]!;
    for (let i = 0; i < 6; i++) {
      if (i === 3) {
        bob.close();
        bob = await join(ride.id, users[1]!);
      }
      expect(await bob.control({ type: "stop_request", alertId: newId(), reason: "BREAK", lat: 1, lon: 1, tsMs: 1 })).toMatchObject({ ok: true });
    }
    expect(await bob.control({ type: "stop_request", alertId: newId(), reason: "BREAK", lat: 1, lon: 1, tsMs: 1 })).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
    advance(10 * 60_000);
    expect(await bob.control({ type: "stop_request", alertId: newId(), reason: "BREAK", lat: 1, lon: 1, tsMs: 1 })).toMatchObject({ ok: true });
  });
});

describe("push recipients and tokens", () => {
  it("pushes RIDE_ENDED only to members who are not online, never to the rider who ended it", async () => {
    const { ride, users, sockets } = await liveRide(["Asha", "Bob", "Cara"]);
    sockets[2]!.close();
    await sockets[0]!.waitEvent("member_offline", (e) => e.userId === users[2]!.userId);
    await api("POST", `/v1/group-rides/${ride.id}/end`, { user: users[0]! });
    // Only this ride's tokens: objects of earlier tests may still be delivering retries.
    const mine = () => google.sent.filter((s) => users.some((u) => s.token === `push-${u.userId}`));
    await eventually(() => expect(mine()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(mine().map((s) => s.token)).toEqual([`push-${users[2]!.userId}`]);
    expect(mine()[0]!.message.data.kind).toBe("RIDE_ENDED");
  });

  it("keeps a token stored by hello while an UNREGISTERED push for the old token was in flight", async () => {
    const { ride, users, sockets } = await liveRide(["Asha", "Bob"]);
    const [leader, bob] = sockets;
    bob!.close();
    await leader!.waitEvent("member_offline");
    const oldToken = `push-${users[1]!.userId}`;
    const newToken = `rotated-${users[1]!.userId}`;
    google.responses.set(oldToken, [
      async () => {
        // The app reconnects with its rotated token before FCM answers for the old one.
        const again = await join(ride.id, users[1]!, { pushToken: newToken });
        again.close();
        return Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
      },
    ]);
    await leader!.control({ type: "stop_request", alertId: newId(), reason: "FUEL", lat: 1, lon: 1, tsMs: 1 });
    await eventually(() => expect(google.responses.get(oldToken)).toHaveLength(0));
    await leader!.waitEvent("member_offline", (e) => e.userId === users[1]!.userId);
    await new Promise((r) => setTimeout(r, 50));
    const token = await runInDurableObject(stub(ride.id), (instance: GroupRide) =>
      (instance as unknown as { members: Map<string, { record: { pushToken: string | null } }> }).members.get(users[1]!.userId)!.record.pushToken,
    );
    expect(token).toBe(newToken);
  });
});

describe("validation and upstream errors", () => {
  it("accepts only integer drift thresholds and offline-alert delays (integer DB columns)", async () => {
    const leader = await newUser();
    const created = await api("POST", "/v1/group-rides", { user: leader, body: { name: "Ride", driftThresholdM: 1500.5 } });
    expect(created.status).toBe(400);
    expect(created.body.error.details.fields).toEqual(["driftThresholdM"]);
    const ride = await createRide(leader);
    const patch = await api("PATCH", `/v1/group-rides/${ride.id}`, { user: leader, body: { offlineAlertAfterS: 90.5 } });
    expect(patch.status).toBe(400);
    const socket = await join(ride.id, leader);
    expect(await socket.control({ type: "config_update", driftThresholdM: 1500.5 })).toMatchObject({ ok: false, error: { code: "BAD_MESSAGE" } });
  });

  it("maps a request Supabase rejects (4xx) to 500 INTERNAL, not a retryable 503", async () => {
    const leader = await newUser();
    supabase.rejectNext = 1;
    const res = await api("POST", "/v1/group-rides", { user: leader, body: { name: "x" } });
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("INTERNAL");
  });

  it("writes a config changed over the socket to Supabase when the ride is archived", async () => {
    const { ride, users, sockets } = await liveRide(["Asha"]);
    expect(await sockets[0]!.control({ type: "config_update", driftThresholdM: 3500 })).toMatchObject({ ok: true });
    await api("POST", `/v1/group-rides/${ride.id}/end`, { user: users[0]! });
    await runDurableObjectAlarm(stub(ride.id));
    expect(supabase.table("group_rides").find((r) => r.id === ride.id)).toMatchObject({ status: "ENDED", drift_threshold_m: 3500 });
  });
});

describe("unknown ride ids", () => {
  it("leave no SQLite schema behind in the object they address", async () => {
    const user = await newUser();
    const id = newId();
    expect((await api("GET", `/v1/group-rides/${id}`, { user })).status).toBe(404);
    const tables = await runInDurableObject(stub(id), (_instance, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
    );
    expect(tables).toEqual([]);
  });
});

describe("phone clocks that are wrong (fix age on the server clock)", () => {
  it("treats a fresh fix from a phone whose clock is 90 s behind as fresh", async () => {
    const { ride, users, sockets } = await liveRide(["Asha"]);
    const bobUser = await newUser("Bob");
    await joinRide(bobUser, ride.inviteCode);
    const bob = await join(ride.id, bobUser, { tsMs: now() - 90_000 });
    advance(1001);
    sockets[0]!.pos(0);
    bob.pos(100, { tsMs: now() - 90_000 });
    await bob.barrier();
    advance(1001);
    await sockets[0]!.barrier(); // tick: drift evaluation
    const welcome = (await join(ride.id, users[0]!)).ofType("welcome")[0];
    const bobState = welcome.members.find((m: { userId: string }) => m.userId === bobUser.userId);
    // Before the fix the 90 s "age" made Bob ineligible for drift (distance null).
    expect(bobState.distanceToGroupM).toBe(0);
  });

  it("accepts correct fixes again right after a fix stamped minutes in the future", async () => {
    const { sockets } = await liveRide(["Asha", "Bob"]);
    const [asha, bob] = sockets;
    advance(1001);
    bob!.pos(0, { tsMs: now() + 200_000 });
    await bob!.barrier();
    advance(1001);
    bob!.pos(50, { tsMs: now() });
    await bob!.barrier();
    expect(bob!.ofType("error").filter((e) => e.code === "STALE_POSITION")).toEqual([]);
    advance(1001);
    await asha!.barrier();
    await eventually(() => expect(asha!.ofType("positions").some((p) => p.items.some((i: { lat: number }) => i.lat === offset(50).lat))).toBe(true));
  });
});
