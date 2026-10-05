/**
 * Drift-from-group detection (CONTRACTS §7.5 "Drift", with amendment A3).
 *
 * Group model: single-linkage clustering. Two riders are linked when their great-circle
 * distance is ≤ T (the drift threshold); the connected components are the "packs". This is
 * the gap-based notion of a convoy (Jeung et al., VLDB 2008): a strung-out but unbroken pack
 * stays one group, while one large gap splits it. The main group is the largest component
 * (ties: the leader's component, then the one holding the lowest joinOrder).
 *
 * Uncertainty-aware hysteresis, per member m outside the main group with nearest main-group
 * member g*:
 *   uᵢ = hAccMᵢ + speedMpsᵢ · ageᵢ      (how far rider i may be from its reported point)
 *   raise condition:  d(m, g*) − u_m − u_g* > T          (conservative: avoids false alarms)
 *   clear condition:  d(m, main) ≤ c · T                  (point estimate: never gets stuck)
 * For a rider already drifted, d(m, main) is measured to the nearest non-drifted main-group
 * member, because single linkage re-links the rider as soon as the gap is ≤ T and would
 * otherwise report 0, collapsing the hysteresis band.
 * A raise needs the condition to hold continuously for `confirmMs`; a clear for
 * `clearConfirmMs`. State transitions for m only run while m's own fix is fresh
 * (age ≤ freshMs); with a stale fix m's timers freeze (neither advance nor reset). After a
 * clear, m cannot be raised again for `reraiseCooldownMs`.
 *
 * Known limitation: straight-line distance under-reads road separation on switchbacks, so it
 * can miss an alert but never produces a false one.
 */
import { haversineM } from "./geo";

export interface DriftParams {
  thresholdM: number;
  clearRatio: number;
  confirmMs: number;
  clearConfirmMs: number;
  freshMs: number;
  maxPosAgeMs: number;
  reraiseCooldownMs: number;
}

export interface DriftPosition {
  lat: number;
  lon: number;
  hAccM: number;
  speedMps: number;
  tsMs: number;
}

export interface DriftMember {
  userId: string;
  joinOrder: number;
  /** ONLINE or STALE (not OFFLINE, not LEFT). */
  connected: boolean;
  pos: DriftPosition | null;
}

export interface DriftTransition {
  userId: string;
  type: "raise" | "clear";
  distanceToGroupM: number;
  thresholdM: number;
  /** Smallest userId of the member's component; shared by every rider split off together. */
  componentId: string;
  componentSize: number;
}

export interface DriftEvaluation {
  /** distanceToGroupM per evaluated member (0 inside the main group); absent = not evaluated. */
  distances: Map<string, number>;
  transitions: DriftTransition[];
}

interface Track {
  drifted: boolean;
  raiseSinceMs: number | null;
  clearSinceMs: number | null;
  lastClearedMs: number | null;
}

export class DriftDetector {
  private readonly tracks = new Map<string, Track>();

  /** Restores a member's drifted flag (e.g. after the Durable Object was evicted). */
  restore(userId: string, drifted: boolean): void {
    this.track(userId).drifted = drifted;
  }

  isDrifted(userId: string): boolean {
    return this.tracks.get(userId)?.drifted ?? false;
  }

  forget(userId: string): void {
    this.tracks.delete(userId);
  }

