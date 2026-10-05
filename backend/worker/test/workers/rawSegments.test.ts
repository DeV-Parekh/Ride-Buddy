import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAILY_QUOTAS } from "../../src/quota/UserQuota";
import { google, supabase } from "./fakes";
import { advance, api, createRide, freezeTime, joinRide, newId, newUser, realTime, stub, type TestUser } from "./helpers";

const RIDE = "0192f3e8-0000-7000-8000-00000000abcd";
const SHA = "a".repeat(64);

async function md5Base64(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("MD5", bytes));
  return btoa(String.fromCharCode(...digest));
}

async function putSegment(user: TestUser, rideId: string, index: number, bytes: Uint8Array): Promise<void> {
  await env.RAW_BUCKET.put(`raw/${user.userId}/${rideId}/${String(index).padStart(4, "0")}.rbr`, bytes);
}

beforeEach(() => {
  freezeTime();
  supabase.reset();
  google.reset();
});
afterEach(() => realTime());

describe("POST /v1/rides/{rideId}/raw-segments", () => {
  it("returns a presigned PUT scoped to the caller's prefix with the headers the client must send", async () => {
    const user = await newUser();
    supabase.table("rides").push({ id: RIDE, user_id: user.userId });
    const res = await api("POST", `/v1/rides/${RIDE}/raw-segments`, {
      user,
      body: { segmentIndex: 3, sizeBytes: 1_048_576, sha256: SHA, formatVersion: "1.0", contentMd5: "1B2M2Y8AsgTpgAmY7PhCfg==" },
    });
    expect(res.status).toBe(200);
    expect(res.body.objectKey).toBe(`raw/${user.userId}/${RIDE}/0003.rbr`);
    expect(res.body.method).toBe("PUT");
    expect(res.body.headers).toEqual({ "content-type": "application/vnd.ridebuddy.rbr", "content-length": "1048576", "content-md5": "1B2M2Y8AsgTpgAmY7PhCfg==" });
    const url = new URL(res.body.uploadUrl);
    expect(url.host).toBe("testaccount.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/ride-buddy-raw/raw/${user.userId}/${RIDE}/0003.rbr`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-md5;content-type;host");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(Date.parse(res.body.expiresAt) - Date.now()).toBeGreaterThan(0);
  });

  it("rejects oversize segments with 413 and bad fields with 400", async () => {
    const user = await newUser();
    const base = { segmentIndex: 0, sizeBytes: 10, sha256: SHA, formatVersion: "1.0", contentMd5: "1B2M2Y8AsgTpgAmY7PhCfg==" };
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: { ...base, sizeBytes: 33_554_433 } })).status).toBe(413);
    const bad = await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: { ...base, segmentIndex: 1000, sha256: "xyz", formatVersion: "2.0", contentMd5: "nope" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields.sort()).toEqual(["contentMd5", "formatVersion", "segmentIndex", "sha256"]);
    expect((await api("POST", `/v1/rides/../../etc/raw-segments`, { user, body: base })).status).toBe(404);
    expect((await api("POST", `/v1/rides/not-a-uuid/raw-segments`, { user, body: base })).status).toBe(404);
  });
});

