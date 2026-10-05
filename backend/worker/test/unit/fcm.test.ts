import { generateKeyPairSync } from "node:crypto";
import { decodeProtectedHeader, importSPKI, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import {
  FCM_SCOPE,
  FcmClient,
  buildGroupPushMessage,
  classifyError,
  parseRetryAfter,
  parseServiceAccount,
  type FcmMessage,
} from "../../src/push/fcm";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const PUBLIC_PEM = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
const ACCOUNT = { client_email: "push@proj.iam.gserviceaccount.com", private_key: PRIVATE_PEM };

const base = { token: "device-token", groupRideId: "g1", alertId: "a1", subjectUserId: "u1", title: "T", body: "B" };

interface Call {
  url: string;
  init: RequestInit;
}

function fakeGoogle(sendResponses: Array<() => Response>, tokenTtlS = 3600) {
  const calls: Call[] = [];
  let tokenCount = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url) === "https://oauth2.googleapis.com/token") {
      tokenCount++;
      return Response.json({ access_token: `access-${tokenCount}`, expires_in: tokenTtlS, token_type: "Bearer" });
    }
    const next = sendResponses.shift();
    return next ? next() : Response.json({ name: "projects/p/messages/1" });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, tokens: () => tokenCount };
}

describe("buildGroupPushMessage (amendment A2)", () => {
  it("collapses by alert kind, tags by alertId, sends string-only data with a seconds TTL", () => {
    const message = buildGroupPushMessage({ ...base, kind: "STOP_REQUEST" });
    expect(message).toEqual({
      token: "device-token",
      data: { type: "group_alert", groupRideId: "g1", alertId: "a1", kind: "STOP_REQUEST", subjectUserId: "u1" },
      notification: { title: "T", body: "B" },
      android: { priority: "high", ttl: "900s", collapse_key: "STOP_REQUEST", notification: { channel_id: "group_alerts", tag: "a1" } },
    });
    expect(Object.values(message.data).every((v) => typeof v === "string")).toBe(true);
  });

  it("never makes SOS collapsible and gives it a 1 h TTL on its own channel", () => {
    const message = buildGroupPushMessage({ ...base, kind: "SOS" });
    expect(message.android.collapse_key).toBeUndefined();
    expect(message.android.ttl).toBe("3600s");
    expect(message.android.notification.channel_id).toBe("sos_alerts");
  });

  it("uses 900 s for DRIFT and 3600 s for ride end", () => {
    expect(buildGroupPushMessage({ ...base, kind: "DRIFT" }).android.ttl).toBe("900s");
    expect(buildGroupPushMessage({ ...base, kind: "RIDE_ENDED" }).android.ttl).toBe("3600s");
  });
});

