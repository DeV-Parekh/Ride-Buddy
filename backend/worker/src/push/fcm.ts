/**
 * FCM HTTP v1 sender (CONTRACTS §7.5 "Push", amendment A2; research §1.7).
 *
 * OAuth: a service-account JWT (RS256, signed with WebCrypto through jose) is exchanged at
 * Google's token endpoint for an access token (RFC 7523 JWT bearer grant). The access token
 * is cached in memory until 5 min before expiry; it is never persisted.
 *
 * Error handling mirrors firebase-admin's mapping: UNREGISTERED / 404 / SENDER_ID_MISMATCH →
 * drop the token; 401 → refresh the access token once; 429 and 5xx → retry later, honouring
 * Retry-After.
 */
import { SignJWT, importPKCS8 } from "jose";

export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export function parseServiceAccount(json: string): ServiceAccount {
  const data = JSON.parse(json) as Partial<ServiceAccount>;
  if (typeof data.client_email !== "string" || typeof data.private_key !== "string") {
    throw new Error("FCM service account JSON needs client_email and private_key");
  }
  return { client_email: data.client_email, private_key: data.private_key, token_uri: data.token_uri };
}

/** An FCM v1 `message` object (subset we use). All `data` values must be strings. */
export interface FcmMessage {
  token: string;
  data: Record<string, string>;
  notification: { title: string; body: string };
  android: {
    priority: "high" | "normal";
    ttl: string;
    collapse_key?: string;
    notification: { channel_id: string; tag: string };
  };
}

export type FcmSendOutcome =
  | { status: "sent"; messageId: string | null }
  | { status: "drop_token"; reason: string }
  | { status: "retry"; retryAfterMs: number | null; reason: string }
  | { status: "failed"; reason: string };

export type GroupPushKind = "STOP_REQUEST" | "SOS" | "DRIFT" | "RIDE_ENDED";

export interface GroupPushInput {
  token: string;
  groupRideId: string;
  /** alertId, or a stable id for ride_ended. Used as the notification tag. */
  alertId: string;
  kind: GroupPushKind;
  subjectUserId: string;
  title: string;
  body: string;
}

/** TTL per CONTRACTS §7.5: 900 s for STOP_REQUEST/DRIFT, 3600 s for SOS and ride_ended. */
export function pushTtlS(kind: GroupPushKind): number {
  return kind === "STOP_REQUEST" || kind === "DRIFT" ? 900 : 3600;
}

/**
 * Builds a high-priority notification + data message. FCM keeps at most 4 collapse keys per
 * device, so the key is the alert kind (newest replaces older pending ones) and SOS is never
 * collapsible; `tag = alertId` makes later updates replace the same shade entry (A2).
 */
export function buildGroupPushMessage(input: GroupPushInput): FcmMessage {
  const message: FcmMessage = {
    token: input.token,
    data: {
      type: "group_alert",
      groupRideId: input.groupRideId,
      alertId: input.alertId,
      kind: input.kind,
      subjectUserId: input.subjectUserId,
    },
    notification: { title: input.title, body: input.body },
    android: {
      priority: "high",
      ttl: `${pushTtlS(input.kind)}s`,
      notification: { channel_id: input.kind === "SOS" ? "sos_alerts" : "group_alerts", tag: input.alertId },
    },
  };
  if (input.kind !== "SOS") message.android.collapse_key = input.kind;
  return message;
}

