import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DriftDetector, uncertaintyM, type DriftTransition } from "../../src/group/drift";
import { PARAMS, members, rng, uid, type RiderState } from "./driftSim";

const LEADER = uid(1);

/** Runs a 1 Hz simulation; `step(t)` returns rider states at second t. */
function simulate(seconds: number, step: (t: number) => RiderState[], noise = 5, params = PARAMS, leader = LEADER) {
  const detector = new DriftDetector();
  const random = rng(42);
  const transitions: Array<DriftTransition & { t: number }> = [];
  for (let t = 0; t <= seconds; t++) {
    const nowMs = 1_000_000 + t * 1000;
    const riders = step(t).map((r) => ({ ...r, fixTsMs: r.fixTsMs === undefined ? undefined : 1_000_000 + r.fixTsMs * 1000 }));
    const result = detector.evaluate(nowMs, members(nowMs, riders, noise, random), leader, params);
    for (const tr of result.transitions) transitions.push({ ...tr, t });
  }
  return { detector, transitions };
}

/** n riders in single file, `gapM` apart, all at speed v from distance `offsetM`. */
function pack(n: number, t: number, v: number, gapM = 100, firstId = 1, offsetM = 0): RiderState[] {
  return Array.from({ length: n }, (_, i) => ({ userId: uid(firstId + i), joinOrder: firstId + i, northM: offsetM + v * t - i * gapM, speedMps: v }));
}

