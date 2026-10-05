import { runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { google, supabase } from "./fakes";
import { advance, api, eventually, freezeTime, join, liveRide, newId, realTime, stub } from "./helpers";

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("stop requests (CONTRACTS §7.5)", () => {
  it("raises a durable alert for everyone, is idempotent on alertId, and is acked by members", async () => {
    const { sockets, users } = await liveRide(["Asha", "Bob", "Cara"]);
    const [leader, bob, cara] = sockets;
    const alertId = newId();
    const frame = { type: "stop_request", alertId, reason: "FUEL", note: "  Reserve light on  ", lat: 12.97, lon: 77.59, tsMs: 1 };
    expect(await bob!.control(frame)).toMatchObject({ ok: true });
    for (const s of [leader!, bob!, cara!]) {
      const event = await s.waitEvent("alert_raised");
      expect(event.event.alert).toMatchObject({
        alertId, kind: "STOP_REQUEST", subjectUserId: users[1]!.userId, raisedBy: users[1]!.userId,
        reason: "FUEL", note: "Reserve light on", lat: 12.97, lon: 77.59, details: {}, ackedBy: [], active: true,
      });
    }
    const retry = await bob!.control(frame);
    expect(retry).toEqual({ type: "ack", ackCseq: retry.ackCseq, ok: true, duplicate: true });

    expect(await cara!.control({ type: "alert_ack", alertId })).toMatchObject({ ok: true });
    expect((await leader!.waitEvent("alert_acked")).event).toEqual({ kind: "alert_acked", alertId, userId: users[2]!.userId });
    expect(await cara!.control({ type: "alert_ack", alertId })).toMatchObject({ ok: true, duplicate: true });
    expect(await cara!.control({ type: "alert_ack", alertId: newId() })).toMatchObject({ ok: false, error: { code: "ALERT_NOT_FOUND" } });
    await leader!.settle(50);
    expect(leader!.events("alert_raised")).toHaveLength(1);
    expect(leader!.events("alert_acked")).toHaveLength(1);
  });

  it("replaces a member's previous stop request (CANCELLED) and lets only the owner or leader cancel", async () => {
    const { sockets, users } = await liveRide(["Asha", "Bob", "Cara"]);
    const [leader, bob, cara] = sockets;
    const first = newId();
    const second = newId();
    await bob!.control({ type: "stop_request", alertId: first, reason: "BREAK", lat: 1, lon: 1, tsMs: 1 });
    await bob!.control({ type: "stop_request", alertId: second, reason: "FUEL", lat: 1, lon: 1, tsMs: 1 });
    expect((await leader!.waitEvent("alert_cleared")).event).toEqual({ kind: "alert_cleared", alertId: first, clearedBy: users[1]!.userId, reason: "CANCELLED" });

    expect(await cara!.control({ type: "alert_cancel", alertId: second })).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(await leader!.control({ type: "alert_cancel", alertId: second })).toMatchObject({ ok: true });
    expect((await cara!.waitEvent("alert_cleared", (e) => e.alertId === second)).event.clearedBy).toBe(users[0]!.userId);
    expect(await leader!.control({ type: "alert_cancel", alertId: second })).toMatchObject({ ok: true, duplicate: true });
  });

  it("expires after stopRequestTtlS (900 s) on the alarm", async () => {
    const { sockets, ride, users } = await liveRide(["Asha", "Bob"]);
    const alertId = newId();
    await sockets[1]!.control({ type: "stop_request", alertId, reason: "REGROUP", lat: 1, lon: 1, tsMs: 1 });
    advance(899_000);
    await runDurableObjectAlarm(stub(ride.id));
    // 899 s of silence also made both sockets stale (closed 1001); the alert is still active.
    expect((await sockets[0]!.waitClose()).code).toBe(1001);
    const leader = await join(ride.id, users[0]!);
    expect(leader.ofType("welcome")[0].activeAlerts.map((a: { alertId: string }) => a.alertId)).toEqual([alertId]);
    advance(1000);
    await runDurableObjectAlarm(stub(ride.id));
    expect((await leader.waitEvent("alert_cleared", (e) => e.alertId === alertId)).event).toMatchObject({ reason: "EXPIRED", clearedBy: null });
  });

  it("refuses more than 20 active stop requests but never refuses an SOS", async () => {
    const names = Array.from({ length: 22 }, (_, i) => `R${i}`);
    const { sockets } = await liveRide(names);
    for (let i = 1; i <= 20; i++) expect(await sockets[i]!.control({ type: "stop_request", alertId: newId(), reason: "BREAK", lat: 1, lon: 1, tsMs: 1 })).toMatchObject({ ok: true });
    expect(await sockets[21]!.control({ type: "stop_request", alertId: newId(), reason: "BREAK", lat: 1, lon: 1, tsMs: 1 })).toMatchObject({ ok: false, error: { code: "LIMIT_EXCEEDED" } });
    expect(await sockets[21]!.control({ type: "sos", alertId: newId(), kind: "MANUAL", lat: 1, lon: 1, hAccM: 5, tsMs: 1 })).toMatchObject({ ok: true });
  });
});

describe("SOS and push to disconnected members", () => {
  it("pushes an SOS to every member whose socket is down, never collapsible, and the subject or leader clears it", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob", "Cara", "Dev"]);
    const [leader, bob, cara, dev] = sockets;
    // Cara and Dev drop off (Dev never sent a push token on this connection… he did: helpers send one).
    cara!.close();
    dev!.close();
    await leader!.waitEvent("member_offline", (e) => e.userId === users[2]!.userId);
    await leader!.waitEvent("member_offline", (e) => e.userId === users[3]!.userId);

    const alertId = newId();
    expect(await bob!.control({ type: "sos", alertId, kind: "CRASH_DETECTED", lat: 12.9, lon: 77.6, hAccM: 6, tsMs: 1, details: { peakAccelMps2: 140, speedBeforeMps: 15 } })).toMatchObject({ ok: true });
    const raised = await leader!.waitEvent("alert_raised");
    expect(raised.event.alert).toMatchObject({ kind: "SOS", subjectUserId: users[1]!.userId, details: { kind: "CRASH_DETECTED", hAccM: 6, peakAccelMps2: 140, speedBeforeMps: 15 } });

    await eventually(() => expect(google.sent.map((s) => s.token).sort()).toEqual([`push-${users[2]!.userId}`, `push-${users[3]!.userId}`].sort()));
    const message = google.sent[0]!.message;
    expect(message.data).toEqual({ type: "group_alert", groupRideId: ride.id, alertId, kind: "SOS", subjectUserId: users[1]!.userId });
    expect(message.android).toMatchObject({ priority: "high", ttl: "3600s", notification: { channel_id: "sos_alerts", tag: alertId } });
    expect(message.android.collapse_key).toBeUndefined();
    expect((message as unknown as { notification: { title: string } }).notification.title).toBe("SOS: Bob needs help");

    expect(await sockets[0]!.control({ type: "alert_cancel", alertId })).toMatchObject({ ok: true });
  });

  it("drops a token FCM reports as UNREGISTERED and retries transient failures on the alarm", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob", "Cara"]);
    const [leader, bob, cara] = sockets;
    bob!.close();
    cara!.close();
    await leader!.waitEvent("member_offline", (e) => e.userId === users[2]!.userId);
    const bobToken = `push-${users[1]!.userId}`;
    const caraToken = `push-${users[2]!.userId}`;
    google.responses.set(bobToken, [() => Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 })]);
    google.responses.set(caraToken, [() => Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 })]);

    await leader!.control({ type: "stop_request", alertId: newId(), reason: "FUEL", lat: 1, lon: 1, tsMs: 1 });
    await eventually(() => expect(google.responses.get(caraToken)).toHaveLength(0));
    expect(google.sent).toHaveLength(0);
    advance(10_000);
    await runDurableObjectAlarm(stub(ride.id));
    await eventually(() => expect(google.sentTo(caraToken)).toHaveLength(1));
    const message = google.sentTo(caraToken)[0]!.message;
    expect(message.android).toMatchObject({ ttl: "900s", collapse_key: "STOP_REQUEST" });

    // Bob's token was dropped: a second alert is not pushed to him.
    await leader!.control({ type: "stop_request", alertId: newId(), reason: "BREAK", lat: 1, lon: 1, tsMs: 1 });
    await eventually(() => expect(google.sentTo(caraToken)).toHaveLength(2));
    expect(google.sentTo(bobToken)).toHaveLength(0);
  });

  it("does not push to members who are online or to the raiser", async () => {
    const { sockets } = await liveRide(["Asha", "Bob"]);
    await sockets[1]!.control({ type: "stop_request", alertId: newId(), reason: "FUEL", lat: 1, lon: 1, tsMs: 1 });
    await sockets[0]!.waitEvent("alert_raised");
    await new Promise((r) => setTimeout(r, 50));
    expect(google.sent).toHaveLength(0);
  });
});

