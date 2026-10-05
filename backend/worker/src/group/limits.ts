import type { RideConfig } from "./types";

/** Protocol version spoken by this server (CONTRACTS §7). */
export const PROTOCOL_VERSION = 1;
export const SUBPROTOCOL = "ridebuddy.v1";

/** Hard limits (CONTRACTS §7.7). */
export const LIMITS = {
  maxActiveMembers: 30,
  /** Cap on member rows ever created (join/leave churn), so per-tick work stays bounded. */
  maxMemberRows: 100,
  maxClientFrameBytes: 8 * 1024,
  maxServerFrameBytes: 64 * 1024,
  maxAttachmentBytes: 2048,
  maxActiveClientAlerts: 20,
  maxActiveRegroups: 10,
  maxEventsRetained: 2000,
  /** Events are pruned in batches, so pruning costs ~1 statement per 100 events. */
  eventPruneSlack: 100,
  backlogMaxEvents: 100,
  posBucketCapacity: 5,
  posPerSecond: 2,
  controlBucketCapacity: 20,
  controlPerMinute: 20,
  /** Close 4029 when a connection sends more than 3× the combined limit over a 60 s window. */
  abuseWindowMs: 60_000,
  abuseFrameLimit: 3 * (2 * 60 + 20),
  /** After a 4029 close, upgrades are refused (429) for 60 s, doubling per repeat up to 15 min. */
  abusePenaltyBaseMs: 60_000,
  abusePenaltyMaxMs: 15 * 60_000,
  /** A 4029 more than this long after the previous one starts again at 60 s. */
  abusePenaltyResetMs: 3600_000,
  /** Per-member raise budget over a sliding 10 min, kept on the member record (survives reconnects). */
  raiseWindowMs: 10 * 60_000,
  /** SOS raises that are pushed per window; further ones are still accepted, but not pushed. */
  sosPushesPerWindow: 3,
  /** Stop requests per window; further ones are refused with RATE_LIMITED. */
  stopRequestsPerWindow: 6,
  /** At most one backlog read per user per 10 s; a resync inside the cooldown is deferred. */
  backlogCooldownMs: 10_000,
  /** Backlog rows one user may read per 10 min (3 full backlogs); beyond that resync is refused. */
  backlogRowsPerWindow: 6_000,
  backlogWindowMs: 10 * 60_000,
  /** A pos may be at most this far ahead of the previous fix's server time to reset ordering. */
  futureFixToleranceMs: 5_000,
  malformedWindowMs: 60_000,
  malformedLimit: 10,
  helloTimeoutMs: 10_000,
  maxPositionSkewMs: 300_000,
  errorRepeatIntervalMs: 60_000,
} as const;

/** Server timing (CONTRACTS §7.5 and research §1.4). */
export const TIMING = {
  tickMinIntervalMs: 1000,
  flushMinIntervalMs: 1000,
  alarmIntervalMs: 10_000,
  attachmentWriteIntervalMs: 5000,
  /** A moving member's last position is snapshotted to SQLite at most this often (amendment A4). */
  positionSnapshotIntervalMs: 120_000,
  /** Drift needs a main-group fix no older than this (CONTRACTS §7.5 rule 1). */
  driftMaxPosAgeMs: 60_000,
  inactivityEndMs: 6 * 3600_000,
  maxDurationMs: 48 * 3600_000,
  storageDeleteAfterEndMs: 24 * 3600_000,
  /** If archiving keeps failing, data is still deleted after this long (privacy wins). */
  archiveGiveUpAfterEndMs: 7 * 24 * 3600_000,
} as const;

export const DEFAULT_CONFIG: RideConfig = {
  driftThresholdM: 2000,
  driftClearRatio: 0.8,
  driftConfirmS: 20,
  driftClearConfirmS: 10,
  driftReraiseCooldownS: 60,
  staleAfterS: 15,
  offlineAfterS: 30,
  offlineAlertAfterS: 120,
  posIntervalMovingMs: 1000,
  posIntervalStoppedMs: 5000,
  stopRequestTtlS: 900,
};

export const CONFIG_BOUNDS = {
  driftThresholdM: { min: 500, max: 20_000 },
  offlineAlertAfterS: { min: 60, max: 600 },
} as const;
