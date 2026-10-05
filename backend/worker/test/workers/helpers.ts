import { env, exports } from "cloudflare:workers";
import { SignJWT, importJWK, type JWK } from "jose";
import { clock } from "../../src/lib/clock";
import { uuidv7 } from "../../src/lib/uuid";
import { supabase } from "./fakes";

// ---- time ---------------------------------------------------------------------------------

let current = Date.now();

/** Freezes server time at (real now + 1 h) so auto-response timestamps never look newer. */
export function freezeTime(): number {
  current = Date.now() + 3600_000;
  clock.now = () => current;
  return current;
}

export function now(): number {
  return current;
}

export function advance(ms: number): number {
  current += ms;
  return current;
}

export function realTime(): void {
  clock.now = () => Date.now();
}

// ---- users and tokens ---------------------------------------------------------------------

export interface TestUser {
  userId: string;
  name: string;
  token: string;
  ip: string;
}

let privateKey: CryptoKey | null = null;
let userCounter = 0;

export async function signToken(claims: Record<string, unknown>, options: { expInS?: number; kid?: string } = {}): Promise<string> {
  const jwk = JSON.parse(env.TEST_JWT_PRIVATE_JWK) as JWK;
  privateKey ??= (await importJWK(jwk, "ES256")) as CryptoKey;
  const nowS = Math.floor(clock.now() / 1000);
  return new SignJWT({ role: "authenticated", ...claims })
    .setProtectedHeader({ alg: "ES256", kid: options.kid ?? jwk.kid! })
    .setIssuer(env.SUPABASE_JWT_ISSUER)
    .setAudience("authenticated")
    .setIssuedAt(nowS)
    .setExpirationTime(nowS + (options.expInS ?? 30 * 24 * 3600))
    .sign(privateKey);
}

/** A signed-in user. Like Supabase's signup trigger, this also creates their `profiles` row. */
export async function newUser(name = "Rider"): Promise<TestUser> {
  userCounter++;
  const userId = uuidv7(Date.now());
  supabase.table("profiles").push({ id: userId, display_name: name });
  const token = await signToken({ sub: userId, user_metadata: { full_name: name } });
  return { userId, name, token, ip: `10.0.${Math.floor(userCounter / 250)}.${userCounter % 250}` };
}

// ---- HTTP ---------------------------------------------------------------------------------

export const BASE = "https://api.test";