describe("regroup points, config, signals and style cards", () => {
  it("lets only LEADER/SWEEP set and clear regroup points, idempotently, at most 10", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob", "Cara"]);
    const [leader, bob, cara] = sockets;
    const regroupId = newId();
    const set = { type: "regroup_set", regroupId, name: "Tea stall", lat: 13.1, lon: 77.6, radiusM: 150 };
    expect(await bob!.control(set)).toMatchObject({ ok: false, error: { code: "NOT_LEADER" } });
    await api("PUT", `/v1/group-rides/${ride.id}/members/${users[1]!.userId}/role`, { user: users[0]!, body: { role: "SWEEP" } });
    expect((await cara!.waitEvent("role_changed")).event).toEqual({ kind: "role_changed", userId: users[1]!.userId, role: "SWEEP" });
    expect(await bob!.control(set)).toMatchObject({ ok: true });
    expect((await cara!.waitEvent("regroup_set")).event.regroup).toMatchObject({ regroupId, name: "Tea stall", radiusM: 150, setBy: users[1]!.userId });
    expect(await bob!.control(set)).toMatchObject({ ok: true, duplicate: true });
    for (let i = 0; i < 9; i++) expect(await leader!.control({ ...set, regroupId: newId() })).toMatchObject({ ok: true });
    expect(await leader!.control({ ...set, regroupId: newId() })).toMatchObject({ ok: false, error: { code: "LIMIT_EXCEEDED" } });
    expect(await leader!.control({ type: "regroup_clear", regroupId })).toMatchObject({ ok: true });
    expect((await cara!.waitEvent("regroup_cleared")).event).toEqual({ kind: "regroup_cleared", regroupId });
    expect(await leader!.control({ type: "regroup_clear", regroupId })).toMatchObject({ ok: true, duplicate: true });
    expect(await leader!.control({ type: "regroup_clear", regroupId: newId() })).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    cara!.close();
    const welcome = (await join(ride.id, users[2]!)).ofType("welcome")[0];
    expect(welcome.regroupPoints).toHaveLength(9);
    expect(welcome.regroupPoints.some((r: { regroupId: string }) => r.regroupId === regroupId)).toBe(false);
  });

  it("applies leader config updates and broadcasts config_changed", async () => {
    const { sockets } = await liveRide(["Asha", "Bob"]);
    expect(await sockets[1]!.control({ type: "config_update", driftThresholdM: 4000 })).toMatchObject({ ok: false, error: { code: "NOT_LEADER" } });
    expect(await sockets[0]!.control({ type: "config_update", driftThresholdM: 4000, offlineAlertAfterS: 300 })).toMatchObject({ ok: true });
    const changed = await sockets[1]!.waitEvent("config_changed");
    expect(changed.event.config).toMatchObject({ driftThresholdM: 4000, offlineAlertAfterS: 300, driftClearRatio: 0.8 });
    expect(await sockets[0]!.control({ type: "config_update", driftThresholdM: 4000 })).toMatchObject({ ok: true });
    await sockets[1]!.settle(30);
    expect(sockets[1]!.events("config_changed")).toHaveLength(1);
  });

  it("broadcasts quick signals once per signalId", async () => {
    const { sockets, users } = await liveRide(["Asha", "Bob"]);
    const signalId = newId();
    expect(await sockets[1]!.control({ type: "signal", signalId, code: "ANIMAL_ON_ROAD", lat: 12.9, lon: 77.5 })).toMatchObject({ ok: true });
    expect((await sockets[0]!.waitEvent("signal")).event).toEqual({ kind: "signal", signalId, userId: users[1]!.userId, code: "ANIMAL_ON_ROAD", lat: 12.9, lon: 77.5 });
    expect(await sockets[1]!.control({ type: "signal", signalId, code: "ANIMAL_ON_ROAD" })).toMatchObject({ ok: true, duplicate: true });
  });

  it("shares a speed-free style card that appears in the welcome snapshot", async () => {
    const { sockets, users, ride } = await liveRide(["Asha", "Bob"]);
    const card = { rideId: newId(), bands: { brakingSmoothness: "EXCELLENT", cornerConsistency: "GOOD" }, brakingTiming: { noBrakingShare: 0.4, beforeTurnInShare: 0.4, trailBrakingShare: 0.15, midCornerShare: 0.05 }, leanP95Rad: 0.44, maxSpeedMps: 40 };
    expect(await sockets[1]!.control({ type: "style_card_share", card })).toMatchObject({ ok: true });
    const shared = await sockets[0]!.waitEvent("style_card_shared");
    expect(JSON.stringify(shared)).not.toMatch(/maxSpeed/);
    expect(shared.event.card.bands.brakingSmoothness).toBe("EXCELLENT");
    expect(await sockets[1]!.control({ type: "style_card_share", card })).toMatchObject({ ok: true, duplicate: true });
    sockets[0]!.close();
    const again = await join(ride.id, users[0]!);
    const welcome = again.ofType("welcome")[0];
    expect(welcome.members[1].styleCard).toMatchObject({ leanP95Rad: 0.44 });
  });
});