describe("DriftDetector scenarios (research §5)", () => {
  it("(a) an intact pack on a straight road never raises", () => {
    const { transitions } = simulate(900, (t) => pack(10, t, 20));
    expect(transitions).toEqual([]);
  });

  it("(b) a rider held 60 s at a toll plaza (gap ≈ 1.3 km) raises nothing at T = 2 km", () => {
    const { transitions } = simulate(400, (t) => {
      const riders = pack(6, t, 22);
      const tail = riders[5]!;
      // Stopped from t=100 to t=160, then 5 m/s faster than the pack until caught up.
      const lost = Math.max(0, Math.min(t, 160) - 100) * 22 - Math.max(0, t - 160) * 5;
      tail.northM -= Math.max(0, lost);
      tail.speedMps = t >= 100 && t < 160 ? 0 : 27;
      return riders;
    });
    expect(transitions).toEqual([]);
  });

  it("(c) a rider stopped 5 min raises once ~20 s after crossing T and clears ~10 s after returning within 0.8·T", () => {
    const v = 20;
    const { transitions } = simulate(1000, (t) => {
      const riders = pack(8, t, v);
      const tail = riders[7]!;
      const start = 700 * -1; // tail sits 700 m behind the leader
      if (t < 300) {
        tail.northM = start; // stopped at the start line
        tail.speedMps = 0;
      } else {
        // Then rides 10 m/s faster than the pack and closes the gap.
        tail.northM = Math.min(start + (v + 10) * (t - 300), v * t - 700);
        tail.speedMps = v + 10;
      }
      return riders;
    });
    expect(transitions.map((tr) => tr.type)).toEqual(["raise", "clear"]);
    const [raise, clear] = transitions as [DriftTransition & { t: number }, DriftTransition & { t: number }];
    // Gap to the nearest pack rider (the 7th, 600 m behind the leader) grows at 20 m/s from
    // 100 m: d − u_m − u_g > 2000 when d > 2010 → t ≈ 95.5 s; confirm 20 s → ≈ 115.5 s.
    expect(raise.userId).toBe(uid(8));
    expect(raise.t).toBeGreaterThanOrEqual(113);
    expect(raise.t).toBeLessThanOrEqual(119);
    expect(raise.thresholdM).toBe(2000);
    // Gap at t=300 is 6100 m and shrinks 10 m/s; ≤ 1600 m at t = 750; clear 10 s later.
    // (Single linkage already re-links the rider at 2000 m, t = 710: the clear must still wait
    // for 0.8·T, which is the hysteresis band.)
    expect(clear.t).toBeGreaterThanOrEqual(758);
    expect(clear.t).toBeLessThanOrEqual(763);
  });

  it("(d) a rider oscillating ±450 m around T raises at most once per 70 s (clear confirm + cooldown)", () => {
    const { transitions } = simulate(1200, (t) => {
      const riders = pack(4, t, 20);
      const tail = riders[3]!;
      tail.northM = riders[2]!.northM - (2000 + 450 * Math.sin((2 * Math.PI * t) / 60));
      return riders;
    });
    const raises = transitions.filter((tr) => tr.type === "raise");
    expect(raises.length).toBeGreaterThan(0);
    expect(raises.length).toBeLessThanOrEqual(Math.floor(1200 / 70) + 1);
    for (let i = 1; i < raises.length; i++) expect(raises[i]!.t - raises[i - 1]!.t).toBeGreaterThanOrEqual(70);
  });

  it("(e) a stale fix (tunnel) freezes the timers: no raise and no clear from stale data", () => {
    const detector = new DriftDetector();
    const t0 = 5_000_000;
    // The tail's last fix (t0) is 1.9 km behind; the pack moves on for 50 s without a new fix.
    for (let s = 0; s <= 50; s++) {
      const now = t0 + s * 1000;
      const riders: RiderState[] = [
        ...pack(3, s, 20, 100, 1, 0),
        { userId: uid(9), joinOrder: 9, northM: -1700, speedMps: 20, fixTsMs: t0 },
      ];
      const result = detector.evaluate(now, members(now, riders, 0), LEADER, PARAMS);
      expect(result.transitions).toEqual([]);
    }
    // Drifted rider whose fixes stop while the group comes back to the stale point: no clear.
    detector.restore(uid(9), true);
    for (let s = 0; s <= 30; s++) {
      const now = t0 + 100_000 + s * 1000;
      const riders: RiderState[] = [
        { userId: uid(1), joinOrder: 1, northM: 0, speedMps: 0 },
        { userId: uid(2), joinOrder: 2, northM: 50, speedMps: 0 },
        { userId: uid(9), joinOrder: 9, northM: 10, speedMps: 0, fixTsMs: t0 + 70_000 },
      ];
      expect(detector.evaluate(now, members(now, riders, 0), LEADER, PARAMS).transitions).toEqual([]);
    }
    expect(detector.isDrifted(uid(9))).toBe(true);
  });

  it("(e') time spent on a stale fix or offline never counts towards the 20 s confirm", () => {
    const group = (): RiderState[] => pack(3, 0, 0, 100, 1, 0);
    const far = (fixS: number, t0: number, connected = true): RiderState => ({
      userId: uid(9), joinOrder: 9, northM: -5000, speedMps: 0, fixTsMs: t0 + fixS * 1000, connected,
    });
    const run = (detector: DriftDetector, t0: number, s: number, tail: RiderState) =>
      detector.evaluate(t0 + s * 1000, members(t0 + s * 1000, [...group(), tail], 0), LEADER, PARAMS).transitions;

    // Tunnel: fresh fixes at s = 0..2, then none until s = 78. The s = 2 fix stays fresh
    // (age ≤ 15 s) until s = 17, so the condition is observed for 17 s; s = 18..77 are frozen.
    const tunnel = new DriftDetector();
    const t0 = 7_000_000;
    const raised: number[] = [];
    for (let s = 0; s <= 100; s++) {
      const fixS = s <= 2 ? s : s < 78 ? 2 : s;
      if (run(tunnel, t0, s, far(fixS, t0)).some((t) => t.type === "raise")) raised.push(s);
    }
    // 17 s held before the tunnel; the first fresh evaluation after it adds nothing, then
    // 3 more seconds are needed (an absolute "since" timestamp would have raised at s = 78).
    expect(raised).toEqual([81]);

    // Offline: 5 s held, then 10 min disconnected (evaluated every 10 s), then back far away.
    const offline = new DriftDetector();
    const t1 = 9_000_000;
    for (let s = 0; s <= 5; s++) expect(run(offline, t1, s, far(s, t1))).toEqual([]);
    for (let s = 6; s <= 600; s += 10) expect(run(offline, t1, s, far(5, t1, false))).toEqual([]);
    const raises: number[] = [];
    for (let s = 601; s <= 640; s++) if (run(offline, t1, s, far(s, t1)).some((t) => t.type === "raise")) raises.push(s);
    expect(raises).toEqual([601 + 15]);
  });

  it("(f) an 8/7 split raises 7 alerts that share one componentId", () => {
    const { transitions } = simulate(200, (t) => {
      const front = pack(8, t, 25, 100, 1);
      const back = pack(7, t, 15, 100, 9, -900);
      return [...front, ...back];
    });
    const raises = transitions.filter((tr) => tr.type === "raise");
    expect(raises.map((r) => r.userId).sort()).toEqual(Array.from({ length: 7 }, (_, i) => uid(9 + i)));
    expect(new Set(raises.map((r) => r.componentId))).toEqual(new Set([uid(9)]));
    expect(raises.every((r) => r.componentSize === 7)).toBe(true);
  });

  // Regression (audit): the main group used to be "largest component" on every tick, so when 2
  // riders of an 8/7 split lost their socket the drifted pack of 7 became the main group: the
  // stragglers were cleared against each other while 3 km behind and the leader's pack raised.
  it("(f') riders of the main group losing their socket never flips the main group", () => {
    for (const lost of [2, 3, 5]) {
      const { transitions } = simulate(600, (t) => {
        const offline = (t >= 100 && t < 200) || (t >= 300 && t < 400);
        const front = pack(8, t, 20, 100, 1).map((r, i) => ({ ...r, connected: !(offline && i >= 8 - lost) }));
        const back = pack(7, t, 20, 100, 9, -3000);
        return [...front, ...back];
      });
      expect(transitions.filter((tr) => tr.type === "clear")).toEqual([]);
      const raises = transitions.filter((tr) => tr.type === "raise");
      expect(raises.map((r) => r.userId).sort()).toEqual(Array.from({ length: 7 }, (_, i) => uid(9 + i)));
      expect(raises.every((r) => r.t <= 25)).toBe(true);
    }
  });

  it("(f'') a drifted pack is never cleared against itself while the main group is unreachable", () => {
    const { detector, transitions } = simulate(400, (t) => {
      // The whole front group is offline from t = 60 to t = 300 (a long dead zone).
      const front = pack(8, t, 20, 100, 1).map((r) => ({ ...r, connected: t < 60 || t >= 300 }));
      return [...front, ...pack(7, t, 20, 100, 9, -3000)];
    });
    expect(transitions.filter((tr) => tr.type === "clear")).toEqual([]);
    expect(transitions.filter((tr) => tr.type === "raise").map((r) => r.userId).sort()).toEqual(
      Array.from({ length: 7 }, (_, i) => uid(9 + i)),
    );
    for (let i = 9; i <= 15; i++) expect(detector.isDrifted(uid(i))).toBe(true);
  });

  it("(f''') a real merge after a split still clears the stragglers", () => {
    const { transitions } = simulate(700, (t) => {
      const front = pack(8, t, 20, 100, 1);
      // The back pack sits 3 km behind until t = 200, then closes at +10 m/s until it is 100 m behind.
      const lag = Math.max(800, 3000 - Math.max(0, t - 200) * 10);
      const back = pack(7, t, 20, 100, 9, -lag);
      return [...front, ...back];
    });
    const types = (id: number) => transitions.filter((tr) => tr.userId === uid(id)).map((tr) => tr.type);
    for (let i = 9; i <= 15; i++) expect(types(i)).toEqual(["raise", "clear"]);
    for (let i = 1; i <= 8; i++) expect(types(i)).toEqual([]);
  });

  it("(g) a leader alone far ahead becomes the subject", () => {
    const { transitions } = simulate(120, () => [
      { userId: uid(1), joinOrder: 1, northM: 5000, speedMps: 0 },
      ...pack(4, 0, 0, 100, 2),
    ]);
    expect(transitions.filter((t) => t.type === "raise").map((t) => t.userId)).toEqual([uid(1)]);
  });

  it("(h) with two riders the tie goes to the leader's side", () => {
    const { transitions } = simulate(60, () => [
      { userId: uid(2), joinOrder: 2, northM: 0, speedMps: 0 },
      { userId: uid(1), joinOrder: 1, northM: 3000, speedMps: 0 },
    ]);
    expect(transitions.map((t) => t.userId)).toEqual([uid(2)]);
  });

  it("(h') without the leader present, the tie goes to the lowest joinOrder", () => {
    const { transitions } = simulate(60, () => [
      { userId: uid(3), joinOrder: 3, northM: 0, speedMps: 0 },
      { userId: uid(2), joinOrder: 2, northM: 3000, speedMps: 0 },
    ]);
    expect(transitions.map((t) => t.userId)).toEqual([uid(3)]);
  });

  it("(i) members that are not passed in (LEFT) are never evaluated", () => {
    const { transitions } = simulate(60, () => [
      { userId: uid(1), joinOrder: 1, northM: 0, speedMps: 0 },
      { userId: uid(2), joinOrder: 2, northM: 30, speedMps: 0 },
    ]);
    expect(transitions).toEqual([]);
  });

  it("(j) a drifted member who goes offline stays drifted", () => {
    const detector = new DriftDetector();
    detector.restore(uid(3), true);
    for (let s = 0; s < 60; s++) {
      const now = 1_000_000 + s * 1000;
      const riders: RiderState[] = [...pack(2, 0, 0), { userId: uid(3), joinOrder: 3, northM: 0, speedMps: 0, connected: false }];
      expect(detector.evaluate(now, members(now, riders), LEADER, PARAMS).transitions).toEqual([]);
    }
    expect(detector.isDrifted(uid(3))).toBe(true);
  });

  it("(k) a 150 m accuracy fix just past the threshold does not raise", () => {
    const { transitions } = simulate(120, () => [
      ...pack(3, 0, 0),
      { userId: uid(9), joinOrder: 9, northM: -200 - 2100, speedMps: 0, hAccM: 150 },
    ]);
    expect(transitions).toEqual([]);
  });

  it("keeps a re-linked drifted pack drifted until the gap to the non-drifted group is ≤ 0.8·T", () => {
    const detector = new DriftDetector();
    const out: Array<{ type: string; userId: string; s: number }> = [];
    // 4 riders in front, 3 behind; the back pack is drifted, then closes to 1.9 km (re-linked,
    // inside T but outside 0.8·T) and stays there, then closes to 1.5 km.
    for (const id of [5, 6, 7]) detector.restore(uid(id), true);
    for (let s = 0; s < 120; s++) {
      const now = 1_000_000 + s * 1000;
      const gap = s < 60 ? 1900 : 1500;
      const riders: RiderState[] = [...pack(4, 0, 0, 100, 1), ...pack(3, 0, 0, 100, 5, -300 - gap)];
      for (const tr of detector.evaluate(now, members(now, riders), LEADER, PARAMS).transitions) out.push({ type: tr.type, userId: tr.userId, s });
    }
    // Nothing clears while the pack sits at 1.9 km (re-linked, but outside 0.8·T). Riders 5
    // and 6 are within 1.6 km of the front group from s = 60 and clear at 70; rider 7 is
    // 1.7 km from the front but 200 m behind them, so it clears 10 s after they rejoin.
    expect(out).toEqual([
      { type: "clear", userId: uid(5), s: 70 },
      { type: "clear", userId: uid(6), s: 70 },
      { type: "clear", userId: uid(7), s: 80 },
    ]);
  });

  it("re-raise waits for the 60 s cooldown after a clear", () => {
    const detector = new DriftDetector();
    const out: Array<{ type: string; s: number }> = [];
    const far = (s: number) => s < 40 || (s >= 60 && s < 200);
    for (let s = 0; s < 200; s++) {
      const now = 1_000_000 + s * 1000;
      const riders: RiderState[] = [...pack(2, 0, 0), { userId: uid(5), joinOrder: 5, northM: far(s) ? -3000 : -50, speedMps: 0 }];
      for (const tr of detector.evaluate(now, members(now, riders), LEADER, PARAMS).transitions) out.push({ type: tr.type, s });
    }
    // raise at 20 s; back at 40 → clear at 50; far again from 60, but cooldown holds until 110.
    expect(out).toEqual([
      { type: "raise", s: 20 },
      { type: "clear", s: 50 },
      { type: "raise", s: 110 },
    ]);
  });

  it("skips evaluation (and freezes timers) with fewer than 2 eligible members", () => {
    const detector = new DriftDetector();
    const now = 1_000_000;
    const result = detector.evaluate(now, members(now, [{ userId: uid(1), joinOrder: 1, northM: 0, speedMps: 0 }]), LEADER, PARAMS);
    expect(result.distances.size).toBe(0);
    expect(result.transitions).toEqual([]);
  });

  it("ignores positions older than 60 s and reports distances only for evaluated members", () => {
    const detector = new DriftDetector();
    const now = 1_000_000;
    const riders: RiderState[] = [...pack(2, 0, 0), { userId: uid(3), joinOrder: 3, northM: -5000, speedMps: 0, fixTsMs: now - 61_000 }];
    const result = detector.evaluate(now, members(now, riders), LEADER, PARAMS);
    expect(result.distances.has(uid(3))).toBe(false);
    expect(result.distances.get(uid(1))).toBe(0);
  });

  it("computes uncertainty as hAcc + speed × fix age", () => {
    expect(uncertaintyM({ lat: 0, lon: 0, hAccM: 8, speedMps: 20, tsMs: 0 }, 3000)).toBe(68);
    expect(uncertaintyM({ lat: 0, lon: 0, hAccM: 8, speedMps: 20, tsMs: 5000 }, 3000)).toBe(8);
  });
});

describe("DriftDetector property", () => {
  it("never raises a member more than ⌊elapsed / (clearConfirm + cooldown)⌋ + 1 times", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 4000 }), { minLength: 30, maxLength: 400 }), fc.integer({ min: 1, max: 5 }), (gaps, hold) => {
        const detector = new DriftDetector();
        let raises = 0;
        const seconds = gaps.length * hold;
        for (let s = 0; s < seconds; s++) {
          const now = 1_000_000 + s * 1000;
          const gap = gaps[Math.floor(s / hold)]!;
          const riders: RiderState[] = [...pack(2, 0, 0), { userId: uid(7), joinOrder: 7, northM: -100 - gap, speedMps: 0 }];
          raises += detector.evaluate(now, members(now, riders), LEADER, PARAMS).transitions.filter((t) => t.type === "raise").length;
        }
        const bound = Math.floor(seconds / ((PARAMS.clearConfirmMs + PARAMS.reraiseCooldownMs) / 1000)) + 1;
        return raises <= bound;
      }),
      { numRuns: 300 },
    );
  });
});