describe("raw upload guards (amendment A11)", () => {
  const body = (segmentIndex: number, sizeBytes: number) => ({ segmentIndex, sizeBytes, sha256: SHA, formatVersion: "1.0", contentMd5: "1B2M2Y8AsgTpgAmY7PhCfg==" });

  it("signs nothing for a ride the caller has not submitted (or that belongs to someone else)", async () => {
    const owner = await newUser();
    const other = await newUser();
    supabase.table("rides").push({ id: RIDE, user_id: owner.userId });
    const res = await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user: other, body: body(0, 10) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RIDE_NOT_SYNCED");
    const unknown = await api("POST", `/v1/rides/0192f3e8-0000-7000-8000-00000000ffff/raw-segments`, { user: owner, body: body(0, 10) });
    expect(unknown.status).toBe(409);
  });

  it("signs nothing without a current raw_upload consent (CONTRACTS §8/§10 rawUploadConsent)", async () => {
    const user = await newUser();
    supabase.table("rides").push({ id: RIDE, user_id: user.userId });
    supabase.eligibility.set(user.userId, { adultConfirmed: true, groupLocationSharingConsent: true, rawUploadConsent: false });
    const refused = await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: body(0, 10) });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "FORBIDDEN", details: { reason: "CONSENT_REQUIRED" } });
    expect(refused.body.uploadUrl).toBeUndefined();
    const rpc = supabase.requests.filter((r) => r.path === "/rest/v1/rpc/group_ride_eligibility");
    expect(rpc.at(-1)!.body).toEqual({ p_user_id: user.userId });

    supabase.eligibility.delete(user.userId);
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: body(0, 10) })).status).toBe(200);
  });

  it("caps the bytes one user can presign per UTC day; re-signing the same segment does not count twice", async () => {
    const user = await newUser();
    supabase.table("rides").push({ id: RIDE, user_id: user.userId });
    const max = 33_554_432;
    // 768 MiB / 32 MiB = 24 full-size segments per day.
    for (let i = 0; i < 24; i++) {
      expect((await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: body(i, max) })).status).toBe(200);
    }
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: body(0, max) })).status).toBe(200);
    const refused = await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: body(24, max) });
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({ code: "RATE_LIMITED", details: { limit: "rawBytesPerDay" } });
    const retryAfter = Number(refused.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    // A new UTC day starts a new budget.
    advance(retryAfter * 1000);
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments`, { user, body: body(24, max) })).status).toBe(200);
  });
});

describe("UserQuota object", () => {
  it("counts distinct raw objects and group rides per UTC day, and erase() forgets everything", async () => {
    const quota = env.USER_QUOTA.getByName(newId());
    const t = Date.UTC(2026, 9, 5, 12);
    for (let i = 0; i < DAILY_QUOTAS.rawObjectsPerDay; i++) {
      expect(await quota.consume({ kind: "raw_object", key: `k${i}`, bytes: 1, nowMs: t })).toEqual({ ok: true });
    }
    expect(await quota.consume({ kind: "raw_object", key: "k0", bytes: 1, nowMs: t })).toEqual({ ok: true });
    expect(await quota.consume({ kind: "raw_object", key: "new", bytes: 1, nowMs: t })).toMatchObject({ ok: false, limit: "rawObjectsPerDay", retryAfterS: 12 * 3600 });
    for (let i = 0; i < DAILY_QUOTAS.groupRidesPerDay; i++) {
      expect((await quota.consume({ kind: "group_ride", key: `r${i}`, nowMs: t })).ok).toBe(true);
    }
    expect(await quota.consume({ kind: "group_ride", key: "r-extra", nowMs: t })).toMatchObject({ ok: false, limit: "groupRidesPerDay" });
    expect((await quota.consume({ kind: "group_ride", key: "r-extra", nowMs: t + 12 * 3600_000 })).ok).toBe(true);
    await quota.erase();
    const rows = await runInDurableObject(quota, (_instance, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray());
    expect(rows).toEqual([]);
  });
});

describe("POST /v1/rides/{rideId}/raw-segments/complete", () => {
  it("verifies size and MD5 of every segment through the R2 binding, then upserts rows", async () => {
    const user = await newUser();
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([9, 9]);
    await putSegment(user, RIDE, 0, a);
    await putSegment(user, RIDE, 1, b);
    supabase.table("rides").push({ id: RIDE, user_id: user.userId });
    const body = {
      segments: [
        { segmentIndex: 0, sizeBytes: 4, sha256: SHA, contentMd5: await md5Base64(a) },
        { segmentIndex: 1, sizeBytes: 2, sha256: SHA.toUpperCase() },
      ],
    };
    const res = await api("POST", `/v1/rides/${RIDE}/raw-segments/complete`, { user, body });
    expect(res.status).toBe(200);
    expect(res.body.segments).toEqual([
      { segmentIndex: 0, objectKey: `raw/${user.userId}/${RIDE}/0000.rbr`, verified: true },
      { segmentIndex: 1, objectKey: `raw/${user.userId}/${RIDE}/0001.rbr`, verified: true },
    ]);
    const rows = supabase.table("ride_raw_segments");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ ride_id: RIDE, segment_index: 1, size_bytes: 2, sha256: SHA, format_version: "1.0" });
    // Idempotent.
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments/complete`, { user, body })).status).toBe(200);
    expect(supabase.table("ride_raw_segments")).toHaveLength(2);
  });

  it("lists missing, wrong-size and corrupted segments with 409 UPLOAD_INCOMPLETE", async () => {
    const user = await newUser();
    await putSegment(user, RIDE, 0, new Uint8Array([1, 2, 3]));
    await putSegment(user, RIDE, 1, new Uint8Array([1, 2, 3]));
    supabase.table("rides").push({ id: RIDE, user_id: user.userId });
    const res = await api("POST", `/v1/rides/${RIDE}/raw-segments/complete`, {
      user,
      body: {
        segments: [
          { segmentIndex: 0, sizeBytes: 4, sha256: SHA },
          { segmentIndex: 1, sizeBytes: 3, sha256: SHA, contentMd5: await md5Base64(new Uint8Array([7, 7, 7])) },
          { segmentIndex: 2, sizeBytes: 3, sha256: SHA },
        ],
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("UPLOAD_INCOMPLETE");
    expect(res.body.error.details.segments).toEqual([
      { segmentIndex: 0, problem: "SIZE_MISMATCH" },
      { segmentIndex: 1, problem: "MD5_MISMATCH" },
      { segmentIndex: 2, problem: "MISSING" },
    ]);
  });

  it("cannot see another user's objects, and needs the ride row (409 RIDE_NOT_SYNCED)", async () => {
    const owner = await newUser();
    const other = await newUser();
    await putSegment(owner, RIDE, 0, new Uint8Array([1]));
    const body = { segments: [{ segmentIndex: 0, sizeBytes: 1, sha256: SHA }] };
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments/complete`, { user: other, body })).body.error.code).toBe("UPLOAD_INCOMPLETE");
    const res = await api("POST", `/v1/rides/${RIDE}/raw-segments/complete`, { user: owner, body });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RIDE_NOT_SYNCED");
    expect((await api("POST", `/v1/rides/${RIDE}/raw-segments/complete`, { user: owner, body: { segments: [body.segments[0], body.segments[0]] } })).status).toBe(400);
  });
});

describe("GET and DELETE raw segments", () => {
  it("presigns a download for an existing segment only", async () => {
    const user = await newUser();
    await putSegment(user, RIDE, 5, new Uint8Array([1]));
    const res = await api("GET", `/v1/rides/${RIDE}/raw-segments/5`, { user });
    expect(res.status).toBe(200);
    const url = new URL(res.body.downloadUrl);
    expect(url.pathname).toBe(`/ride-buddy-raw/raw/${user.userId}/${RIDE}/0005.rbr`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect((await api("GET", `/v1/rides/${RIDE}/raw-segments/6`, { user })).status).toBe(404);
    expect((await api("GET", `/v1/rides/${RIDE}/raw-segments/5`, { user: await newUser() })).status).toBe(404);
    expect((await api("GET", `/v1/rides/${RIDE}/raw-segments/abc`, { user })).status).toBe(404);
  });

  it("deletes the ride's objects and rows", async () => {
    const user = await newUser();
    await putSegment(user, RIDE, 0, new Uint8Array([1]));
    await putSegment(user, RIDE, 1, new Uint8Array([1]));
    supabase.table("rides").push({ id: RIDE, user_id: user.userId });
    supabase.table("ride_raw_segments").push({ ride_id: RIDE, segment_index: 0 }, { ride_id: RIDE, segment_index: 1 });
    expect((await api("DELETE", `/v1/rides/${RIDE}/raw-segments`, { user })).status).toBe(204);
    expect((await env.RAW_BUCKET.list({ prefix: `raw/${user.userId}/` })).objects).toHaveLength(0);
    expect(supabase.table("ride_raw_segments")).toHaveLength(0);
  });
});

describe("DELETE /v1/me (DPDP erasure)", () => {
  it("requires X-Confirm-Delete with the caller's id", async () => {
    const user = await newUser();
    const res = await api("DELETE", "/v1/me", { user });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("CONFIRMATION_REQUIRED");
    expect((await api("DELETE", "/v1/me", { user, headers: { "X-Confirm-Delete": "someone-else" } })).status).toBe(400);
  });

  it("purges R2, erases the user from live group rides and deletes the auth user", async () => {
    const leader = await newUser("Leader");
    const user = await newUser("Erin");
    const ride = await createRide(leader);
    await joinRide(user, ride.inviteCode);
    for (let i = 0; i < 3; i++) await putSegment(user, RIDE, i, new Uint8Array([i]));
    const keep = await newUser();
    await putSegment(keep, RIDE, 0, new Uint8Array([1]));

    const res = await api("DELETE", "/v1/me", { user, headers: { "X-Confirm-Delete": user.userId } });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "deleted" });
    expect((await env.RAW_BUCKET.list({ prefix: `raw/${user.userId}/` })).objects).toHaveLength(0);
    expect((await env.RAW_BUCKET.list({ prefix: `raw/${keep.userId}/` })).objects).toHaveLength(1);
    expect(supabase.deletedUsers).toEqual([user.userId]);

    const state = await api("GET", `/v1/group-rides/${ride.id}`, { user: leader });
    expect(state.body.members.map((m: { userId: string }) => m.userId)).toEqual([leader.userId]);

    // The archive never writes the erased member back (their auth row is gone).
    await api("POST", `/v1/group-rides/${ride.id}/end`, { user: leader });
    const { runDurableObjectAlarm } = await import("cloudflare:test");
    await runDurableObjectAlarm(stub(ride.id));
    expect(supabase.table("group_ride_members").filter((m) => m.group_ride_id === ride.id).map((m) => m.user_id)).toEqual([leader.userId]);
    const archived = supabase.table("group_ride_events").filter((e) => e.group_ride_id === ride.id);
    expect(archived.length).toBeGreaterThan(0);
    expect(archived.some((e) => e.actor_user_id === user.userId || e.subject_user_id === user.userId)).toBe(false);
  });

  it("erases from many active rides across retries: 503 remaining, then 202 (progress is recorded)", async () => {
    const user = await newUser("Many");
    const joinedAt = new Date(Date.now()).toISOString();
    const rideIds = Array.from({ length: 50 }, (_, i) => `0192f3e9-0000-7000-8000-${String(i).padStart(12, "0")}`);
    for (const [i, id] of rideIds.entries()) {
      supabase.table("group_rides").push({ id, name: `r${i}`, status: "ACTIVE", created_by: user.userId, invite_code: "ABCDEF", created_at: joinedAt, ended_at: null });
      supabase.table("group_ride_members").push({ group_ride_id: id, user_id: user.userId, role: "LEADER", join_order: 1, joined_at: joinedAt, left_at: null });
    }
    // An ended ride needs no Durable Object call (its archive skips deleted accounts).
    const ended = "0192f3e9-0000-7000-8000-0000000000ff";
    supabase.table("group_rides").push({ id: ended, name: "old", status: "ENDED", created_by: user.userId, invite_code: "ABCDEG", created_at: joinedAt, ended_at: joinedAt });
    supabase.table("group_ride_members").push({ group_ride_id: ended, user_id: user.userId, role: "LEADER", join_order: 1, joined_at: joinedAt, left_at: null });

    const first = await api("DELETE", "/v1/me", { user, headers: { "X-Confirm-Delete": user.userId } });
    expect(first.status).toBe(503);
    expect(first.body.error.details).toEqual({ remaining: true });
    expect(supabase.deletedUsers).toEqual([]);
    const marked = supabase.table("group_ride_members").filter((m) => m.left_at !== null).map((m) => m.group_ride_id);
    expect(marked.length).toBeGreaterThan(30);
    expect(marked).not.toContain(ended);

    const second = await api("DELETE", "/v1/me", { user, headers: { "X-Confirm-Delete": user.userId } });
    expect(second.status).toBe(202);
    expect(supabase.deletedUsers).toEqual([user.userId]);
  });
});