export async function api(
  method: string,
  path: string,
  options: { user?: TestUser; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const token = options.token ?? options.user?.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  headers["CF-Connecting-IP"] ??= options.user?.ip ?? "192.0.2.1";
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

export interface CreatedRide {
  id: string;
  inviteCode: string;
  leader: TestUser;
}

export async function createRide(leader: TestUser, body: Record<string, unknown> = { name: "Nandi Hills Sunday" }): Promise<CreatedRide> {
  const res = await api("POST", "/v1/group-rides", { user: leader, body });
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { id: res.body.groupRide.id, inviteCode: res.body.inviteCode, leader };
}

export async function joinRide(user: TestUser, inviteCode: string): Promise<void> {
  const res = await api("POST", "/v1/group-rides/join", { user, body: { inviteCode } });
  if (res.status !== 200) throw new Error(`join failed: ${res.status} ${JSON.stringify(res.body)}`);
}

export function stub(groupRideId: string) {
  return env.GROUP_RIDE.getByName(groupRideId);
}

// ---- WebSocket ----------------------------------------------------------------------------

type Frame = any;

export class TestSocket {
  readonly frames: Frame[] = [];
  private readonly consumed = new Set<number>();
  closeEvent: { code: number; reason: string } | null = null;
  private waiters: Array<() => void> = [];
  private cseq = 0;

  constructor(readonly ws: WebSocket, readonly user: TestUser) {
    ws.accept();
    ws.addEventListener("message", (event) => {
      const data = event.data as string;
      let frame: Frame = data;
      try {
        frame = JSON.parse(data);
      } catch {
        // literal "pong"
      }
      this.frames.push(frame);
      this.notify();
    });
    ws.addEventListener("close", (event) => {
      this.closeEvent = { code: event.code, reason: event.reason };
      this.notify();
    });
  }

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  nextCseq(): number {
    return ++this.cseq;
  }

  send(frame: object | string): void {
    this.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /**
   * Waits until the server has processed every frame this socket sent so far. Frames on one
   * socket are handled in order, and a frame of unknown type always gets an ack, without
   * using the control-frame rate limit or counting as malformed.
   */
  async barrier(): Promise<void> {
    const cseq = this.nextCseq();
    this.send({ type: "x_barrier", cseq });
    await this.waitFor((f) => f.type === "ack" && f.ackCseq === cseq);
  }

  /** Sends a control frame with the next cseq and waits for its ack. */
  async control(frame: Record<string, unknown>): Promise<Frame> {
    const cseq = this.nextCseq();
    this.send({ ...frame, cseq });
    return this.waitFor((f) => f.type === "ack" && f.ackCseq === cseq);
  }

  async hello(extra: Record<string, unknown> = {}): Promise<Frame> {
    const cseq = this.nextCseq();
    this.send({
      type: "hello",
      cseq,
      protocol: 1,
      installId: "0192f3e7-0000-4000-8000-000000000001",
      displayName: this.user.name,
      platform: "android",
      appVersion: "0.2.0",
      lastSseq: 0,
      pushToken: `push-${this.user.userId}`,
      tsMs: now(),
      ...extra,
    });
    return this.waitFor((f) => f.type === "welcome" && f.ackCseq === cseq);
  }

  pos(northM: number, extra: Record<string, unknown> = {}): void {
    const { lat, lon } = offset(northM);
    this.send({ type: "pos", tsMs: now(), lat, lon, hAccM: 5, speedMps: 15, courseRad: 0, moving: true, batteryPct: 80, ...extra });
  }

  /** Resolves with the first unconsumed frame matching `predicate`. */
  async waitFor(predicate: (frame: Frame) => boolean, timeoutMs = 3000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex((f, i) => !this.consumed.has(i) && typeof f === "object" && predicate(f));
      if (index >= 0) {
        this.consumed.add(index);
        return this.frames[index];
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timed out waiting for frame; got ${JSON.stringify(this.frames.slice(-8))} close=${JSON.stringify(this.closeEvent)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitEvent(kind: string, predicate: (event: Frame) => boolean = () => true, timeoutMs = 3000): Promise<Frame> {
    return this.waitFor((f) => f.type === "event" && f.event.kind === kind && predicate(f.event), timeoutMs);
  }

  async waitRaw(text: string, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.frames.includes(text)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${text}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closeEvent) {
      if (Date.now() > deadline) throw new Error(`socket not closed; frames ${JSON.stringify(this.frames.slice(-5))}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.closeEvent;
  }

  /** Waits until no new frame has arrived for `quietMs`. */
  async settle(quietMs = 50): Promise<void> {
    let count = -1;
    while (count !== this.frames.length) {
      count = this.frames.length;
      await new Promise((r) => setTimeout(r, quietMs));
    }
  }

  ofType(type: string): Frame[] {
    return this.frames.filter((f) => typeof f === "object" && f.type === type);
  }

  events(kind?: string): Frame[] {
    return this.ofType("event").filter((f) => kind === undefined || f.event.kind === kind);
  }

  close(): void {
    try {
      this.ws.close(1000, "bye");
    } catch {
      // already closed
    }
  }
}

export async function upgrade(
  groupRideId: string,
  user: TestUser | null,
  options: { protocol?: string | null; token?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { Upgrade: "websocket", ...(options.headers ?? {}) };
  if (options.protocol !== null) headers["Sec-WebSocket-Protocol"] = options.protocol ?? "ridebuddy.v1";
  const token = options.token ?? user?.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  headers["CF-Connecting-IP"] ??= user?.ip ?? "192.0.2.1";
  return exports.default.fetch(`${BASE}/v1/group-rides/${groupRideId}/ws`, { headers });
}

export async function connect(groupRideId: string, user: TestUser): Promise<TestSocket> {
  const response = await upgrade(groupRideId, user);
  if (response.status !== 101 || !response.webSocket) throw new Error(`upgrade failed: ${response.status} ${await response.text()}`);
  return new TestSocket(response.webSocket, user);
}

/** Connect + hello in one step. */
export async function join(groupRideId: string, user: TestUser, hello: Record<string, unknown> = {}): Promise<TestSocket> {
  const socket = await connect(groupRideId, user);
  await socket.hello(hello);
  return socket;
}

// ---- geometry -----------------------------------------------------------------------------

const BASE_LAT = 12.9716;
const BASE_LON = 77.5946;
const M_PER_DEG = 111_195.08;

export function offset(northM: number): { lat: number; lon: number } {
  return { lat: Number((BASE_LAT + northM / M_PER_DEG).toFixed(6)), lon: BASE_LON };
}

export function newId(): string {
  return uuidv7(Date.now());
}

/** Retries an assertion until it passes (for work the Durable Object finishes in waitUntil). */
export async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

/** A ride with a leader and `n` more members, all connected and past hello. */
export async function liveRide(names: string[]): Promise<{ ride: CreatedRide; users: TestUser[]; sockets: TestSocket[] }> {
  const users = await Promise.all(names.map((name) => newUser(name)));
  const ride = await createRide(users[0]!);
  for (const user of users.slice(1)) await joinRide(user, ride.inviteCode);
  const sockets: TestSocket[] = [];
  for (const user of users) sockets.push(await join(ride.id, user));
  for (const socket of sockets) await socket.settle(20);
  return { ride, users, sockets };
}

/** Waits until the ride's Durable Object has processed `count` more incoming messages. */
export async function processed(groupRideId: string, baseline: number, count: number, timeoutMs = 10_000): Promise<void> {
  await eventually(async () => {
    const metrics = await stub(groupRideId).getMetrics();
    if (metrics.messagesIn < baseline + count) throw new Error(`processed ${metrics.messagesIn - baseline}/${count}`);
  }, timeoutMs);
}
