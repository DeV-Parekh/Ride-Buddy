package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.sim.CornerValueErrors
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEval.Companion.deg
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRuns
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * End-to-end accuracy on a simulated twisty road (30 corners of 18–140 m radius, braking before turn-in, trail and
 * mid-corner braking, S-bends, lane changes; research §12.2) for the three placements the app is designed for, three
 * seeds each. Every seed draws its own sensor imperfections (research §11), GNSS lag, phone orientation and rider
 * motion. Tolerances are the research-note targets; where a placement cannot meet one, the bound is stated.
 */
class TwistyRoadAccuracyTest {
    private val seeds = listOf(1L, 2L, 3L)
    private val placements = listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET)

    private fun forAll(block: (SimPlacement, Long, SimEval) -> Unit) {
        for (p in placements) for (s in seeds) block(p, s, SimEval(SimRuns.twisty(p, s)))
    }

    @Test
    fun everyCornerIsFoundAndLaneChangesAreNot() = forAll { p, s, ev ->
        val c = ev.corners()
        assertTrue(c.missed.isEmpty(), "$p/$s missed corners ${c.missed}")
        assertTrue(c.extra.isEmpty(), "$p/$s extra corners ${c.extra.map { "${it.entry.offsetS}..${it.exit.offsetS}" }}")
        assertEquals(36, c.matches.size, "$p/$s 30 programmed corners + 6 S-bend halves")
    }

    @Test
    fun cornerTimingWithinHalfASecond() = forAll { p, s, ev ->
        val m = ev.corners().matches
        val entry = SimEval.rms(m.map { it.entryErrS })
        val exit = SimEval.rms(m.map { it.exitErrS })
        assertTrue(entry <= 0.5, "$p/$s entry timing RMS $entry s")
        assertTrue(exit <= 0.5, "$p/$s exit timing RMS $exit s")
        // On a constant-radius arc every point has the minimum radius: the apex must lie on that arc.
        val onArc = m.count { it.apexOnArc() }.toDouble() / m.size
        assertTrue(onArc >= 0.95, "$p/$s apex on the constant-radius arc for ${onArc * 100}% of corners")
    }

    @Test
    fun brakingPatternsAreClassifiedCorrectly() {
        for (p in placements) {
            var ok = 0
            var total = 0
            for (s in seeds) {
                val m = SimEval(SimRuns.twisty(p, s)).corners().matches.filter { it.truth.expectedPattern != null }
                total += m.size
                ok += m.count { it.patternOk }
            }
            assertTrue(ok >= 0.95 * total, "$p braking pattern correct for $ok of $total corners")
        }
    }

    @Test
    fun leanInSteadyCornersMeetsTheTargets() = forAll { p, s, ev ->
        val stats = ev.steadyLeanOffline(fromS = 60.0)
        val run = SimRuns.twisty(p, s)
        val limitDeg = when (p) {
            SimPlacement.MOUNTED -> 1.0 // ATTITUDE (chassis roll) on a rigid mount
            SimPlacement.THIGH -> 2.0 // research target for KINEMATIC lean
            else -> 3.0 // jacket: torso pitch and head checks leak into the yaw rate (documented in README)
        }
        assertTrue(deg(stats.rms) <= limitDeg, "$p/$s lean RMS ${deg(stats.rms)}° > $limitDeg°: $stats")
        assertTrue(abs(deg(stats.bias)) <= 1.0, "$p/$s lean bias ${deg(stats.bias)}°")
        val expectedMethod = if (p == SimPlacement.MOUNTED) LeanMethod.ATTITUDE else LeanMethod.KINEMATIC
        assertEquals(expectedMethod, run.result.summary.lean.method, "$p/$s lean method")
    }

    @Test
    fun leanOverAllMovingTicksIsReported() = forAll { p, s, ev ->
        // The steady-corner figures above exclude roll-in, roll-out and straights; this bounds the error everywhere
        // the bike moves at ≥ 6 m/s (README §4.1 quotes both).
        val stats = ev.movingLeanOffline(fromS = 60.0)
        val limitDeg = when (p) {
            SimPlacement.MOUNTED -> 1.0
            SimPlacement.THIGH -> 3.0
            else -> 3.5
        }
        println("TWISTY moving-lean $p/$s rms=${deg(stats.rms)}° bias=${deg(stats.bias)}°")
        assertTrue(deg(stats.rms) <= limitDeg, "$p/$s all-moving lean RMS ${deg(stats.rms)}° > $limitDeg°: $stats")
        assertTrue(stats.within2Sd >= 0.9, "$p/$s all-moving lean |error| ≤ 2 sd for only ${stats.within2Sd}: $stats")
    }

    @Test
    fun perCornerValuesAreUnbiasedAndHonest() {
        for (p in placements) {
            val all = CornerValueErrors()
            for (s in seeds) all.addAll(SimEval(SimRuns.twisty(p, s)).cornerValues())
            val leanLimitDeg = when (p) {
                SimPlacement.MOUNTED -> 1.0
                SimPlacement.THIGH -> 2.0
                else -> 3.0
            }
            val apexBias = deg(all.apexLean.average())
            val maxBias = deg(all.maxLean.average())
            println(
                "TWISTY corners $p apexLean bias=$apexBias° rms=${deg(SimEval.rms(all.apexLean))}° " +
                    "maxLean bias=$maxBias° rms=${deg(SimEval.rms(all.maxLean))}° apexSpeed rms=${SimEval.rms(all.apexSpeed)} " +
                    "radius rms=${SimEval.rms(all.radiusRel)}",
            )
            // Selecting the apex or the maximum on noisy lean biased these upward by ≈ 3° in a pocket (audit finding).
            assertTrue(abs(apexBias) <= 1.0, "$p apex lean bias $apexBias°")
            assertTrue(abs(maxBias) <= 1.0, "$p max lean bias $maxBias°")
            assertTrue(deg(SimEval.rms(all.apexLean)) <= leanLimitDeg, "$p apex lean RMS ${deg(SimEval.rms(all.apexLean))}°")
            assertTrue(deg(SimEval.rms(all.maxLean)) <= leanLimitDeg, "$p max lean RMS ${deg(SimEval.rms(all.maxLean))}°")
            val apexOut = all.outside2Sd(all.apexLean, all.apexLeanSd)
            val maxOut = all.outside2Sd(all.maxLean, all.maxLeanSd)
            assertTrue(apexOut <= 0.08, "$p apex lean beyond 2 sd for ${apexOut * 100}% of corners")
            assertTrue(maxOut <= 0.08, "$p max lean beyond 2 sd for ${maxOut * 100}% of corners")
            assertTrue(SimEval.rms(all.apexSpeed) <= 0.3, "$p apex speed RMS ${SimEval.rms(all.apexSpeed)} m/s")
            assertTrue(SimEval.rms(all.radiusRel) <= 0.10, "$p apex radius relative RMS ${SimEval.rms(all.radiusRel)}")
            val radiusIn = all.radiusWithin2Sd.count { it }.toDouble() / all.radiusWithin2Sd.size
            assertTrue(radiusIn >= 0.9, "$p apex radius within 2 sd for only ${radiusIn * 100}% of corners")
        }
    }

    @Test
    fun leanUncertaintyIsHonest() = forAll { p, s, ev ->
        // With an honest sd right at the HIGH limit (2°), 4.6 % of Gaussian errors exceed 4°. Live lean also lags
        // roll transients slightly (it is causal), so its bound is looser than the post-ride one.
        for ((stats, maxViolations) in listOf(ev.steadyLeanOffline(fromS = 60.0) to 0.05, ev.steadyLeanLive(fromS = 60.0) to 0.08)) {
            assertTrue(stats.within2Sd >= 0.9, "$p/$s lean |error| ≤ 2 sd for only ${stats.within2Sd}: $stats")
            assertTrue(stats.highViolations <= maxViolations, "$p/$s HIGH-confidence lean errors beyond 4°: $stats")
        }
    }

    @Test
    fun speedIsAccurateAndItsUncertaintyHonest() = forAll { p, s, ev ->
        val off = ev.speedOffline()
        val live = ev.speedLive()
        assertTrue(off.rms <= 0.25, "$p/$s post-ride speed RMS ${off.rms} m/s")
        assertTrue(live.rms <= if (p == SimPlacement.MOUNTED) 0.3 else 0.55, "$p/$s live speed RMS ${live.rms} m/s")
        for (st in listOf(off, live)) {
            assertTrue(st.within2Sd >= 0.9, "$p/$s speed |error| ≤ 2 sd for only ${st.within2Sd}: $st")
            assertTrue(st.highViolations <= 0.06, "$p/$s HIGH-confidence speed errors beyond 0.6 m/s: $st")
        }
    }

    @Test
    fun distanceWithinOnePercentAtHighConfidence() = forAll { p, s, ev ->
        val run = SimRuns.twisty(p, s)
        assertTrue(abs(ev.distanceRelError()) <= 0.01, "$p/$s distance error ${ev.distanceRelError() * 100}%")
        assertEquals(Confidence.HIGH, run.result.summary.distanceM.confidence, "$p/$s distance confidence")
    }

    @Test
    fun longitudinalAccelerationTracksTruth() = forAll { p, s, ev ->
        val st = ev.longAccelOffline(fromS = 60.0)
        assertTrue(st.rms <= if (p == SimPlacement.MOUNTED) 0.2 else 0.4, "$p/$s longitudinal accel RMS ${st.rms}: $st")
        assertTrue(st.within2Sd >= 0.85, "$p/$s longitudinal accel sd calibration: $st")
    }

    @Test
    fun attitudeFilterAvoidsTheCoordinatedTurnTrap() = forAll { p, s, ev ->
        // A filter that slaved to the bike frame would be off by up to the lean angle (≈ 25–35° here). Brief
        // excursions happen when an IMU delivery gap hides a roll-in; the filter's sd grows with them.
        val tilt = ev.tiltError(fromS = 20.0)
        assertTrue(deg(tilt.rms) <= 2.5, "$p/$s tilt RMS ${deg(tilt.rms)}°")
        assertTrue(tilt.tailShare <= 0.01, "$p/$s tilt error > 6° for ${tilt.tailShare * 100}% of the time")
    }

    @Test
    fun placementIsRecognised() = forAll { p, s, _ ->
        val summary = SimRuns.twisty(p, s).result.summary.placement
        val expected = if (p == SimPlacement.MOUNTED) Placement.MOUNTED else Placement.BODY
        assertEquals(expected, summary.dominant, "$p/$s dominant placement: $summary")
        assertEquals(0, summary.changes, "$p/$s spurious placement changes: $summary")
    }

    @Test
    fun noCrashIsReportedOnANormalRide() = forAll { p, s, _ ->
        val run = SimRuns.twisty(p, s)
        assertEquals(0, run.result.summary.events.crashCandidates, "$p/$s")
        assertTrue(run.live.none { it.crashCandidate }, "$p/$s live crash flag")
    }
}
