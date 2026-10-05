/**
 * Drift-from-group detection (CONTRACTS §7.5 "Drift", with amendment A3).
 *
 * Group model: single-linkage clustering. Two riders are linked when their great-circle
 * distance is ≤ T (the drift threshold); the connected components are the "packs". This is
 * the gap-based notion of a convoy (Jeung et al., VLDB 2008): a strung-out but unbroken pack
 * stays one group, while one large gap splits it.
 *
 * Main group (CONTRACTS §7.5 rule 2 with amendment A8): the component holding the most
 * eligible members that are NOT currently drifted; ties go to the larger component, then the
 * leader's, then the lowest joinOrder. With nobody drifted this is exactly "the largest
 * component". Counting non-drifted members makes the choice sticky: a drifted pack never
 * becomes the main group just because riders of the real group briefly drop out of
 * eligibility (socket loss in a tunnel, a cell handover), which would otherwise clear the
 * stragglers while they are still kilometres behind and raise DRIFT on the real group.
 *
 * Uncertainty-aware hysteresis, per member m outside the main group with nearest main-group
 * member g*:
 *   uᵢ = hAccMᵢ + speedMpsᵢ · ageᵢ      (how far rider i may be from its reported point)
 *   raise condition:  d(m, g*) − u_m − u_g* > T          (conservative: avoids false alarms)
 *   clear condition:  d(m, main) ≤ c · T                  (point estimate: never gets stuck)
 * For a rider already drifted, d(m, main) is measured to the nearest non-drifted main-group
 * member, because single linkage re-links the rider as soon as the gap is ≤ T and would
 * otherwise report 0, collapsing the hysteresis band. When the main group has no non-drifted
 * eligible member at all (the real group is out of reach), a drifted rider's timers freeze:
 * drifted riders are never cleared against each other.
 * A raise needs the condition to hold continuously for `confirmMs`; a clear for
 * `clearConfirmMs`. Those timers accumulate only the time between evaluations in which m's
 * own fix is fresh (age ≤ freshMs). While m's fix is stale, or m is not evaluated at all
 * (offline, or fewer than 2 eligible riders), the timers freeze: they neither advance nor
 * reset, so time spent in a tunnel never counts towards confirming a raise or a clear.
 * After a clear, m cannot be raised again for `reraiseCooldownMs`.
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
  /** How long the raise condition has held on fresh fixes; null while it does not hold. */
  raiseHeldMs: number | null;
  /** How long the clear condition has held on fresh fixes; null while it does not hold. */
  clearHeldMs: number | null;
  /** Time of the previous fresh evaluation; null after a frozen one (nothing to add yet). */
  lastEvalMs: number | null;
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
    if (eligible.length < 2) {
      this.freezeAll(new Set());
      return { distances, transitions: [] };
    }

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
    const stepped = new Set<string>();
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
        // non-drifted core of the group instead (amendment A3). Without such a core there is
        // nothing trustworthy to measure against: freeze (amendment A8).
        const anchors = mainMembers.filter((g) => g !== i && !this.isDrifted(eligible[g]!.userId));
        if (anchors.length === 0) continue;
        distanceToGroupM = nearestOf(dist[i]!, anchors)[0];
      }
      distances.set(member.userId, distanceToGroupM);

      const ageMs = nowMs - member.pos.tsMs;
      if (ageMs > params.freshMs) continue; // stale fix: timers freeze (see freezeAll below)
      stepped.add(member.userId);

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
    this.freezeAll(stepped);
    return { distances, transitions };
  }

  /**
   * Members not stepped in this evaluation keep their held times but lose their reference
   * time, so neither the frozen interval nor the gap up to the next fresh evaluation is
   * counted: the condition was not observed on a fresh fix during that time.
   */
  private freezeAll(stepped: ReadonlySet<string>): void {
    for (const [userId, track] of this.tracks) {
      if (!stepped.has(userId)) track.lastEvalMs = null;
    }
  }

  private step(
    userId: string,
    nowMs: number,
    raiseCondition: boolean,
    clearCondition: boolean,
    params: DriftParams,
  ): "raise" | "clear" | null {
    const track = this.track(userId);
    // Time since the previous fresh evaluation of this member (0 right after a freeze).
    const dtMs = track.lastEvalMs === null ? 0 : Math.max(0, nowMs - track.lastEvalMs);
    track.lastEvalMs = nowMs;
    if (!track.drifted) {
      track.clearHeldMs = null;
      if (!raiseCondition) {
        track.raiseHeldMs = null;
        return null;
      }
      track.raiseHeldMs = track.raiseHeldMs === null ? 0 : track.raiseHeldMs + dtMs;
      const confirmed = track.raiseHeldMs >= params.confirmMs;
      const cooledDown = track.lastClearedMs === null || nowMs - track.lastClearedMs >= params.reraiseCooldownMs;
      if (!confirmed || !cooledDown) return null;
      track.drifted = true;
      track.raiseHeldMs = null;
      return "raise";
    }
    track.raiseHeldMs = null;
    if (!clearCondition) {
      track.clearHeldMs = null;
      return null;
    }
    track.clearHeldMs = track.clearHeldMs === null ? 0 : track.clearHeldMs + dtMs;
    if (track.clearHeldMs < params.clearConfirmMs) return null;
    track.drifted = false;
    track.clearHeldMs = null;
    track.lastClearedMs = nowMs;
    return "clear";
  }

  private pickMainComponent(
    components: Map<number, number[]>,
    eligible: readonly DriftMember[],
    leaderUserId: string,
  ): number {
    let best: { root: number; nonDrifted: number; size: number; hasLeader: boolean; minJoin: number } | null = null;
    for (const [root, indices] of components) {
      const candidate = {
        root,
        nonDrifted: indices.filter((i) => !this.isDrifted(eligible[i]!.userId)).length,
        size: indices.length,
        hasLeader: indices.some((i) => eligible[i]!.userId === leaderUserId),
        minJoin: Math.min(...indices.map((i) => eligible[i]!.joinOrder)),
      };
      if (best === null || compareMainCandidates(candidate, best) < 0) best = candidate;
    }
    return best!.root;
  }

  private track(userId: string): Track {
    let track = this.tracks.get(userId);
    if (!track) {
      track = { drifted: false, raiseHeldMs: null, clearHeldMs: null, lastEvalMs: null, lastClearedMs: null };
      this.tracks.set(userId, track);
    }
    return track;
  }
}

/** Negative when `a` should be the main group rather than `b` (amendment A8 ordering). */
function compareMainCandidates(
  a: { nonDrifted: number; size: number; hasLeader: boolean; minJoin: number },
  b: { nonDrifted: number; size: number; hasLeader: boolean; minJoin: number },
): number {
  if (a.nonDrifted !== b.nonDrifted) return b.nonDrifted - a.nonDrifted;
  if (a.size !== b.size) return b.size - a.size;
  if (a.hasLeader !== b.hasLeader) return a.hasLeader ? -1 : 1;
  return a.minJoin - b.minJoin;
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
