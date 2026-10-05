/**
 * GroupRide Durable Object: one instance per live group ride (CONTRACTS §7, research §1.4).
 *
 * Design rules that keep it inside the free tier and correct across hibernation:
 * - Hibernatable WebSockets only; no setTimeout/setInterval anywhere (a pending timer makes
 *   the object non-hibernatable and billed by wall clock).
 * - Time-based work ("tick") piggybacks on incoming frames at most once per second, with a
 *   10 s alarm as the backstop while anyone is connected. When nobody is connected the alarm
 *   is set to the next real deadline only.
 * - `setAlarm` costs a row write, so the scheduled time is cached and only moved earlier.
 * - Every durable change is written with its event inside one transaction and broadcast
 *   only afterwards, so a client never sees an sseq that could be lost.
 * - All in-memory state is a cache: it is rebuilt from SQLite plus socket attachments after
 *   every wake-up.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { clock } from "../lib/clock";
import { rpcError, rpcOk, type ErrorCode, type RpcFailure, type RpcResult } from "../lib/errors";
import { log } from "../lib/log";
import { cleanText, exceedsUtf8Bytes, utf8Length } from "../lib/text";
import { isUuid, uuidv7 } from "../lib/uuid";
import { FcmClient, buildGroupPushMessage, parseServiceAccount, pushTtlS, type GroupPushKind } from "../push/fcm";
import { SupabaseClient } from "../supabase/rest";
import { archiveRide } from "./archive";
import { BacklogThrottle, buildBacklogFrames } from "./backlog";
import {
  newConnection,
  nextAbusePenalty,
  recordFrameForAbuse,
  recordMalformed,
  toAttachment,
  type Attachment,
  type Connection,
} from "./connection";
import { DriftDetector, type DriftTransition } from "./drift";
import { DEFAULT_CONFIG, LIMITS, SUBPROTOCOL, TIMING } from "./limits";
import { driftText, rideEndedText, sosText, stopRequestText } from "./notifications";
import { classifyPresence, lastHeardMs } from "./presence";
import {
  ackFrame,
  decodeClientFrame,
  errorFrame,
  eventFrame,
  positionsFrame,
  fitWelcome,
  type ClientMessage,
  type MessageOf,
  type PositionItem,
} from "./protocol";
import { MAX_PUSH_ATTEMPTS, PushQueue, pushDeadlineMs, retryDelayMs, type PushJob } from "./pushQueue";
import { RideStore, type AlertRecord, type MemberRecord, type RegroupRecord, type RideRecord } from "./store";
import type {
  Alert,
  ClearReason,
  EndReason,
  GroupRideView,
  LivePosition,
  MemberState,
  PresenceStatus,
  RideEvent,
  Role,
  StoredEvent,
} from "./types";
import { ERASED_DISPLAY_NAME, redactErasedAlert, redactErasedUser, scrubIds } from "./redact";
import { groupRideView, publicAlert, wirePosition } from "./views";

type AckOutcome = { ok: true; duplicate?: boolean } | { ok: false; error: { code: string; message: string } };

const OK: AckOutcome = { ok: true };
const DUPLICATE: AckOutcome = { ok: true, duplicate: true };

function fail(code: string, message: string): AckOutcome {
  return { ok: false, error: { code, message } };
}

/** Member record plus volatile per-member state. */
interface Member {
  record: MemberRecord;
  /** Has a socket that completed `hello` and has not been declared offline. */
  online: boolean;
  distanceToGroupM: number | null;
  posChangedSinceSnapshot: boolean;
  lastSnapshotMs: number;
}

export interface MemberSummary {
  userId: string;
  displayName: string;
  role: Role;
  joinOrder: number;
  status: PresenceStatus;
  joinedAt: string;
}

export interface MembershipChange {
  userId: string;
  role: Role;
  leftAtMs: number | null;
}

/** Counters for the free-tier budget (research §5 "budget meter"). */
export interface GroupRideMetrics {
  messagesIn: number;
  alarms: number;
  setAlarmCalls: number;
  rowsWritten: number;
  ticks: number;
  flushes: number;
  latestSseq: number;
}

const RECENT_SIGNAL_IDS = 500;

export class GroupRide extends DurableObject<Env> {
  private readonly store: RideStore;
  private loading: Promise<void> | null = null;
  private loaded = false;

  private ride: RideRecord | null = null;
  private readonly members = new Map<string, Member>();
  private readonly activeAlerts = new Map<string, AlertRecord>();
  private readonly regroups = new Map<string, RegroupRecord>();
  private latestSseq = 0;
  private oldestSseq: number | null = null;
  private readonly recentSignalIds = new Set<string>();

  private readonly connections = new WeakMap<WebSocket, Connection>();
  private drift = new DriftDetector();
  private readonly pushQueue = new PushQueue();
  private pushRunning = false;
  private fcm: FcmClient | null | undefined = undefined;

  private readonly dirtyPositions = new Set<string>();
  private readonly backlogThrottle = new BacklogThrottle(LIMITS.backlogCooldownMs, LIMITS.backlogRowsPerWindow, LIMITS.backlogWindowMs);
  private lastTickMs = 0;
  private lastFlushMs = 0;
  /** Cached alarm time; `undefined` until read from storage after a wake-up. */
  private nextAlarmMs: number | null | undefined = undefined;

