package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.InsightKey
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEval.Companion.deg
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Riding-style analysis on long simulated rides (fatigue, research §6.4) and the symmetry properties of the whole
 * pipeline (research §12.1): mirrored roads mirror every signed output, and the phone's orientation in the pocket
 * does not matter.
 */
class StyleScenarioTest {
    private val corners = 160
    private val degradeFrom = corners * 2 / 3

    @Test
    fun lateRideDegradationIsDetectedAsFatigue() {
        val route = Scenarios.twisty(31, corners, degradeFrom = degradeFrom)
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 31)
        val fatigue = run.result.style.fatigue
        assertTrue(run.result.summary.durations.movingTimeS >= 3600, "fatigue needs ≥ 1 h of moving time")
        assertTrue(fatigue.evaluated)
        assertTrue(fatigue.detected, "fatigue not detected: $fatigue")
        assertTrue((fatigue.smoothnessDeltaPct ?: 0.0) <= -10.0, "$fatigue")
        // The rider turns abrupt from corner `degradeFrom` on; the change point must be found within ±15 min.
        val degradationStart = route.corners[degradeFrom + degradeFrom / 5].entryS
        val onset = assertNotNull(fatigue.onsetOffsetS)
        assertTrue(abs(onset - degradationStart) <= 15 * 60, "onset $onset s vs degradation at ≈ $degradationStart s")
        assertTrue(run.result.style.insights.any { it.key == InsightKey.FATIGUE_LATE_RIDE })
    }

    @Test
    fun steadyRiderIsNotFlaggedAsFatigued() {
        val run = SimHarness.run(Scenarios.twisty(31, corners), SimOptions(placement = SimPlacement.MOUNTED), 31)
        val fatigue = run.result.style.fatigue
        assertTrue(fatigue.evaluated)
        assertFalse(fatigue.detected, "false fatigue: $fatigue")
        assertTrue(run.result.style.insights.none { it.key == InsightKey.FATIGUE_LATE_RIDE })
    }

    @Test
    fun aMirroredRoadMirrorsEverySignedOutput() {
        val options = SimOptions(placement = SimPlacement.MOUNTED)
        val a = SimHarness.run(Scenarios.twisty(17, 20), options, 17)
        val b = SimHarness.run(Scenarios.twisty(17, 20, mirror = true), options, 17)
        assertEquals(a.result.corners.size, b.result.corners.size)
        for ((ca, cb) in a.result.corners.zip(b.result.corners)) {
            assertTrue(ca.direction != cb.direction, "corner ${ca.index} direction must flip")
            assertTrue(abs(ca.headingChangeRad + cb.headingChangeRad) <= 0.1, "heading change ${ca.headingChangeRad} vs ${cb.headingChangeRad}")
            assertTrue(abs((ca.maxLeanRad.value ?: 0.0) - (cb.maxLeanRad.value ?: 0.0)) <= 0.035, "max lean of corner ${ca.index}")
        }
        val la = a.result.summary.lean
        val lb = b.result.summary.lean
        assertTrue(abs(deg(la.maxLeftRad.value!! - lb.maxRightRad.value!!)) <= 2.0)
        assertTrue(abs(deg(la.maxRightRad.value!! - lb.maxLeftRad.value!!)) <= 2.0)
        assertEquals(a.result.summary.corners.leftCount, b.result.summary.corners.rightCount)
        assertEquals(a.result.corners.count { it.direction == TurnDirection.RIGHT }, b.result.corners.count { it.direction == TurnDirection.LEFT })
    }

    @Test
    fun phoneOrientationInThePocketDoesNotMatter() {
        val route = Scenarios.twisty(23, 15)
        val orientations = listOf(
            Quaternion.fromEuler(0.3, 1.2, -0.4),
            Quaternion.fromEuler(-2.1, -0.2, 2.6),
            Quaternion.fromAxisAngle(Vec3(1.0, 1.0, 0.0), 2.5),
        )
        val runs = orientations.map { q ->
            SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH, bodyMotion = false, phoneOrientation = q), 23)
        }
        val ref = runs.first().result
        for (r in runs.drop(1).map { it.result }) {
            assertEquals(ref.corners.size, r.corners.size)
            assertEquals(ref.corners.map { it.direction }, r.corners.map { it.direction })
            assertTrue(abs(r.summary.distanceM.value!! / ref.summary.distanceM.value!! - 1) <= 0.002)
            assertTrue(abs(r.summary.speed.maxMps.value!! - ref.summary.speed.maxMps.value!!) <= 0.3)
            assertTrue(abs(deg(r.summary.lean.maxLeftRad.value!! - ref.summary.lean.maxLeftRad.value!!)) <= 1.5)
            assertTrue(abs(deg(r.summary.lean.maxRightRad.value!! - ref.summary.lean.maxRightRad.value!!)) <= 1.5)
        }
        for (run in runs) assertTrue(deg(SimEval(run).steadyLeanOffline(fromS = 60.0).rms) <= 2.0)
    }
}