export interface FcmClientOptions {
  projectId: string;
  serviceAccount: ServiceAccount;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class FcmClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private signingKey: Promise<CryptoKey> | null = null;
  private accessToken: { value: string; refreshAtMs: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(private readonly options: FcmClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
  }

  async send(message: FcmMessage): Promise<FcmSendOutcome> {
    let token: string;
    try {
      token = await this.getAccessToken(false);
    } catch (error) {
      return { status: "retry", retryAfterMs: null, reason: `oauth: ${errorMessage(error)}` };
    }
    let outcome = await this.post(message, token);
    if (outcome.unauthorized) {
      try {
        token = await this.getAccessToken(true);
      } catch (error) {
        return { status: "retry", retryAfterMs: null, reason: `oauth: ${errorMessage(error)}` };
      }
      outcome = await this.post(message, token);
      if (outcome.unauthorized) return { status: "failed", reason: "FCM rejected a fresh access token" };
    }
    return outcome.result;
  }

  /** Returns a cached access token, or fetches a new one (concurrent callers share one fetch). */
  async getAccessToken(forceRefresh: boolean): Promise<string> {
    if (!forceRefresh && this.accessToken && this.now() < this.accessToken.refreshAtMs) return this.accessToken.value;
    if (forceRefresh) this.accessToken = null;
    this.pendingToken ??= this.fetchAccessToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async fetchAccessToken(): Promise<string> {
    const account = this.options.serviceAccount;
    this.signingKey ??= importPKCS8(account.private_key, "RS256");
    const nowS = Math.floor(this.now() / 1000);
    const tokenUrl = account.token_uri ?? GOOGLE_TOKEN_URL;
    const assertion = await new SignJWT({ scope: FCM_SCOPE })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(account.client_email)
      .setAudience(tokenUrl)
      .setIssuedAt(nowS)
      .setExpirationTime(nowS + 3600)
      .sign(await this.signingKey);
    const response = await this.fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`token endpoint responded ${response.status}`);
    const data = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof data.access_token !== "string") throw new Error("token endpoint returned no access_token");
    const expiresInS = typeof data.expires_in === "number" ? data.expires_in : 3600;
    this.accessToken = { value: data.access_token, refreshAtMs: this.now() + expiresInS * 1000 - TOKEN_REFRESH_MARGIN_MS };
    return data.access_token;
  }

  private async post(message: FcmMessage, accessToken: string): Promise<{ unauthorized: boolean; result: FcmSendOutcome }> {
    let response: Response;
    try {
      response = await this.fetchImpl(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.options.projectId)}/messages:send`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ message }),
          signal: AbortSignal.timeout(8000),
        },
      );
    } catch (error) {
      return { unauthorized: false, result: { status: "retry", retryAfterMs: null, reason: `network: ${errorMessage(error)}` } };
    }
    if (response.ok) {
      const data = (await response.json().catch(() => ({}))) as { name?: unknown };
      return { unauthorized: false, result: { status: "sent", messageId: typeof data.name === "string" ? data.name : null } };
    }
    if (response.status === 401) {
      await response.body?.cancel();
      return { unauthorized: true, result: { status: "failed", reason: "401" } };
    }
    return { unauthorized: false, result: await classifyError(response, this.now()) };
  }
}

interface FcmErrorBody {
  error?: {
    status?: string;
    message?: string;
    details?: Array<{ "@type"?: string; errorCode?: string; fieldViolations?: Array<{ field?: string }> }>;
  };
}

/** Maps an FCM v1 error response to an outcome (firebase-admin messaging-errors-internal). */
export async function classifyError(response: Response, nowMs: number): Promise<FcmSendOutcome> {
  const body = (await response.json().catch(() => ({}))) as FcmErrorBody;
  const details = body.error?.details ?? [];
  const fcmCode = details.find((d) => d.errorCode)?.errorCode ?? body.error?.status ?? "";
  const message = body.error?.message ?? "";
  const reason = `${response.status} ${fcmCode}`.trim();

  if (response.status === 404 || fcmCode === "UNREGISTERED" || fcmCode === "SENDER_ID_MISMATCH") {
    return { status: "drop_token", reason };
  }
  if (response.status === 400) {
    // We build every other field ourselves (and test it), so a 400 that names the token
    // means the token is malformed; any other 400 is our bug and is not retried.
    const tokenField = details.some((d) => d.fieldViolations?.some((v) => v.field === "message.token"));
    if (tokenField || /registration token/i.test(message)) return { status: "drop_token", reason };
    return { status: "failed", reason: `${reason}: ${message.slice(0, 120)}` };
  }
  if (response.status === 429 || response.status >= 500) {
    return { status: "retry", retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), nowMs), reason };
  }
  return { status: "failed", reason };
}

/** Retry-After as delta-seconds or an HTTP date (RFC 9110 §10.2.3), in ms from now. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