  private readonly metrics: Omit<GroupRideMetrics, "rowsWritten" | "latestSseq"> = {
    messagesIn: 0,
    alarms: 0,
    setAlarmCalls: 0,
    ticks: 0,
    flushes: 0,
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new RideStore(ctx.storage);
    // Answered by the runtime without waking the object (CONTRACTS §7.1).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ===== RPC used by the stateless Worker (CONTRACTS §8) ===================================

  async init(input: {
    groupRideId: string;
    name: string;
    leaderUserId: string;
    leaderDisplayName: string | null;
    driftThresholdM: number;
  }): Promise<RpcResult<{ groupRide: GroupRideView }>> {
    return this.guarded(() => this.initNow(input));
  }

  private async initNow(input: {
    groupRideId: string;
    name: string;
    leaderUserId: string;
    leaderDisplayName: string | null;
    driftThresholdM: number;
  }): Promise<RpcResult<{ groupRide: GroupRideView }>> {
    await this.load();
    const now = clock.now();
    if (this.ride) {
      if (this.ride.id === input.groupRideId && this.ride.createdBy === input.leaderUserId) {
        return rpcOk({ groupRide: groupRideView(this.ride) });
      }
      return rpcError("CONFLICT", "group ride already initialised");
    }
    const ride: RideRecord = {
      id: input.groupRideId,
      name: cleanText(input.name, 60),
      status: "ACTIVE",
      leaderUserId: input.leaderUserId,
      createdBy: input.leaderUserId,
      config: { ...DEFAULT_CONFIG, driftThresholdM: input.driftThresholdM },
      createdAtMs: now,
      firstConnectAtMs: null,
      allDisconnectedAtMs: now,
      endedAtMs: null,
      endReason: null,
      endedBy: null,
      archivedAtMs: null,
      archiveAttempts: 0,
      nextArchiveAtMs: null,
    };
    const leader = this.newMemberRecord(input.leaderUserId, input.leaderDisplayName, "LEADER", 1, now);
    this.ride = ride;
    this.members.set(leader.userId, this.wrapMember(leader, now));
    this.commit(() => {
      this.store.saveRide(ride);
      this.store.saveMember(leader);
      return [this.appendEvent(now, joinedEvent(leader))];
    });
    await this.scheduleAlarm(now);
    return rpcOk({ groupRide: groupRideView(ride) });
  }

  async addMember(input: { userId: string; displayName: string | null }): Promise<
    RpcResult<{ groupRide: GroupRideView; role: Role; joinOrder: number; joinedAtMs: number }>
  > {
    return this.guarded(() => this.addMemberNow(input));
  }

  private async addMemberNow(input: { userId: string; displayName: string | null }): Promise<
    RpcResult<{ groupRide: GroupRideView; role: Role; joinOrder: number; joinedAtMs: number }>
  > {
    // Join events are broadcast so riders already on the socket see newcomers at once.
    await this.load();
    const now = clock.now();
    const ride = this.ride;
    if (!ride) return rpcError("NOT_FOUND", "group ride not found");
    if (ride.status === "ENDED") return rpcError("RIDE_ENDED", "group ride has ended");
    const existing = this.members.get(input.userId);
    const result = (m: MemberRecord) =>
      rpcOk({ groupRide: groupRideView(ride), role: m.role, joinOrder: m.joinOrder, joinedAtMs: m.joinedAtMs });

    if (existing) {
      const record = existing.record;
      if (record.removed || record.erased) return rpcError("FORBIDDEN", "you were removed from this group ride");
      if (record.leftAtMs === null) return result(record);
      if (this.activeMemberCount() >= LIMITS.maxActiveMembers) return rpcError("GROUP_FULL", "group ride is full");
      record.leftAtMs = null;
      // A leader who left with nobody to hand over to is still the ride's leader.
      record.role = ride.leaderUserId === record.userId ? "LEADER" : "MEMBER";
      record.offlineSinceMs = null;
      record.offlineAlertId = null;
      if (input.displayName) record.displayName = cleanText(input.displayName, 40) || record.displayName;
      this.broadcast(
        this.commit(() => {
          this.store.saveMember(record);
          return [this.appendEvent(now, joinedEvent(record))];
        }),
      );
      this.ensureActiveLeader(now, existing);
      return result(record);
    }
    if (this.activeMemberCount() >= LIMITS.maxActiveMembers || this.members.size >= LIMITS.maxMemberRows) {
      return rpcError("GROUP_FULL", "group ride is full");
    }
    const joinOrder = Math.max(0, ...[...this.members.values()].map((m) => m.record.joinOrder)) + 1;
    const record = this.newMemberRecord(input.userId, input.displayName, "MEMBER", joinOrder, now);
    const member = this.wrapMember(record, now);
    this.members.set(record.userId, member);
    this.broadcast(
      this.commit(() => {
        this.store.saveMember(record);
        return [this.appendEvent(now, joinedEvent(record))];
      }),
    );
    this.ensureActiveLeader(now, member);
    return result(record);
  }

  /**
   * Discards a ride whose creation failed half-way (Supabase rows could not be written):
   * only the creator may do it, and only before anyone else joined or connected.
   */
  async discard(userId: string): Promise<RpcResult<{ discarded: boolean }>> {
    return this.guarded(() => this.discardNow(userId));
  }

  private async discardNow(userId: string): Promise<RpcResult<{ discarded: boolean }>> {
    await this.load();
    const ride = this.ride;
    if (!ride || ride.createdBy !== userId || ride.firstConnectAtMs !== null || this.members.size > 1) {
      return rpcOk({ discarded: false });
    }
    await this.store.deleteAll();
    this.resetMemory();
    return rpcOk({ discarded: true });
  }

  /** Invariant: an active ride with active members always has an active leader. */
  private ensureActiveLeader(now: number, candidate: Member): void {
    const ride = this.ride!;
    const leader = this.members.get(ride.leaderUserId);
    if (leader && leader.record.leftAtMs === null) return;
    const updates: Array<[Member, Role]> = [[candidate, "LEADER"]];
    if (leader && leader !== candidate && leader.record.role === "LEADER") updates.push([leader, "MEMBER"]);
    this.applyRoles(now, updates, candidate.record.userId);
  }

  /** Ride state for GET /v1/group-rides/{id}. Current and former members may read it. */
  async getSnapshot(userId: string): Promise<RpcResult<{ groupRide: GroupRideView; members: MemberSummary[] }>> {
    return this.guarded(() => this.getSnapshotNow(userId));
  }

  private async getSnapshotNow(userId: string): Promise<RpcResult<{ groupRide: GroupRideView; members: MemberSummary[] }>> {
    await this.load();
    if (!this.ride) return rpcError("NOT_FOUND", "group ride not found");
    const caller = this.members.get(userId);
    if (!caller || caller.record.removed || caller.record.erased) return rpcError("NOT_A_MEMBER", "not a member of this group ride");
    const now = clock.now();
    const members = this.sortedMembers()
      .filter((m) => !m.record.erased)
      .map((m) => ({
        userId: m.record.userId,
        displayName: m.record.displayName,
        role: m.record.role,
        joinOrder: m.record.joinOrder,
        status: this.presenceOf(m, now),
        joinedAt: new Date(m.record.joinedAtMs).toISOString(),
      }));
    return rpcOk({ groupRide: groupRideView(this.ride), members });
  }

  async updateRide(
    userId: string,
    patch: { name?: string; driftThresholdM?: number; offlineAlertAfterS?: number },
  ): Promise<RpcResult<{ groupRide: GroupRideView }>> {
    return this.guarded(() => this.updateRideNow(userId, patch));
  }

  private async updateRideNow(
    userId: string,
    patch: { name?: string; driftThresholdM?: number; offlineAlertAfterS?: number },
  ): Promise<RpcResult<{ groupRide: GroupRideView }>> {
    await this.load();
    const check = this.checkLeader(userId);
    if (check) return check;
    const ride = this.ride!;
    if (ride.status === "ENDED") return rpcError("RIDE_ENDED", "group ride has ended");
    const now = clock.now();
    this.applyConfigChange(now, patch);
    return rpcOk({ groupRide: groupRideView(ride) });
  }

  async setRole(callerId: string, targetId: string, role: Role): Promise<RpcResult<{ userId: string; role: Role; changes: MembershipChange[] }>> {
    return this.guarded(() => this.setRoleNow(callerId, targetId, role));
  }

  private async setRoleNow(callerId: string, targetId: string, role: Role): Promise<RpcResult<{ userId: string; role: Role; changes: MembershipChange[] }>> {
    await this.load();
    const check = this.checkLeader(callerId);
    if (check) return check;
    const ride = this.ride!;
    if (ride.status === "ENDED") return rpcError("RIDE_ENDED", "group ride has ended");
    const target = this.members.get(targetId);
    if (!target || target.record.leftAtMs !== null) return rpcError("NOT_FOUND", "member not found");
    const now = clock.now();
    if (targetId === callerId) {
      if (role === "LEADER") return rpcOk({ userId: targetId, role, changes: [] });
      return rpcError("CONFLICT", "transfer leadership to another member first");
    }
    if (target.record.role === role) return rpcOk({ userId: targetId, role, changes: [] });
    const updates: Array<[Member, Role]> = [[target, role]];
    if (role === "LEADER") updates.push([this.members.get(callerId)!, "MEMBER"]);
    this.applyRoles(now, updates, role === "LEADER" ? targetId : null);
    return rpcOk({ userId: targetId, role, changes: updates.map(([m, r]) => ({ userId: m.record.userId, role: r, leftAtMs: null })) });
  }

  /** The leader removes a member, or a member removes themself (= leave). */
  async removeMember(callerId: string, targetId: string): Promise<RpcResult<{ changes: MembershipChange[] }>> {
    return this.guarded(() => this.removeMemberNow(callerId, targetId));
  }

  private async removeMemberNow(callerId: string, targetId: string): Promise<RpcResult<{ changes: MembershipChange[] }>> {
    await this.load();
    if (!this.ride) return rpcError("NOT_FOUND", "group ride not found");
    const caller = this.members.get(callerId);
    if (!caller || caller.record.leftAtMs !== null) return rpcError("NOT_A_MEMBER", "not a member of this group ride");
    if (this.ride.status === "ENDED") return rpcError("RIDE_ENDED", "group ride has ended");
    if (callerId !== targetId && this.ride.leaderUserId !== callerId) return rpcError("NOT_LEADER", "only the leader can remove members");
    const target = this.members.get(targetId);
    if (!target || target.record.leftAtMs !== null) return rpcError("NOT_FOUND", "member not found");
    const now = clock.now();
    const changes = this.memberLeaves(now, target, callerId === targetId ? "LEFT" : "REMOVED");
    await this.scheduleAlarm(now);
    return rpcOk({ changes });
  }

  async endRide(userId: string): Promise<RpcResult<{ groupRide: GroupRideView }>> {
    return this.guarded(() => this.endRideRpc(userId));
  }

  private async endRideRpc(userId: string): Promise<RpcResult<{ groupRide: GroupRideView }>> {
    await this.load();
    const check = this.checkLeader(userId);
    if (check) return check;
    const now = clock.now();
    if (this.ride!.status === "ACTIVE") this.endRideNow(now, "LEADER", userId);
    await this.scheduleAlarm(now);
    return rpcOk({ groupRide: groupRideView(this.ride!) });
  }

  /**
   * DPDP erasure (DELETE /v1/me): the member leaves, their personal fields are scrubbed, and
   * the retained event log, alerts and regroup points are redacted in place (redact.ts), so
   * `welcome`, `resync` and `backlog` never replay the rider's name or positions.
   */
  async eraseUser(userId: string): Promise<RpcResult<{ erased: boolean }>> {
    return this.guarded(() => this.eraseUserNow(userId));
  }

  private async eraseUserNow(userId: string): Promise<RpcResult<{ erased: boolean }>> {
    await this.load();
    const member = this.members.get(userId);
    if (!this.ride || !member) return rpcOk({ erased: false });
    const now = clock.now();
    if (member.record.leftAtMs === null && this.ride.status === "ACTIVE") this.memberLeaves(now, member, "LEFT");
    for (const alert of [...this.activeAlerts.values()]) {
      if (alert.subjectUserId === userId) this.clearAlert(now, alert, null, "CANCELLED", { keepPendingPushes: false });
    }
    const record = member.record;
    Object.assign(record, {
      erased: true,
      displayName: ERASED_DISPLAY_NAME,
      pushToken: null,
      installId: null,
      platform: null,
      appVersion: null,
      lastPos: null,
      styleCard: null,
      raiseLog: undefined,
    });
    this.store.transaction(() => {
      this.store.saveMember(record);
      this.redactStoredHistory(userId);
    });
    // Alerts and regroup points held in memory may mention the rider (acks, setBy): reload.
    this.activeAlerts.clear();
    for (const alert of this.store.loadActiveAlerts()) this.activeAlerts.set(alert.alertId, alert);
    this.regroups.clear();
    for (const regroup of this.store.loadActiveRegroups()) this.regroups.set(regroup.regroupId, regroup);
    this.pushQueue.dropUser(userId);
    this.dirtyPositions.delete(userId);
    await this.scheduleAlarm(now);
    return rpcOk({ erased: true });
  }

  /** Rewrites every retained event, alert and regroup point that mentions an erased rider. */
  private redactStoredHistory(userId: string): void {
    for (const stored of this.store.eventsMentioning(userId)) {
      this.store.replaceEvent({ ...stored, event: redactErasedUser(stored.event, userId) });
    }
    const erased = new Set([userId]);
    for (const alert of this.store.alertsMentioning(userId)) {
      const pending = { pending: alert.push.pending.filter((u) => u !== userId) };
      const aboutUser = alert.subjectUserId === userId || alert.raisedBy === userId;
      this.store.saveAlert(aboutUser ? redactErasedAlert({ ...alert, push: pending }, userId) : scrubIds({ ...alert, push: pending }, erased));
    }
    for (const regroup of this.store.regroupsMentioning(userId)) this.store.saveRegroup(scrubIds(regroup, erased));
  }

  async getMetrics(): Promise<GroupRideMetrics> {
    await this.load();
    return { ...this.metrics, rowsWritten: this.store.rowsWritten, latestSseq: this.latestSseq };
  }

  // ===== WebSocket lifecycle ===============================================================

  override async fetch(request: Request): Promise<Response> {
    await this.load();
    const upgrade = request.headers.get("Upgrade");
    const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((p) => p.trim());
    if (upgrade?.toLowerCase() !== "websocket" || !protocols.includes(SUBPROTOCOL)) {
      return httpError(426, "UPGRADE_REQUIRED", `WebSocket upgrade with subprotocol ${SUBPROTOCOL} required`);
    }
    const userId = request.headers.get("X-RB-User-Id") ?? "";
    if (!isUuid(userId)) return httpError(401, "UNAUTHENTICATED", "missing authenticated user");
    const ride = this.ride;
    if (!ride) return httpError(404, "NOT_FOUND", "group ride not found");
    if (ride.status === "ENDED") return httpError(410, "RIDE_ENDED", "group ride has ended");
    const member = this.members.get(userId);
    if (!member || member.record.leftAtMs !== null) return httpError(403, "NOT_A_MEMBER", "not a member of this group ride");

    const now = clock.now();
    const penaltyUntilMs = member.record.penaltyUntilMs ?? null;
    if (penaltyUntilMs !== null && penaltyUntilMs > now) {
      // A client closed with 4029 that reconnects at once costs one request per attempt
      // instead of hundreds of billed frames (amendment A10).
      const retryAfterS = String(Math.ceil((penaltyUntilMs - now) / 1000));
      return httpError(429, "RATE_LIMITED", "too many frames; reconnect later", { "Retry-After": retryAfterS });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [userId]);
    const conn = newConnection({ u: userId, c: now, f: now, h: false, p: null }, now);
    this.connections.set(server, conn);
    this.writeAttachment(server, conn, now);

    // One live connection per (ride, user): the newest wins (CONTRACTS §7.1).
    for (const older of this.ctx.getWebSockets(userId)) {
      if (older !== server) this.closeSocket(older, 4010, "REPLACED", "replaced by a newer connection");
    }
    await this.scheduleAlarm(now);
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": SUBPROTOCOL } });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.load();
    this.metrics.messagesIn++;
    const now = clock.now();
    const conn = this.connectionOf(ws, now);
    if (conn.closing) return;
    const ride = this.ride;
    if (!ride || ride.status === "ENDED") {
      this.closeSocket(ws, 4011, "RIDE_ENDED", "group ride has ended");
      return;
    }
    if (recordFrameForAbuse(conn, now)) {
      this.penalise(conn.userId, now);
      this.closeSocket(ws, 4029, "RATE_LIMITED", "too many frames");
      return;
    }
    conn.lastFrameMs = now;
    conn.attachmentDirty = true;

    try {
      if (typeof message !== "string") {
        this.malformed(ws, conn, now, null, "binary frames are not supported");
      } else if (exceedsUtf8Bytes(message, LIMITS.maxClientFrameBytes)) {
        this.malformed(ws, conn, now, null, "frame exceeds 8 KiB");
      } else {
        this.handleFrame(ws, conn, now, message);
      }
      if (now - this.lastTickMs >= TIMING.tickMinIntervalMs) this.tick(now);
      this.maybeWriteAttachment(ws, conn, now);
    } catch (error) {
      // Never let one bad frame take the object down. Storage rolled back, so the in-memory
      // cache is dropped and rebuilt from SQLite on the next event; the client may retry.
      log.error("group_ride.frame_failed", error, { groupRideId: ride.id });
      this.invalidate();
      safeSend(ws, errorFrame("INTERNAL", "internal error", false));
    }
  }

  /** Records an abuse penalty on the member (it survives reconnects and evictions). */
  private penalise(userId: string, now: number): void {
    const record = this.members.get(userId)?.record;
    if (!record) return;
    const penalty = nextAbusePenalty(record.penaltyLevel ?? 0, record.lastPenaltyMs ?? null, now);
    Object.assign(record, { penaltyLevel: penalty.level, penaltyUntilMs: penalty.untilMs, lastPenaltyMs: now });
    this.store.saveMember(record);
    log.warn("group_ride.abuse_penalty", { groupRideId: this.ride?.id, level: penalty.level, untilMs: penalty.untilMs });
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.guarded(() => this.socketGone(ws));
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.guarded(() => this.socketGone(ws));
  }

  /** Runs a handler; on failure the cache is dropped so the next event reloads from storage. */
  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      log.error("group_ride.handler_failed", error, { groupRideId: this.ride?.id });
      this.invalidate();
      throw error;
    }
  }

  /**
   * Forgets every cached record (storage is the source of truth). Live socket state survives:
   * connections are rebuilt from attachments by the next load.
   */
  private invalidate(): void {
    this.resetMemory();
    this.recentSignalIds.clear();
    this.dirtyPositions.clear();
    this.drift = new DriftDetector();
    this.nextAlarmMs = undefined;
    this.loaded = false;
  }

  override async alarm(): Promise<void> {
    this.metrics.alarms++;
    try {
      await this.load();
      // The running alarm is consumed. Cleared after load(), which reads getAlarm(): whether
      // that still reports the running alarm is a runtime detail we do not depend on.
      this.nextAlarmMs = null;
      if (!this.ride) return;
      const now = clock.now();
      if (this.ride.status === "ACTIVE") this.tick(now);
      else await this.maintainEndedRide(now);
    } catch (error) {
      // Alarms retry only 6 times; we always reschedule ourselves instead (research P4).
      log.error("group_ride.alarm_failed", error, { groupRideId: this.ride?.id });
      this.invalidate();
      await this.load().catch(() => undefined);
      this.nextAlarmMs = null;
    } finally {
      if (this.ride) await this.scheduleAlarm(clock.now()).catch((error) => log.error("group_ride.set_alarm_failed", error));
    }
  }

  // ===== Frame handling ====================================================================

  private handleFrame(ws: WebSocket, conn: Connection, now: number, raw: string): void {
    const decoded = decodeClientFrame(raw);
    switch (decoded.kind) {
      case "unsupported_protocol":
        this.closeSocket(ws, 4009, "UNSUPPORTED_PROTOCOL", "protocol version 1 required");
        return;
      case "unknown_type":
        safeSend(ws, errorFrame("UNKNOWN_TYPE", `unknown message type ${decoded.type}`, false));
        if (decoded.cseq !== null) safeSend(ws, ackFrame(decoded.cseq, fail("UNKNOWN_TYPE", "unknown message type")));
        return;
      case "malformed":
        this.malformed(ws, conn, now, decoded.cseq, decoded.message);
        return;
      case "ok":
        break;
    }
    const message = decoded.message;
    if (!conn.helloDone && message.type !== "hello") {
      this.malformed(ws, conn, now, "cseq" in message ? message.cseq : null, "hello must be the first frame");
      return;
    }
    if (message.type === "pos") {
      this.onPosition(ws, conn, now, message);
      return;
    }
    if (!conn.controlBucket.tryTake(now)) {
      safeSend(ws, ackFrame(message.cseq, fail("RATE_LIMITED", "too many control frames")));
      return;
    }
    if (message.type === "hello") {
      this.onHello(ws, conn, now, message);
      return;
    }
    const outcome = this.handleControl(now, conn, message);
    safeSend(ws, ackFrame(message.cseq, outcome));
    if (!outcome.ok) {
      if (outcome.error.code === "NOT_A_MEMBER") this.closeSocket(ws, 4003, "NOT_A_MEMBER", null);
      return;
    }
    // Actions that close sockets run after the ack, so the sender still receives it.
    const member = this.members.get(conn.userId);
    if (message.type === "resync") this.requestBacklog(ws, conn.userId, message.lastSseq, now);
    else if (message.type === "leave" && member) this.memberLeaves(now, member, "LEFT");
    else if (message.type === "end_ride") this.endRideNow(now, "LEADER", conn.userId);
  }

  private handleControl(now: number, conn: Connection, message: Exclude<ClientMessage, { type: "hello" | "pos" }>): AckOutcome {
    const member = this.members.get(conn.userId);
    if (!member || member.record.leftAtMs !== null) return fail("NOT_A_MEMBER", "not a member of this group ride");
    switch (message.type) {
      case "stop_request":
        return this.onStopRequest(now, member, message);
      case "sos":
        return this.onSos(now, member, message);
      case "alert_ack":
        return this.onAlertAck(now, member, message.alertId);
      case "alert_cancel":
        return this.onAlertCancel(now, member, message.alertId);
      case "regroup_set":
        return this.onRegroupSet(now, member, message);
      case "regroup_clear":
        return this.onRegroupClear(now, member, message.regroupId);
      case "config_update":
        if (this.ride!.leaderUserId !== member.record.userId) return fail("NOT_LEADER", "only the leader can change the configuration");
        this.applyConfigChange(now, { driftThresholdM: message.driftThresholdM, offlineAlertAfterS: message.offlineAlertAfterS });
        return OK;
      case "resync":
        return this.backlogThrottle.allows(member.record.userId, now) ? OK : fail("RATE_LIMITED", "too many resyncs; retry in a few minutes");
      case "leave":
        return OK;
      case "end_ride":
        return this.ride!.leaderUserId === member.record.userId ? OK : fail("NOT_LEADER", "only the leader can end the ride");
      case "signal":
        return this.onSignal(now, member, message);
      case "style_card_share":
        return this.onStyleCard(now, member, message);
    }
  }

  private onHello(ws: WebSocket, conn: Connection, now: number, message: MessageOf<"hello">): void {
    const member = this.members.get(conn.userId);
    const ride = this.ride!;
    if (!member || member.record.leftAtMs !== null) {
      this.closeSocket(ws, 4003, "NOT_A_MEMBER", "not a member of this group ride");
      return;
    }
    const record = member.record;
    const displayName = message.displayName || record.displayName;
    const detailsChanged =
      record.displayName !== displayName ||
      record.pushToken !== message.pushToken ||
      record.installId !== message.installId ||
      record.platform !== message.platform ||
      record.appVersion !== message.appVersion;
    Object.assign(record, {
      displayName,
      pushToken: message.pushToken,
      installId: message.installId,
      platform: message.platform,
      appVersion: message.appVersion,
      lastSeenMs: now,
    });
    const wasOnline = member.online;
    const rideChanged = ride.firstConnectAtMs === null || ride.allDisconnectedAtMs !== null;
    if (ride.firstConnectAtMs === null) ride.firstConnectAtMs = now;
    ride.allDisconnectedAtMs = null;
    member.online = true;
    const offlineAlert = record.offlineAlertId ? this.activeAlerts.get(record.offlineAlertId) : undefined;
    record.offlineSinceMs = null;
    record.offlineAlertId = null;

    if (!wasOnline || detailsChanged || rideChanged) {
      const events = this.commit(() => {
        if (rideChanged) this.store.saveRide(ride);
        this.store.saveMember(record);
        return wasOnline ? [] : [this.appendEvent(now, { kind: "member_online", userId: record.userId })];
      });
      this.broadcast(events);
    }
    if (offlineAlert) this.clearAlert(now, offlineAlert, null, "RESOLVED");

    conn.helloDone = true;
    // Phone clocks can be minutes off (bad NITZ); fixes are mapped to server time with this.
    conn.clockOffsetMs = Math.min(LIMITS.maxPositionSkewMs, Math.max(0, now - message.tsMs));
    this.writeAttachment(ws, conn, now);
    const welcome = fitWelcome({
      ackCseq: message.cseq,
      serverTimeMs: now,
      latestSseq: this.latestSseq,
      groupRide: { id: ride.id, name: ride.name, status: ride.status, leaderUserId: ride.leaderUserId, config: ride.config },
      you: { userId: record.userId, role: record.role },
      members: this.memberStates(now),
      activeAlerts: [...this.activeAlerts.values()].map(publicAlert),
      regroupPoints: [...this.regroups.values()].filter((r) => r.active).map(({ active: _active, ...point }) => point),
    });
    if (welcome.trimmed) log.warn("group_ride.welcome_trimmed", { groupRideId: ride.id, bytes: utf8Length(welcome.frame), steps: welcome.trimmed });
    safeSend(ws, welcome.frame);
    if (message.lastSseq > 0 && this.backlogThrottle.allows(record.userId, now)) this.requestBacklog(ws, record.userId, message.lastSseq, now);
  }

  private onPosition(ws: WebSocket, conn: Connection, now: number, message: MessageOf<"pos">): void {
    const member = this.members.get(conn.userId);
    if (!member || member.record.leftAtMs !== null) return;
    if (!conn.posBucket.tryTake(now)) {
      if (now - conn.lastRateLimitErrorMs >= LIMITS.errorRepeatIntervalMs) {
        conn.lastRateLimitErrorMs = now;
        safeSend(ws, errorFrame("RATE_LIMITED", "position frames are limited to 2 per second", false));
      }
      return;
    }
    const previous = member.record.lastPos;
    const serverFixMs = Math.min(now, message.tsMs + conn.clockOffsetMs);
    // Fixes are ordered by the phone's fix time, except after a fix stamped more than 5 s in
    // the future (a phone clock that then corrected itself): that one must not freeze the
    // rider on everyone's map until the clock catches up.
    const previousAheadMs = previous?.serverFixMs === undefined ? 0 : previous.tsMs + conn.clockOffsetMs - previous.serverFixMs;
    const outOfOrder = previous !== null && message.tsMs <= previous.tsMs && previousAheadMs <= LIMITS.futureFixToleranceMs;
    if (outOfOrder || Math.abs(message.tsMs - now) > LIMITS.maxPositionSkewMs) {
      if (now - conn.lastStalePositionErrorMs >= LIMITS.errorRepeatIntervalMs) {
        conn.lastStalePositionErrorMs = now;
        safeSend(ws, errorFrame("STALE_POSITION", "position is older than the last one or too far from server time", false));
      }
      return;
    }
    const pos: LivePosition = {
      tsMs: message.tsMs,
      lat: message.lat,
      lon: message.lon,
      hAccM: message.hAccM,
      speedMps: message.speedMps,
      speedAccMps: message.speedAccMps,
      courseRad: message.courseRad,
      altM: message.altM,
      moving: message.moving,
      batteryPct: message.batteryPct,
      placement: message.placement,
      serverFixMs,
    };
    member.record.lastPos = pos;
    member.posChangedSinceSnapshot = true;
    conn.lastPos = pos;
    this.dirtyPositions.add(member.record.userId);
  }

  private onStopRequest(now: number, member: Member, message: MessageOf<"stop_request">): AckOutcome {
    const userId = member.record.userId;
    const existing = this.activeAlerts.get(message.alertId) ?? this.store.getAlert(message.alertId);
    if (existing) return existing.raisedBy === userId && existing.kind === "STOP_REQUEST" ? DUPLICATE : fail("CONFLICT", "alertId already used");
    const active = [...this.activeAlerts.values()];
    if (active.filter((a) => a.kind === "STOP_REQUEST").length >= LIMITS.maxActiveClientAlerts) {
      return fail("LIMIT_EXCEEDED", "too many active alerts");
    }
    // Each stop request is pushed to every rider who is not online, so it has a budget that
    // survives reconnects (amendment A10).
    const raises = this.recentRaises(member.record, now);
    if (raises.stop.length >= LIMITS.stopRequestsPerWindow) {
      return fail("RATE_LIMITED", "too many stop requests; wait a few minutes");
    }
    raises.stop.push(now);
    this.store.saveMember(member.record);
    // One active stop request per member: the new one replaces the old (CONTRACTS §7.5).
    for (const old of active) {
      if (old.kind === "STOP_REQUEST" && old.subjectUserId === userId) this.clearAlert(now, old, userId, "CANCELLED");
    }
    const alert: Alert = {
      alertId: message.alertId,
      kind: "STOP_REQUEST",
      subjectUserId: userId,
      raisedBy: userId,
      raisedAtMs: now,
      reason: message.reason,
      lat: message.lat,
      lon: message.lon,
      details: {},
      ackedBy: [],
      active: true,
    };
    if (message.note) alert.note = message.note;
    this.raiseAlert(now, alert, "STOP_REQUEST");
    return OK;
  }

  private onSos(now: number, member: Member, message: MessageOf<"sos">): AckOutcome {
    const userId = member.record.userId;
    const existing = this.activeAlerts.get(message.alertId) ?? this.store.getAlert(message.alertId);
    if (existing) return existing.raisedBy === userId && existing.kind === "SOS" ? DUPLICATE : fail("CONFLICT", "alertId already used");
    // An SOS is never refused (safety first), but it cannot be used to flood the group
    // (amendment A10): a rider has at most one active SOS, a new one superseding the old with
    // the newer location, and only the first few per 10 min are pushed. Pushes still pending
    // for the superseded SOS are dropped only when the new one is pushed instead.
    const raises = this.recentRaises(member.record, now);
    const pushed = raises.sos.length < LIMITS.sosPushesPerWindow;
    if (pushed) {
      raises.sos.push(now);
      this.store.saveMember(member.record);
    }
    for (const old of [...this.activeAlerts.values()]) {
      if (old.kind !== "SOS" || old.subjectUserId !== userId) continue;
      this.clearAlert(now, old, userId, "CANCELLED", { keepPendingPushes: !pushed });
    }
    const details: Record<string, unknown> = { kind: message.kind, hAccM: message.hAccM };
    if (message.details?.peakAccelMps2 != null) details.peakAccelMps2 = message.details.peakAccelMps2;
    if (message.details?.speedBeforeMps != null) details.speedBeforeMps = message.details.speedBeforeMps;
    this.raiseAlert(
      now,
      {
        alertId: message.alertId,
        kind: "SOS",
        subjectUserId: userId,
        raisedBy: userId,
        raisedAtMs: now,
        lat: message.lat,
        lon: message.lon,
        details,
        ackedBy: [],
        active: true,
      },
      pushed ? "SOS" : null,
    );
    return OK;
  }

  private onAlertAck(now: number, member: Member, alertId: string): AckOutcome {
    const userId = member.record.userId;
    const alert = this.activeAlerts.get(alertId);
    if (!alert) return this.store.getAlert(alertId) ? DUPLICATE : fail("ALERT_NOT_FOUND", "alert not found");
    if (alert.ackedBy.includes(userId)) return DUPLICATE;
    alert.ackedBy.push(userId);
    const events = this.commit(() => {
      this.store.saveAlert(alert);
      return [this.appendEvent(now, { kind: "alert_acked", alertId, userId })];
    });
    this.broadcast(events);
    return OK;
  }

  private onAlertCancel(now: number, member: Member, alertId: string): AckOutcome {
    const userId = member.record.userId;
    const alert = this.activeAlerts.get(alertId);
    if (!alert) return this.store.getAlert(alertId) ? DUPLICATE : fail("ALERT_NOT_FOUND", "alert not found");
    const isLeader = this.ride!.leaderUserId === userId;
    const serverRaised = alert.kind === "DRIFT" || alert.kind === "OFFLINE";
    const isOwner = alert.subjectUserId === userId || alert.raisedBy === userId;
    if (serverRaised ? !isLeader : !(isOwner || isLeader)) {
      return fail(serverRaised ? "NOT_LEADER" : "FORBIDDEN", "not allowed to cancel this alert");
    }
    // A cancelled DRIFT stays "drifted" in the detector, so it is not raised again until the
    // rider has rejoined the group (the leader has acknowledged the separation).
    this.clearAlert(now, alert, userId, "CANCELLED");
    return OK;
  }

  private onRegroupSet(now: number, member: Member, message: MessageOf<"regroup_set">): AckOutcome {
    if (member.record.role === "MEMBER") return fail("NOT_LEADER", "only the leader or sweep can set regroup points");
    const existing = this.regroups.get(message.regroupId) ?? this.store.getRegroup(message.regroupId);
    if (existing) return DUPLICATE;
    if ([...this.regroups.values()].filter((r) => r.active).length >= LIMITS.maxActiveRegroups) {
      return fail("LIMIT_EXCEEDED", "too many regroup points");
    }
    const regroup: RegroupRecord = {
      regroupId: message.regroupId,
      name: message.name,
      lat: message.lat,
      lon: message.lon,
      radiusM: message.radiusM,
      setBy: member.record.userId,
      setAtMs: now,
      active: true,
    };
    this.regroups.set(regroup.regroupId, regroup);
    const { active: _active, ...point } = regroup;
    const events = this.commit(() => {
      this.store.saveRegroup(regroup);
      return [this.appendEvent(now, { kind: "regroup_set", regroup: point })];
    });
    this.broadcast(events);
    return OK;
  }

  private onRegroupClear(now: number, member: Member, regroupId: string): AckOutcome {
    if (member.record.role === "MEMBER") return fail("NOT_LEADER", "only the leader or sweep can clear regroup points");
    const regroup = this.regroups.get(regroupId);
    if (!regroup) return this.store.getRegroup(regroupId) ? DUPLICATE : fail("NOT_FOUND", "regroup point not found");
    regroup.active = false;
    this.regroups.delete(regroupId);
    const events = this.commit(() => {
      this.store.saveRegroup(regroup);
      return [this.appendEvent(now, { kind: "regroup_cleared", regroupId })];
    });
    this.broadcast(events);
    return OK;
  }

  private onSignal(now: number, member: Member, message: MessageOf<"signal">): AckOutcome {
    if (this.recentSignalIds.has(message.signalId)) return DUPLICATE;
    this.rememberSignal(message.signalId);
    const events = this.commit(() => [
      this.appendEvent(now, {
        kind: "signal",
        signalId: message.signalId,
        userId: member.record.userId,
        code: message.code,
        lat: message.lat,
        lon: message.lon,
      }),
    ]);
    this.broadcast(events);
    return OK;
  }

  private onStyleCard(now: number, member: Member, message: MessageOf<"style_card_share">): AckOutcome {
    const card = message.card;
    if (JSON.stringify(member.record.styleCard) === JSON.stringify(card)) return DUPLICATE;
    member.record.styleCard = card;
    const events = this.commit(() => {
      this.store.saveMember(member.record);
      return [this.appendEvent(now, { kind: "style_card_shared", userId: member.record.userId, card })];
    });
    this.broadcast(events);
    return OK;
  }

  /** The member's raise log trimmed to the current window (mutated in place on the record). */
  private recentRaises(record: MemberRecord, now: number): { sos: number[]; stop: number[] } {
    const log = record.raiseLog ?? { sos: [], stop: [] };
    const recent = (times: number[]) => times.filter((t) => now - t < LIMITS.raiseWindowMs);
    record.raiseLog = { sos: recent(log.sos), stop: recent(log.stop) };
    return record.raiseLog;
  }

  private malformed(ws: WebSocket, conn: Connection, now: number, cseq: number | null, message: string): void {
    if (cseq !== null) safeSend(ws, ackFrame(cseq, fail("BAD_MESSAGE", message)));
    else safeSend(ws, errorFrame("BAD_MESSAGE", message, false));
    if (recordMalformed(conn, now)) this.closeSocket(ws, 4000, "BAD_MESSAGE", "too many malformed frames");
  }

  // ===== Durable state changes =============================================================

  private raiseAlert(now: number, alert: Alert, pushKind: GroupPushKind | null, componentId?: string): void {
    const recipients = pushKind ? this.pushRecipients(alert, pushKind, componentId) : [];
    const record: AlertRecord = { ...alert, clearedAtMs: null, clearedBy: null, clearReason: null, push: { pending: recipients } };
    this.activeAlerts.set(record.alertId, record);
    const events = this.commit(() => {
      this.store.saveAlert(record);
      return [this.appendEvent(now, { kind: "alert_raised", alert: publicAlert(record) })];
    });
    this.broadcast(events);
    if (pushKind) {
      const deadlineMs = pushDeadlineMs(pushKind, now, pushTtlS(pushKind));
      for (const userId of recipients) {
        this.pushQueue.enqueue({ alertId: record.alertId, kind: pushKind, userId, attempt: 0, nextAttemptMs: now, deadlineMs });
      }
      this.runPushes(now);
    }
  }

  private clearAlert(
    now: number,
    alert: AlertRecord,
    clearedBy: string | null,
    reason: ClearReason,
    options: { keepPendingPushes?: boolean } = {},
  ): void {
    // Pending pushes for a cleared SOS still go out (the subject may have been helped, but
    // members offline when it was raised should still learn of it); others are dropped.
    const keepPushes = options.keepPendingPushes ?? alert.kind === "SOS";
    Object.assign(alert, {
      active: false,
      clearedAtMs: now,
      clearedBy,
      clearReason: reason,
      push: { pending: keepPushes ? alert.push.pending : [] },
    });
    this.activeAlerts.delete(alert.alertId);
    if (!keepPushes) this.pushQueue.dropAlert(alert.alertId);
    const events = this.commit(() => {
      this.store.saveAlert(alert);
      return [this.appendEvent(now, { kind: "alert_cleared", alertId: alert.alertId, clearedBy, reason })];
    });
    this.broadcast(events);
  }

  private applyConfigChange(now: number, patch: { name?: string; driftThresholdM?: number; offlineAlertAfterS?: number }): void {
    const ride = this.ride!;
    const name = patch.name !== undefined ? cleanText(patch.name, 60) || ride.name : ride.name;
    const config = {
      ...ride.config,
      driftThresholdM: patch.driftThresholdM ?? ride.config.driftThresholdM,
      offlineAlertAfterS: patch.offlineAlertAfterS ?? ride.config.offlineAlertAfterS,
    };
    if (name === ride.name && JSON.stringify(config) === JSON.stringify(ride.config)) return;
    ride.name = name;
    ride.config = config;
    const events = this.commit(() => {
      this.store.saveRide(ride);
      return [this.appendEvent(now, { kind: "config_changed", config, name })];
    });
    this.broadcast(events);
  }

  private applyRoles(now: number, updates: Array<[Member, Role]>, newLeaderId: string | null): void {
    const ride = this.ride!;
    for (const [member, role] of updates) member.record.role = role;
    if (newLeaderId) ride.leaderUserId = newLeaderId;
    const events = this.commit(() => {
      if (newLeaderId) this.store.saveRide(ride);
      return updates.map(([member, role]) => {
        this.store.saveMember(member.record);
        return this.appendEvent(now, { kind: "role_changed", userId: member.record.userId, role });
      });
    });
    this.broadcast(events);
  }

  /**
   * A member leaves (or is removed). Their stop requests are cancelled, DRIFT/OFFLINE alerts
   * about them resolve, an SOS stays active. If the leader leaves, leadership passes to the
   * first SWEEP by join order, else to the earliest-joined remaining member.
   */
  private memberLeaves(now: number, member: Member, reason: "LEFT" | "REMOVED"): MembershipChange[] {
    const record = member.record;
    const userId = record.userId;
    const changes: MembershipChange[] = [];
    record.leftAtMs = now;
    record.removed = reason === "REMOVED";
    record.drifted = false;
    record.offlineSinceMs = null;
    record.offlineAlertId = null;
    member.online = false;
    member.distanceToGroupM = null;
    this.drift.forget(userId);
    this.dirtyPositions.delete(userId);
    this.pushQueue.dropUser(userId);

    const events = this.commit(() => {
      this.store.saveMember(record);
      return [this.appendEvent(now, { kind: "member_left", userId, reason })];
    });
    this.broadcast(events);
    changes.push({ userId, role: record.role, leftAtMs: now });

    for (const alert of [...this.activeAlerts.values()]) {
      if (alert.subjectUserId !== userId) continue;
      if (alert.kind === "STOP_REQUEST") this.clearAlert(now, alert, userId, "CANCELLED");
      else if (alert.kind === "DRIFT" || alert.kind === "OFFLINE") this.clearAlert(now, alert, null, "RESOLVED");
    }

    if (this.ride!.leaderUserId === userId) {
      const remaining = this.sortedMembers().filter((m) => m.record.leftAtMs === null);
      const successor = remaining.find((m) => m.record.role === "SWEEP") ?? remaining[0];
      if (successor) {
        this.applyRoles(now, [[successor, "LEADER"], [member, "MEMBER"]], successor.record.userId);
        changes.push({ userId: successor.record.userId, role: "LEADER", leftAtMs: null });
        changes[0]!.role = "MEMBER";
      }
    }

    const code = reason === "REMOVED" ? 4003 : 1000;
    for (const ws of this.ctx.getWebSockets(userId)) this.closeSocket(ws, code, reason === "REMOVED" ? "NOT_A_MEMBER" : "LEFT", null);
    this.noteIfAllDisconnected(now);
    return changes;
  }

  private memberOffline(now: number, member: Member, lastSeenMs: number): void {
    const record = member.record;
    member.online = false;
    record.lastSeenMs = lastSeenMs;
    record.offlineSinceMs = now;
    member.posChangedSinceSnapshot = false;
    member.lastSnapshotMs = now;
    const ride = this.ride!;
    const allGone = this.liveSockets().length === 0;
    if (allGone) ride.allDisconnectedAtMs = now;
    const events = this.commit(() => {
      // Snapshot the last position on going offline (amendment A4).
      this.store.saveMember(record);
      if (allGone) this.store.saveRide(ride);
      return [this.appendEvent(now, { kind: "member_offline", userId: record.userId, lastSeenMs, lastPos: wirePosition(record.lastPos) })];
    });
    this.broadcast(events);
  }

  private endRideNow(now: number, reason: EndReason, endedBy: string | null): void {
    const ride = this.ride!;
    Object.assign(ride, { status: "ENDED", endedAtMs: now, endReason: reason, endedBy, nextArchiveAtMs: now });
    const events = this.commit(() => {
      this.store.saveRide(ride);
      return [this.appendEvent(now, { kind: "ride_ended", endedBy, reason })];
    });
    // Push recipients follow CONTRACTS §7.5: not ONLINE (an online rider just got `ride_ended`
    // on the socket) and not the rider who ended it. Decided before the sockets close.
    const online = new Set([...this.members.values()].filter((m) => this.presenceOf(m, now) === "ONLINE").map((m) => m.record.userId));
    this.broadcast(events);
    for (const ws of this.ctx.getWebSockets()) this.closeSocket(ws, 4011, "RIDE_ENDED", null);
    for (const member of this.members.values()) {
      member.online = false;
      const record = member.record;
      if (record.leftAtMs !== null || record.erased || !record.pushToken) continue;
      if (online.has(record.userId) || record.userId === endedBy) continue;
      this.pushQueue.enqueue({
        alertId: ride.id,
        kind: "RIDE_ENDED",
        userId: record.userId,
        attempt: 0,
        nextAttemptMs: now,
        deadlineMs: pushDeadlineMs("RIDE_ENDED", now, pushTtlS("RIDE_ENDED")),
      });
    }
    this.dirtyPositions.clear();
    this.runPushes(now);
    log.info("group_ride.ended", { groupRideId: ride.id, reason, ...this.budgetFields() });
  }

  /** Assigns the next gapless sseq and inserts the event. Must run inside `commit`. */
  private appendEvent(now: number, event: RideEvent): StoredEvent {
    const stored: StoredEvent = { sseq: this.latestSseq + 1, tsMs: now, event };
    this.store.insertEvent(stored);
    this.latestSseq = stored.sseq;
    this.oldestSseq ??= stored.sseq;
    const retained = this.latestSseq - this.oldestSseq + 1;
    if (retained > LIMITS.maxEventsRetained + LIMITS.eventPruneSlack) {
      const cutoff = this.latestSseq - LIMITS.maxEventsRetained;
      this.store.deleteEventsUpTo(cutoff);
      this.oldestSseq = cutoff + 1;
    }
    return stored;
  }

  /** Runs writes atomically; on failure the in-memory sequence counters are rolled back. */
  private commit(fn: () => StoredEvent[]): StoredEvent[] {
    const latest = this.latestSseq;
    const oldest = this.oldestSseq;
    try {
      return this.store.transaction(fn);
    } catch (error) {
      this.latestSseq = latest;
      this.oldestSseq = oldest;
      throw error;
    }
  }

  // ===== Periodic work =====================================================================

  private tick(now: number): void {
    const ride = this.ride;
    if (!ride || ride.status !== "ACTIVE") return;
    this.metrics.ticks++;
    this.lastTickMs = now;
    this.checkSockets(now);
    this.checkOfflineAlerts(now);
    this.evaluateDrift(now);
    this.expireStopRequests(now);
    this.flushPositions(now);
    this.sendDeferredBacklogs(now);
    this.snapshotPositions(now);
    this.checkLifecycle(now);
    if (this.ride?.status === "ACTIVE") this.runPushes(now);
    this.scheduleAlarm(now).catch((error) => log.error("group_ride.set_alarm_failed", error, { groupRideId: this.ride?.id }));
  }

  /** Hello timeouts, presence (stale sockets are closed 1001) and vanished sockets. */
  private checkSockets(now: number): void {
    const config = this.ride!.config;
    const heardByUser = new Map<string, number>();
    for (const ws of this.liveSockets()) {
      const conn = this.connectionOf(ws, now);
      if (!conn.helloDone) {
        if (now - conn.connectedAtMs >= LIMITS.helloTimeoutMs) this.closeSocket(ws, 4008, "HELLO_TIMEOUT", "no hello within 10 s");
        else heardByUser.set(conn.userId, Infinity); // a replacement socket awaiting its hello
        continue;
      }
      const heard = lastHeardMs(conn.lastFrameMs, this.ctx.getWebSocketAutoResponseTimestamp(ws));
      if (classifyPresence(now, heard, config.staleAfterS, config.offlineAfterS) === "OFFLINE") {
        // Mobile handovers leave half-open TCP that never delivers a close (research §1.4).
        this.closeSocket(ws, 1001, "stale", null);
        heardByUser.set(conn.userId, Math.max(heardByUser.get(conn.userId) ?? 0, heard));
        continue;
      }
      heardByUser.set(conn.userId, Infinity);
    }
    for (const member of this.members.values()) {
      if (!member.online) continue;
      const heard = heardByUser.get(member.record.userId);
      if (heard === Infinity) continue;
      this.memberOffline(now, member, heard ?? member.record.lastSeenMs ?? now);
    }
  }

  private checkOfflineAlerts(now: number): void {
    const afterMs = this.ride!.config.offlineAlertAfterS * 1000;
    for (const member of this.members.values()) {
      const record = member.record;
      if (member.online || record.leftAtMs !== null || record.offlineSinceMs === null || record.offlineAlertId !== null) continue;
      if (now - record.offlineSinceMs < afterMs) continue;
      const alertId = uuidv7(now);
      record.offlineAlertId = alertId;
      this.store.saveMember(record);
      const alert: Alert = {
        alertId,
        kind: "OFFLINE",
        subjectUserId: record.userId,
        raisedBy: null,
        raisedAtMs: now,
        details: { lastSeenMs: record.lastSeenMs, lastPos: wirePosition(record.lastPos) },
        ackedBy: [],
        active: true,
      };
      if (record.lastPos) Object.assign(alert, { lat: record.lastPos.lat, lon: record.lastPos.lon });
      this.raiseAlert(now, alert, null);
    }
  }

  private evaluateDrift(now: number): void {
    const ride = this.ride!;
    const config = ride.config;
    const input = [...this.members.values()]
      .filter((m) => m.record.leftAtMs === null)
      .map((m) => {
        const pos = m.record.lastPos;
        // Fix age is measured on the server clock (see LivePosition.serverFixMs).
        const driftPos = pos === null ? null : { ...pos, tsMs: pos.serverFixMs ?? pos.tsMs };
        return { userId: m.record.userId, joinOrder: m.record.joinOrder, connected: m.online, pos: driftPos };
      });
    const result = this.drift.evaluate(now, input, ride.leaderUserId, {
      thresholdM: config.driftThresholdM,
      clearRatio: config.driftClearRatio,
      confirmMs: config.driftConfirmS * 1000,
      clearConfirmMs: config.driftClearConfirmS * 1000,
      freshMs: config.staleAfterS * 1000,
      maxPosAgeMs: TIMING.driftMaxPosAgeMs,
      reraiseCooldownMs: config.driftReraiseCooldownS * 1000,
    });
    for (const member of this.members.values()) {
      member.distanceToGroupM = result.distances.get(member.record.userId) ?? null;
    }
    for (const transition of result.transitions) this.applyDriftTransition(now, transition);
  }

  private applyDriftTransition(now: number, transition: DriftTransition): void {
    const member = this.members.get(transition.userId);
    if (!member) return;
    const record = member.record;
    record.drifted = transition.type === "raise";
    member.posChangedSinceSnapshot = false;
    member.lastSnapshotMs = now;
    this.store.saveMember(record); // snapshot on drift (amendment A4)
    if (transition.type === "raise") {
      const pos = record.lastPos;
      const alert: Alert = {
        alertId: uuidv7(now),
        kind: "DRIFT",
        subjectUserId: record.userId,
        raisedBy: null,
        raisedAtMs: now,
        details: {
          distanceToGroupM: transition.distanceToGroupM,
          thresholdM: transition.thresholdM,
          componentId: transition.componentId,
          componentSize: transition.componentSize,
        },
        ackedBy: [],
        active: true,
      };
      if (pos) Object.assign(alert, { lat: pos.lat, lon: pos.lon });
      this.raiseAlert(now, alert, "DRIFT", transition.componentId);
      return;
    }
    for (const alert of [...this.activeAlerts.values()]) {
      if (alert.kind === "DRIFT" && alert.subjectUserId === record.userId) this.clearAlert(now, alert, null, "RESOLVED");
    }
  }

  private expireStopRequests(now: number): void {
    const ttlMs = this.ride!.config.stopRequestTtlS * 1000;
    for (const alert of [...this.activeAlerts.values()]) {
      if (alert.kind === "STOP_REQUEST" && now - alert.raisedAtMs >= ttlMs) this.clearAlert(now, alert, null, "EXPIRED");
    }
  }

  /** Sends one coalesced `positions` frame per open socket, at most once per second. */
  private flushPositions(now: number): void {
    if (this.dirtyPositions.size === 0 || now - this.lastFlushMs < TIMING.flushMinIntervalMs) return;
    const items: PositionItem[] = [];
    for (const userId of this.dirtyPositions) {
      const pos = wirePosition(this.members.get(userId)?.record.lastPos ?? null);
      if (pos) items.push({ userId, ...pos });
    }
    this.dirtyPositions.clear();
    this.lastFlushMs = now;
    this.metrics.flushes++;
    for (const ws of this.liveSockets()) {
      const conn = this.connectionOf(ws, now);
      if (!conn.helloDone) continue;
      const own = items.filter((item) => item.userId !== conn.userId);
      if (own.length > 0) safeSend(ws, positionsFrame(now, own));
    }
  }

  /** Insurance against eviction: a moving member's position is saved at most every 120 s. */
  private snapshotPositions(now: number): void {
    for (const member of this.members.values()) {
      if (!member.posChangedSinceSnapshot || now - member.lastSnapshotMs < TIMING.positionSnapshotIntervalMs) continue;
      member.posChangedSinceSnapshot = false;
      member.lastSnapshotMs = now;
      this.store.saveMember(member.record);
    }
  }

  private checkLifecycle(now: number): void {
    const ride = this.ride!;
    if (ride.firstConnectAtMs !== null && now - ride.firstConnectAtMs >= TIMING.maxDurationMs) {
      this.endRideNow(now, "MAX_DURATION", null);
      return;
    }
    if (this.liveSockets().length === 0 && now - (ride.allDisconnectedAtMs ?? now) >= TIMING.inactivityEndMs) {
      this.endRideNow(now, "INACTIVITY", null);
    }
  }

  /** After the ride ends: archive to Supabase (with backoff), then delete all storage. */
  private async maintainEndedRide(now: number): Promise<void> {
    const ride = this.ride!;
    this.runPushes(now);
    const endedAt = ride.endedAtMs ?? now;
    if (ride.archivedAtMs === null && now >= (ride.nextArchiveAtMs ?? 0)) {
      try {
        const events = this.store.eventsFrom(0, LIMITS.maxEventsRetained + LIMITS.eventPruneSlack);
        await archiveRide(this.supabase(), ride, [...this.members.values()].map((m) => m.record), events);
        ride.archivedAtMs = clock.now();
        ride.nextArchiveAtMs = null;
        this.store.transaction(() => {
          this.store.saveRide(ride);
          // The event log is deleted once archived (ARCHITECTURE §6 minimisation).
          if (this.latestSseq > 0) this.store.deleteEventsUpTo(this.latestSseq);
        });
        this.oldestSseq = null;
        log.info("group_ride.archived", { groupRideId: ride.id, events: events.length });
      } catch (error) {
        ride.archiveAttempts++;
        ride.nextArchiveAtMs = now + Math.min(3600_000, 30_000 * 2 ** Math.min(ride.archiveAttempts - 1, 7));
        this.store.saveRide(ride);
        log.error("group_ride.archive_failed", error, { groupRideId: ride.id, attempts: ride.archiveAttempts });
      }
    }
    const archivedAndExpired = ride.archivedAtMs !== null && now >= endedAt + TIMING.storageDeleteAfterEndMs;
    const gaveUp = now >= endedAt + TIMING.archiveGiveUpAfterEndMs;
    if (archivedAndExpired || gaveUp) {
      if (gaveUp && ride.archivedAtMs === null) log.error("group_ride.archive_abandoned", new Error("archive never succeeded"), { groupRideId: ride.id });
      await this.store.deleteAll();
      this.resetMemory();
    }
  }

  // ===== Push ==============================================================================

  /**
   * Members to notify by FCM for a new alert: not left, with a token, not the raiser, and not
   * currently ONLINE (a STALE socket may be half-open, so it gets a push too; the phone
   * de-duplicates by alertId). DRIFT goes only to LEADER, SWEEP and the subject, and leaders
   * hear about one split only once (amendment A3).
   */
  private pushRecipients(alert: Alert, kind: GroupPushKind, componentId?: string): string[] {
    const now = clock.now();
    const componentAlreadyAnnounced =
      kind === "DRIFT" &&
      [...this.activeAlerts.values()].some((a) => a.kind === "DRIFT" && a.details.componentId === componentId);
    const recipients: string[] = [];
    for (const member of this.sortedMembers()) {
      const record = member.record;
      if (record.leftAtMs !== null || record.erased || !record.pushToken || record.userId === alert.raisedBy) continue;
      if (this.presenceOf(member, now) === "ONLINE") continue;
      if (kind === "DRIFT") {
        const isSubject = record.userId === alert.subjectUserId;
        const isLead = record.role === "LEADER" || record.role === "SWEEP";
        if (!isSubject && (!isLead || componentAlreadyAnnounced)) continue;
      }
      recipients.push(record.userId);
    }
    return recipients;
  }

  /** Sends all due pushes in the background; never blocks the frame or alarm handler. */
  private runPushes(now: number): void {
    if (this.pushRunning || this.pushQueue.size === 0) return;
    const fcm = this.fcmClient();
    if (!fcm) {
      this.pushQueue.takeDue(Number.POSITIVE_INFINITY);
      return;
    }
    const due = this.pushQueue.takeDue(now);
    if (due.length === 0) return;
    this.pushRunning = true;
    this.ctx.waitUntil(
      this.deliver(fcm, due)
        .catch((error) => log.error("group_ride.push_failed", error, { groupRideId: this.ride?.id }))
        .finally(() => {
          this.pushRunning = false;
          if (this.ride) {
            this.scheduleAlarm(clock.now()).catch((error) => log.error("group_ride.set_alarm_failed", error, { groupRideId: this.ride?.id }));
          }
        }),
    );
  }

  private async deliver(fcm: FcmClient, jobs: PushJob[]): Promise<void> {
    const ride = this.ride;
    if (!ride) return;
    const finished = new Map<string, Set<string>>();
    const markDone = (job: PushJob) => {
      const set = finished.get(job.alertId) ?? new Set<string>();
      set.add(job.userId);
      finished.set(job.alertId, set);
    };
    await Promise.all(
      jobs.map(async (job) => {
        const member = this.members.get(job.userId);
        const record = member?.record;
        const alert = job.kind === "RIDE_ENDED" ? null : this.activeAlerts.get(job.alertId) ?? this.store.getAlert(job.alertId);
        const stillRelevant = job.kind === "RIDE_ENDED" || job.kind === "SOS" || alert?.active === true;
        if (!member || !record?.pushToken || record.leftAtMs !== null || !stillRelevant) return markDone(job);
        if (job.kind !== "RIDE_ENDED" && this.presenceOf(member, clock.now()) === "ONLINE") return markDone(job);
        const text = this.pushText(job, alert);
        const sentToken = record.pushToken;
        const outcome = await fcm.send(
          buildGroupPushMessage({
            token: sentToken,
            groupRideId: ride.id,
            alertId: job.alertId,
            kind: job.kind,
            subjectUserId: alert?.subjectUserId ?? ride.leaderUserId,
            ...text,
          }),
        );
        const afterMs = clock.now();
        switch (outcome.status) {
          case "sent":
            return markDone(job);
          case "drop_token":
            // A `hello` may have stored a fresh token while this request was in flight
            // (tokens rotate exactly when the old one becomes UNREGISTERED): keep that one.
            if (record.pushToken === sentToken) {
              record.pushToken = null;
              this.store.saveMember(record);
            }
            return markDone(job);
          case "retry": {
            const attempt = job.attempt + 1;
            const delay = retryDelayMs(job.kind, attempt, outcome.retryAfterMs, outcome.reason.startsWith("429"));
            if (attempt >= MAX_PUSH_ATTEMPTS || afterMs + delay > job.deadlineMs) {
              log.warn("group_ride.push_gave_up", { groupRideId: ride.id, kind: job.kind, reason: outcome.reason });
              return markDone(job);
            }
            this.pushQueue.enqueue({ ...job, attempt, nextAttemptMs: afterMs + delay });
            return;
          }
          case "failed":
            log.warn("group_ride.push_rejected", { groupRideId: ride.id, kind: job.kind, reason: outcome.reason });
            return markDone(job);
        }
      }),
    );
    // One write per alert whose pending recipients changed.
    if (!this.ride) return;
    for (const [alertId, users] of finished) {
      const alert = this.activeAlerts.get(alertId) ?? this.store.getAlert(alertId);
      if (!alert || alert.push.pending.length === 0) continue;
      alert.push.pending = alert.push.pending.filter((u) => !users.has(u));
      this.store.saveAlert(alert);
    }
  }

  private pushText(job: PushJob, alert: AlertRecord | null): { title: string; body: string } {
    const subjectName = alert ? (this.members.get(alert.subjectUserId)?.record.displayName ?? "A rider") : "";
    switch (job.kind) {
      case "STOP_REQUEST":
        return stopRequestText(subjectName, alert!.reason ?? "OTHER", alert!.note);
      case "SOS":
        return sosText(subjectName, String(alert?.details.kind ?? "MANUAL"));
      case "DRIFT":
        return driftText(
          subjectName,
          job.userId === alert?.subjectUserId,
          Number(alert?.details.distanceToGroupM ?? 0),
          Number(alert?.details.componentSize ?? 1),
        );
      case "RIDE_ENDED":
        return rideEndedText(this.ride?.name ?? "");
    }
  }

  private fcmClient(): FcmClient | null {
    if (this.fcm !== undefined) return this.fcm;
    const projectId = this.env.FCM_PROJECT_ID;
    const accountJson = this.env.FCM_SERVICE_ACCOUNT_JSON;
    if (!projectId || !accountJson) {
      log.warn("group_ride.push_disabled", { reason: "FCM_PROJECT_ID or FCM_SERVICE_ACCOUNT_JSON not set" });
      this.fcm = null;
      return null;
    }
    try {
      this.fcm = new FcmClient({ projectId, serviceAccount: parseServiceAccount(accountJson), now: () => clock.now() });
    } catch (error) {
      log.error("group_ride.push_disabled", error);
      this.fcm = null;
    }
    return this.fcm;
  }

  private supabase(): SupabaseClient {
    return new SupabaseClient({ url: this.env.SUPABASE_URL, secretKey: this.env.SUPABASE_SECRET_KEY });
  }

  // ===== Alarm scheduling ==================================================================

  /** Moves the alarm earlier when a nearer deadline appears; never pushes it later. */
  private async scheduleAlarm(now: number): Promise<void> {
    if (!this.ride) return;
    const desired = this.nextDeadline(now);
    if (desired === null) return;
    if (this.nextAlarmMs !== null && this.nextAlarmMs !== undefined && this.nextAlarmMs <= desired + 250) return;
    this.nextAlarmMs = desired;
    this.metrics.setAlarmCalls++;
    await this.ctx.storage.setAlarm(desired);
  }

  private nextDeadline(now: number): number | null {
    const ride = this.ride!;
    const candidates: number[] = [];
    const pushDue = this.pushQueue.nextDueMs();
    if (pushDue !== null) candidates.push(pushDue);
    if (ride.status === "ENDED") {
      const endedAt = ride.endedAtMs ?? now;
      if (ride.archivedAtMs === null) candidates.push(ride.nextArchiveAtMs ?? now, endedAt + TIMING.archiveGiveUpAfterEndMs);
      else candidates.push(endedAt + TIMING.storageDeleteAfterEndMs);
    } else if (this.liveSockets().length > 0) {
      candidates.push(now + TIMING.alarmIntervalMs);
    } else {
      // Nobody connected: wake only for real deadlines (each alarm is a billed request).
      candidates.push((ride.allDisconnectedAtMs ?? now) + TIMING.inactivityEndMs);
      if (ride.firstConnectAtMs !== null) candidates.push(ride.firstConnectAtMs + TIMING.maxDurationMs);
      for (const alert of this.activeAlerts.values()) {
        if (alert.kind === "STOP_REQUEST") candidates.push(alert.raisedAtMs + ride.config.stopRequestTtlS * 1000);
      }
      for (const member of this.members.values()) {
        const r = member.record;
        if (!member.online && r.leftAtMs === null && r.offlineSinceMs !== null && r.offlineAlertId === null) {
          candidates.push(r.offlineSinceMs + ride.config.offlineAlertAfterS * 1000);
        }
      }
    }
    if (candidates.length === 0) return null;
    return Math.max(now, Math.min(...candidates));
  }

  // ===== Loading, sockets and helpers ======================================================

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loading ??= this.loadNow().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  private async loadNow(): Promise<void> {
    const now = clock.now();
    this.ride = this.store.loadRide();
    if (this.ride) {
      for (const record of this.store.loadMembers()) {
        record.offlineAlertId ??= null;
        this.members.set(record.userId, this.wrapMember(record, now));
        if (record.drifted) this.drift.restore(record.userId, true);
      }
      for (const alert of this.store.loadActiveAlerts()) this.activeAlerts.set(alert.alertId, alert);
      for (const regroup of this.store.loadActiveRegroups()) this.regroups.set(regroup.regroupId, regroup);
      const bounds = this.store.eventBounds();
      this.latestSseq = bounds.latest;
      this.oldestSseq = bounds.oldest;
      for (const stored of this.store.recentEventsOfKind("signal", RECENT_SIGNAL_IDS).reverse()) {
        if (stored.event.kind === "signal") this.rememberSignal(stored.event.signalId);
      }
      this.restoreConnections(now);
      this.restorePushQueue(now);
    }
    this.nextAlarmMs = await this.ctx.storage.getAlarm();
    this.loaded = true;
    if (this.ride?.status === "ACTIVE") this.reconcilePresenceAfterWake(now);
  }

  /** Rebuilds per-socket state and the latest positions from hibernated sockets. */
  private restoreConnections(now: number): void {
    for (const ws of this.ctx.getWebSockets()) {
      const conn = this.connectionOf(ws, now);
      const member = this.members.get(conn.userId);
      if (!member) continue;
      if (conn.lastPos && (!member.record.lastPos || conn.lastPos.tsMs > member.record.lastPos.tsMs)) {
        member.record.lastPos = conn.lastPos;
      }
      if (conn.helloDone && member.record.leftAtMs === null) member.online = true;
    }
  }

  private restorePushQueue(now: number): void {
    for (const alert of this.store.loadAlertsWithPendingPush()) {
      const kind = alert.kind === "OFFLINE" ? null : alert.kind;
      if (!kind) continue;
      const deadlineMs = pushDeadlineMs(kind, alert.raisedAtMs, pushTtlS(kind));
      if (deadlineMs <= now) continue;
      for (const userId of alert.push.pending) {
        this.pushQueue.enqueue({ alertId: alert.alertId, kind, userId, attempt: 0, nextAttemptMs: now, deadlineMs });
      }
    }
  }

  /**
   * After a restart (deploy, eviction) sockets that were open may be gone without a close
   * event. Members who were online but have no socket now are marked offline, and the
   * inactivity clock starts now if nobody is connected.
   */
  private reconcilePresenceAfterWake(now: number): void {
    const ride = this.ride!;
    for (const member of this.members.values()) {
      const r = member.record;
      if (!member.online && r.leftAtMs === null && r.lastSeenMs !== null && r.offlineSinceMs === null) {
        this.memberOffline(now, member, r.lastSeenMs);
      }
    }
    if (this.liveSockets().length === 0 && ride.allDisconnectedAtMs === null) {
      ride.allDisconnectedAtMs = now;
      this.store.saveRide(ride);
    }
  }

  private async socketGone(ws: WebSocket): Promise<void> {
    await this.load();
    const now = clock.now();
    const conn = this.connections.get(ws) ?? this.connectionOf(ws, now);
    conn.closing = true;
    const ride = this.ride;
    if (!ride || ride.status !== "ACTIVE") return;
    const member = this.members.get(conn.userId);
    // A replacement socket (even before its hello) keeps the member present (CONTRACTS §7.1).
    const replaced = this.liveSockets().some((s) => s !== ws && this.connectionOf(s, now).userId === conn.userId);
    if (conn.helloDone && member?.online && !replaced) this.memberOffline(now, member, conn.lastFrameMs);
    this.noteIfAllDisconnected(now);
    await this.scheduleAlarm(now);
  }

  private noteIfAllDisconnected(now: number): void {
    const ride = this.ride;
    if (!ride || ride.status !== "ACTIVE" || ride.allDisconnectedAtMs !== null) return;
    if (this.liveSockets().length > 0) return;
    ride.allDisconnectedAtMs = now;
    this.store.saveRide(ride);
  }

  /** Open sockets that the server is not already closing. */
  private liveSockets(): WebSocket[] {
    const now = clock.now();
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN && !this.connectionOf(ws, now).closing);
  }

  private connectionOf(ws: WebSocket, now: number): Connection {
    let conn = this.connections.get(ws);
    if (!conn) {
      const attachment = (ws.deserializeAttachment() as Attachment | null) ?? {
        u: this.ctx.getTags(ws)[0] ?? "",
        c: now,
        f: now,
        h: false,
        p: null,
      };
      conn = newConnection(attachment, now);
      this.connections.set(ws, conn);
    }
    return conn;
  }

  private writeAttachment(ws: WebSocket, conn: Connection, now: number): void {
    const attachment = toAttachment(conn);
    if (utf8Length(JSON.stringify(attachment)) > LIMITS.maxAttachmentBytes) attachment.p = null;
    try {
      ws.serializeAttachment(attachment);
      conn.attachmentDirty = false;
      conn.attachmentWrittenAtMs = now;
    } catch (error) {
      log.warn("group_ride.attachment_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Attachments are rewritten at most every 5 s per socket (CPU, research §1.4). */
  private maybeWriteAttachment(ws: WebSocket, conn: Connection, now: number): void {
    if (conn.closing || !conn.attachmentDirty) return;
    if (now - conn.attachmentWrittenAtMs >= TIMING.attachmentWriteIntervalMs) this.writeAttachment(ws, conn, now);
  }

  private closeSocket(ws: WebSocket, code: number, reason: string, errorMessage: string | null): void {
    const conn = this.connections.get(ws);
    if (conn) conn.closing = true;
    if (errorMessage !== null) safeSend(ws, errorFrame(reason, errorMessage, true));
    try {
      ws.close(code, reason); // reason ≤ 123 bytes (research P10)
    } catch {
      // Already closing or closed.
    }
  }

  /** Sends the missed events now, or once the user's backlog cooldown has passed. */
  private requestBacklog(ws: WebSocket, userId: string, lastSseq: number, now: number): void {
    if (lastSseq >= this.latestSseq) return; // nothing missed: no read at all
    if (this.backlogThrottle.request(userId, lastSseq, now) === "send") this.sendBacklog(ws, userId, lastSseq, now);
  }

  /** Deferred backlogs (resyncs coalesced during the cooldown) go to the user's live socket. */
  private sendDeferredBacklogs(now: number): void {
    for (const { userId, lastSseq } of this.backlogThrottle.due(now)) {
      const ws = this.ctx.getWebSockets(userId).find((s) => {
        const conn = this.connectionOf(s, now);
        return conn.helloDone && !conn.closing && s.readyState === WebSocket.OPEN;
      });
      if (!ws || lastSseq >= this.latestSseq) this.backlogThrottle.cancelPending(userId);
      else this.sendBacklog(ws, userId, lastSseq, now);
    }
  }

  private sendBacklog(ws: WebSocket, userId: string, lastSseq: number, now: number): void {
    const from = lastSseq + 1;
    const events = this.store.eventsFrom(from, LIMITS.maxEventsRetained + LIMITS.eventPruneSlack);
    this.backlogThrottle.recordSent(userId, events.length, now);
    for (const frame of buildBacklogFrames(events, from, this.oldestSseq, LIMITS.backlogMaxEvents, LIMITS.maxServerFrameBytes)) {
      safeSend(ws, frame);
    }
  }

  private broadcast(events: StoredEvent[]): void {
    if (events.length === 0) return;
    const frames = events.map(eventFrame);
    const now = clock.now();
    for (const ws of this.liveSockets()) {
      if (!this.connectionOf(ws, now).helloDone) continue;
      for (const frame of frames) safeSend(ws, frame);
    }
  }

  private presenceOf(member: Member, now: number): PresenceStatus {
    if (member.record.leftAtMs !== null) return "LEFT";
    if (!member.online) return "OFFLINE";
    let heard = 0;
    for (const ws of this.ctx.getWebSockets(member.record.userId)) {
      const conn = this.connectionOf(ws, now);
      if (conn.helloDone && !conn.closing) heard = Math.max(heard, lastHeardMs(conn.lastFrameMs, this.ctx.getWebSocketAutoResponseTimestamp(ws)));
    }
    const config = this.ride?.config ?? DEFAULT_CONFIG;
    return classifyPresence(now, heard, config.staleAfterS, config.offlineAfterS) === "ONLINE" ? "ONLINE" : "STALE";
  }

  private memberStates(now: number): MemberState[] {
    return this.sortedMembers()
      .filter((m) => !m.record.erased)
      .map((m) => {
        const status = this.presenceOf(m, now);
        let lastSeenMs = m.record.lastSeenMs;
        if (m.online) {
          for (const ws of this.ctx.getWebSockets(m.record.userId)) {
            const conn = this.connectionOf(ws, now);
            if (conn.helloDone) lastSeenMs = Math.max(lastSeenMs ?? 0, lastHeardMs(conn.lastFrameMs, this.ctx.getWebSocketAutoResponseTimestamp(ws)));
          }
        }
        return {
          userId: m.record.userId,
          displayName: m.record.displayName,
          role: m.record.role,
          joinOrder: m.record.joinOrder,
          status,
          lastSeenMs,
          pos: wirePosition(m.record.lastPos),
          drifted: m.record.drifted,
          distanceToGroupM: m.distanceToGroupM === null ? null : Math.round(m.distanceToGroupM),
          styleCard: m.record.styleCard,
        };
      });
  }

  /** Join order: the only order any group listing uses (CONTRACTS §5.4, no rankings). */
  private sortedMembers(): Member[] {
    return [...this.members.values()].sort((a, b) => a.record.joinOrder - b.record.joinOrder);
  }

  private activeMemberCount(): number {
    let count = 0;
    for (const m of this.members.values()) if (m.record.leftAtMs === null) count++;
    return count;
  }

  private checkLeader(userId: string): RpcFailure | null {
    if (!this.ride) return rpcError("NOT_FOUND", "group ride not found");
    const member = this.members.get(userId);
    if (!member || member.record.leftAtMs !== null) return rpcError("NOT_A_MEMBER", "not a member of this group ride");
    if (this.ride.leaderUserId !== userId) return rpcError("NOT_LEADER", "only the leader can do this");
    return null;
  }

  private newMemberRecord(userId: string, displayName: string | null, role: Role, joinOrder: number, now: number): MemberRecord {
    return {
      userId,
      displayName: cleanText(displayName ?? "", 40) || "Rider",
      role,
      joinOrder,
      joinedAtMs: now,
      leftAtMs: null,
      removed: false,
      erased: false,
      pushToken: null,
      installId: null,
      platform: null,
      appVersion: null,
      lastPos: null,
      lastSeenMs: null,
      offlineSinceMs: null,
      offlineAlertId: null,
      drifted: false,
      styleCard: null,
    };
  }

  private wrapMember(record: MemberRecord, now: number): Member {
    return { record, online: false, distanceToGroupM: null, posChangedSinceSnapshot: false, lastSnapshotMs: now };
  }

  private rememberSignal(signalId: string): void {
    this.recentSignalIds.add(signalId);
    if (this.recentSignalIds.size > RECENT_SIGNAL_IDS) {
      const oldest = this.recentSignalIds.values().next().value;
      if (oldest !== undefined) this.recentSignalIds.delete(oldest);
    }
  }

  private resetMemory(): void {
    this.ride = null;
    this.members.clear();
    this.activeAlerts.clear();
    this.regroups.clear();
    this.latestSseq = 0;
    this.oldestSseq = null;
    this.nextAlarmMs = null;
  }

  private budgetFields(): Record<string, number> {
    return {
      messagesIn: this.metrics.messagesIn,
      alarms: this.metrics.alarms,
      setAlarmCalls: this.metrics.setAlarmCalls,
      rowsWritten: this.store.rowsWritten,
    };
  }
}

function joinedEvent(record: MemberRecord): RideEvent {
  return { kind: "member_joined", userId: record.userId, displayName: record.displayName, role: record.role, joinOrder: record.joinOrder };
}

function safeSend(ws: WebSocket, data: string): void {
  try {
    ws.send(data);
  } catch {
    // The socket is closing; webSocketClose will handle presence.
  }
}

function httpError(status: number, code: ErrorCode, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message, details: {} } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