describe("FcmClient", () => {
  const message: FcmMessage = buildGroupPushMessage({ ...base, kind: "SOS" });

  it("exchanges an RS256 service-account assertion for an access token and sends", async () => {
    const google = fakeGoogle([]);
    let now = Date.UTC(2026, 9, 5);
    const client = new FcmClient({ projectId: "proj", serviceAccount: ACCOUNT, fetchImpl: google.fetchImpl, now: () => now });
    expect(await client.send(message)).toEqual({ status: "sent", messageId: "projects/p/messages/1" });

    const tokenCall = google.calls[0]!;
    const form = new URLSearchParams(String(tokenCall.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const assertion = form.get("assertion")!;
    expect(decodeProtectedHeader(assertion)).toEqual({ alg: "RS256", typ: "JWT" });
    const { payload } = await jwtVerify(assertion, await importSPKI(PUBLIC_PEM, "RS256"), {
      issuer: ACCOUNT.client_email,
      audience: "https://oauth2.googleapis.com/token",
      currentDate: new Date(now),
    });
    expect(payload.scope).toBe(FCM_SCOPE);
    expect(payload.exp! - payload.iat!).toBe(3600);

    const send = google.calls[1]!;
    expect(send.url).toBe("https://fcm.googleapis.com/v1/projects/proj/messages:send");
    expect((send.init.headers as Record<string, string>).authorization).toBe("Bearer access-1");
    expect(JSON.parse(String(send.init.body))).toEqual({ message });
    now += 1;
  });

  it("reuses the access token until 5 min before expiry", async () => {
    const google = fakeGoogle([]);
    let now = 0;
    const client = new FcmClient({ projectId: "proj", serviceAccount: ACCOUNT, fetchImpl: google.fetchImpl, now: () => now });
    await client.send(message);
    now = 3600_000 - 300_001;
    await client.send(message);
    expect(google.tokens()).toBe(1);
    now = 3600_000 - 300_000;
    await client.send(message);
    expect(google.tokens()).toBe(2);
  });

  it("shares one token request between concurrent sends", async () => {
    const google = fakeGoogle([]);
    const client = new FcmClient({ projectId: "proj", serviceAccount: ACCOUNT, fetchImpl: google.fetchImpl, now: () => 0 });
    await Promise.all([client.send(message), client.send(message), client.send(message)]);
    expect(google.tokens()).toBe(1);
  });

  it("refreshes the access token once on 401 and then succeeds", async () => {
    const google = fakeGoogle([() => new Response("{}", { status: 401 })]);
    const client = new FcmClient({ projectId: "proj", serviceAccount: ACCOUNT, fetchImpl: google.fetchImpl, now: () => 0 });
    expect((await client.send(message)).status).toBe("sent");
    expect(google.tokens()).toBe(2);
  });

  it("gives up after a second 401 (configuration problem)", async () => {
    const unauthorized = () => new Response("{}", { status: 401 });
    const google = fakeGoogle([unauthorized, unauthorized]);
    const client = new FcmClient({ projectId: "proj", serviceAccount: ACCOUNT, fetchImpl: google.fetchImpl, now: () => 0 });
    expect((await client.send(message)).status).toBe("failed");
  });

  it("retries on network errors", async () => {
    const client = new FcmClient({
      projectId: "proj",
      serviceAccount: ACCOUNT,
      now: () => 0,
      fetchImpl: (async (url: string) => {
        if (String(url).includes("oauth2")) return Response.json({ access_token: "x", expires_in: 3600 });
        throw new TypeError("connection reset");
      }) as unknown as typeof fetch,
    });
    expect(await client.send(message)).toMatchObject({ status: "retry", retryAfterMs: null });
  });
});

describe("classifyError (firebase-admin mapping)", () => {
  const fcmError = (status: number, body: object, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const detail = (errorCode: string) => ({ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode });

  it("drops the token on UNREGISTERED / 404 and on SENDER_ID_MISMATCH", async () => {
    expect((await classifyError(fcmError(404, { error: { status: "NOT_FOUND", details: [detail("UNREGISTERED")] } }), 0)).status).toBe("drop_token");
    expect((await classifyError(fcmError(403, { error: { status: "PERMISSION_DENIED", details: [detail("SENDER_ID_MISMATCH")] } }), 0)).status).toBe("drop_token");
  });

  it("drops the token only for a 400 that is about the token", async () => {
    const tokenProblem = { error: { status: "INVALID_ARGUMENT", message: "The registration token is not a valid FCM registration token", details: [detail("INVALID_ARGUMENT")] } };
    expect((await classifyError(fcmError(400, tokenProblem), 0)).status).toBe("drop_token");
    const otherProblem = { error: { status: "INVALID_ARGUMENT", message: "Invalid value at 'message.android.ttl'", details: [detail("INVALID_ARGUMENT")] } };
    expect((await classifyError(fcmError(400, otherProblem), 0)).status).toBe("failed");
  });

  it("retries 429 and 5xx, honouring Retry-After in seconds or as a date", async () => {
    expect(await classifyError(fcmError(429, { error: { status: "RESOURCE_EXHAUSTED", details: [detail("QUOTA_EXCEEDED")] } }, { "retry-after": "120" }), 0)).toEqual({
      status: "retry",
      retryAfterMs: 120_000,
      reason: "429 QUOTA_EXCEEDED",
    });
    expect((await classifyError(fcmError(503, { error: { status: "UNAVAILABLE" } }), 0)).status).toBe("retry");
    expect(parseRetryAfter("Mon, 05 Oct 2026 06:00:30 GMT", Date.UTC(2026, 9, 5, 6, 0, 0))).toBe(30_000);
    expect(parseRetryAfter("soon", 0)).toBeNull();
  });
});

describe("parseServiceAccount", () => {
  it("requires client_email and private_key", () => {
    expect(parseServiceAccount(JSON.stringify(ACCOUNT)).client_email).toBe(ACCOUNT.client_email);
    expect(() => parseServiceAccount("{}")).toThrow();
  });
});