  evaluate(nowMs: number, members: readonly DriftMember[], leaderUserId: string, params: DriftParams): DriftEvaluation {
    const distances = new Map<string, number>();
    const eligible = members.filter(
      (m): m is DriftMember & { pos: DriftPosition } =>
        m.connected && m.pos !== null && nowMs - m.pos.tsMs <= params.maxPosAgeMs,
    );
    if (eligible.length < 2) return { distances, transitions: [] };

    const n = eligible.length;
    const dist: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]!]!;
        i = parent[i]!;
      }
      return i;
    };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = eligible[i]!.pos;
        const b = eligible[j]!.pos;
        const d = haversineM(a.lat, a.lon, b.lat, b.lon);
        dist[i]![j] = d;
        dist[j]![i] = d;
        if (d <= params.thresholdM) parent[find(i)] = find(j);
      }
    }

    const components = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      const list = components.get(root);
      if (list) list.push(i);
      else components.set(root, [i]);
    }
    const mainRoot = this.pickMainComponent(components, eligible, leaderUserId);
    const mainMembers = components.get(mainRoot)!;
    const componentIdOf = new Map<number, string>();
    for (const [root, indices] of components) {
      componentIdOf.set(root, indices.map((i) => eligible[i]!.userId).sort()[0]!);
    }

    const transitions: DriftTransition[] = [];
    for (let i = 0; i < n; i++) {
      const member = eligible[i]!;
      const root = find(i);
      const inMain = root === mainRoot;
      let distanceToGroupM = 0;
      let nearest = -1;
      if (!inMain) {
        [distanceToGroupM, nearest] = nearestOf(dist[i]!, mainMembers);
      } else if (this.isDrifted(member.userId)) {
        // A drifted rider re-links to the main group as soon as the gap is ≤ T, which would
        // make the distance 0 and defeat the 0.8·T hysteresis. Measure the gap to the
        // non-drifted core of the group instead (amendment A3).
        const anchors = mainMembers.filter((g) => g !== i && !this.isDrifted(eligible[g]!.userId));
        const others = anchors.length > 0 ? anchors : mainMembers.filter((g) => g !== i);
        distanceToGroupM = others.length > 0 ? nearestOf(dist[i]!, others)[0] : 0;
      }
      distances.set(member.userId, distanceToGroupM);

      const ageMs = nowMs - member.pos.tsMs;
      if (ageMs > params.freshMs) continue; // freeze this member's timers on a stale fix

      const raiseCondition =
        !inMain &&
        distanceToGroupM - uncertaintyM(member.pos, nowMs) - uncertaintyM(eligible[nearest]!.pos, nowMs) > params.thresholdM;
      const clearCondition = distanceToGroupM <= params.clearRatio * params.thresholdM;
      const indices = components.get(root)!;
      const transition = this.step(member.userId, nowMs, raiseCondition, clearCondition, params);
      if (transition) {
        transitions.push({
          userId: member.userId,
          type: transition,
          distanceToGroupM: Math.round(distanceToGroupM),
          thresholdM: params.thresholdM,
          componentId: componentIdOf.get(root)!,
          componentSize: indices.length,
        });
      }
    }
    return { distances, transitions };
  }

  private step(
    userId: string,
    nowMs: number,
    raiseCondition: boolean,
    clearCondition: boolean,
    params: DriftParams,
  ): "raise" | "clear" | null {
    const track = this.track(userId);
    if (!track.drifted) {
      track.clearSinceMs = null;
      if (!raiseCondition) {
        track.raiseSinceMs = null;
        return null;
      }
      track.raiseSinceMs ??= nowMs;
      const confirmed = nowMs - track.raiseSinceMs >= params.confirmMs;
      const cooledDown = track.lastClearedMs === null || nowMs - track.lastClearedMs >= params.reraiseCooldownMs;
      if (!confirmed || !cooledDown) return null;
      track.drifted = true;
      track.raiseSinceMs = null;
      return "raise";
    }
    track.raiseSinceMs = null;
    if (!clearCondition) {
      track.clearSinceMs = null;
      return null;
    }
    track.clearSinceMs ??= nowMs;
    if (nowMs - track.clearSinceMs < params.clearConfirmMs) return null;
    track.drifted = false;
    track.clearSinceMs = null;
    track.lastClearedMs = nowMs;
    return "clear";
  }

  private pickMainComponent(
    components: Map<number, number[]>,
    eligible: readonly DriftMember[],
    leaderUserId: string,
  ): number {
    let best: { root: number; size: number; hasLeader: boolean; minJoin: number } | null = null;
    for (const [root, indices] of components) {
      const candidate = {
        root,
        size: indices.length,
        hasLeader: indices.some((i) => eligible[i]!.userId === leaderUserId),
        minJoin: Math.min(...indices.map((i) => eligible[i]!.joinOrder)),
      };
      if (
        best === null ||
        candidate.size > best.size ||
        (candidate.size === best.size && candidate.hasLeader && !best.hasLeader) ||
        (candidate.size === best.size && candidate.hasLeader === best.hasLeader && candidate.minJoin < best.minJoin)
      ) {
        best = candidate;
      }
    }
    return best!.root;
  }

  private track(userId: string): Track {
    let track = this.tracks.get(userId);
    if (!track) {
      track = { drifted: false, raiseSinceMs: null, clearSinceMs: null, lastClearedMs: null };
      this.tracks.set(userId, track);
    }
    return track;
  }
}

function nearestOf(row: readonly number[], candidates: readonly number[]): [number, number] {
  let best = Infinity;
  let index = -1;
  for (const g of candidates) {
    if (row[g]! < best) {
      best = row[g]!;
      index = g;
    }
  }
  return [best, index];
}

/** Upper bound on how far a rider may be from the reported point: u = hAcc + v · age. */
export function uncertaintyM(pos: DriftPosition, nowMs: number): number {
  const ageS = Math.max(0, nowMs - pos.tsMs) / 1000;
  return Math.max(0, pos.hAccM) + Math.max(0, pos.speedMps) * ageS;
}
