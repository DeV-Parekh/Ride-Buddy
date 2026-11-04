package app.ridebuddy.core.scenario

import app.ridebuddy.core.estimation.LeanModel
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.sim.Route
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEval.Companion.deg
import app.ridebuddy.core.sim.SimEventType
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRun
import app.ridebuddy.core.math.DeterministicRandom
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Regressions from the first real rides (docs/research/field-test-1.md): a 113 cc single-cylinder commuter, the phone in
 * the rider's trouser thigh pocket, city riding at ≈ 25 km/h.
 *
 *  - The engine's vibration reached the pocket at 1.2–3.4 m/s² (within-tick RMS) and the placement detector, which
 *    counted strong vibration as two mount votes, overturned the rider's BODY declaration to MOUNTED for 90 % of a ride.
 *  - The phone was pocketed after pressing start: the change detector dropped the declaration before riding.
 *  - 8 of 10 junction corners had no lean, because a corner was "low speed" when its slowest tick (stop line, pull-away)
 *    was below 4 m/s, wherever the lean was measured.
 */
class FieldTest1RegressionTest {
    /** Pull away, 60 s of straight riding (placement evidence), then 20 junction turns of 90° at 3.5–6.5 m/s, R 6–15 m. */
    private fun city(seed: Long, stowAtS: Double? = null): Route {
        val r = DeterministicRandom(seed)
        val b = RouteBuilder()
        if (stowAtS != null) b.event(SimEventType.PLACEMENT_CHANGE, 0.0, stowAtS)
        b.stop(8.0).speedTo(8.0, 1.5, 0.6).straight(60.0)
        repeat(20) {
            val vc = r.uniform(3.5, 6.5)
            val radius = r.uniform(6.0, 15.0)
            b.speedTo(vc, 1.5, 0.5).corner(radius, 90.0, r.nextDouble() < 0.5, 1.0).speedTo(8.0, 1.2, 0.5).straight(r.uniform(8.0, 14.0))
        }
        return b.speedTo(0.0, 2.0, 0.5).stop(5.0).build()
    }

    /** Thigh pocket on a vibrating single: 4 m/s² at the phone before the HAL low-pass (≈ 1.5–3.5 m/s² within-tick). */
    private val vibratingThigh = SimOptions(placement = SimPlacement.THIGH, vibrationRmsOverride = 4.0, gyroVibrationRmsOverride = 0.06, thighSwayScale = 0.5)

    private fun hfShareInFieldRange(run: SimRun): Double {
        val log = run.processor.pipelineForTest.placementDetector.windowLog
        return log.count { it.features.hfRmsMps2 in 1.2..3.5 }.toDouble() / log.size
    }

    @Test
    fun thighPocketWithStrongEngineVibrationStaysBody() {
        for (seed in 1L..3L) for (declared in listOf(Placement.BODY, null)) {
            val run = SimHarness.run(Scenarios.twisty(seed, 30), vibratingThigh, seed, declaredPlacement = declared)
            val tag = "seed $seed declared $declared"
            // The simulator reproduces the field vibration level.
            assertTrue(hfShareInFieldRange(run) >= 0.8, "$tag: vibration outside the field range: ${run.processor.pipelineForTest.placementDetector.windowLog.map { it.features.hfRmsMps2 }}")
            val p = run.result.summary.placement
            assertEquals(Placement.BODY, p.dominant, "$tag: $p")
            assertEquals(0.0, p.sharesByPlacement[Placement.MOUNTED], "$tag: $p")
            assertEquals(LeanMethod.KINEMATIC, run.result.summary.lean.method, tag)
        }
    }

    @Test
    fun rigidMountWithChassisMotionIsStillMounted() {
        // Chassis micro-rotation 0.02 rad/s per axis at 1.5–3 Hz plus strong engine vibration in the gyro.
        val mount = SimOptions(placement = SimPlacement.MOUNTED, mountMicroRotationRms = 0.02, gyroVibrationRmsOverride = 0.1)
        for (seed in 1L..3L) {
            val run = SimHarness.run(Scenarios.twisty(seed, 30), mount, seed)
            val p = run.result.summary.placement
            assertEquals(Placement.MOUNTED, p.dominant, "seed $seed: $p")
            assertTrue((p.sharesByPlacement[Placement.MOUNTED] ?: 0.0) >= 0.8, "seed $seed: $p")
            assertEquals(LeanMethod.ATTITUDE, run.result.summary.lean.method, "seed $seed")
        }
    }

    @Test
    fun aMountDeclaredAsPocketIsFoundFromClearRigidity() {
        for (seed in 1L..2L) {
            val run = SimHarness.run(Scenarios.twisty(seed, 30), SimOptions(placement = SimPlacement.MOUNTED), seed, declaredPlacement = Placement.BODY)
            val p = run.result.summary.placement
            assertEquals(Placement.MOUNTED, p.dominant, "seed $seed: $p")
            assertTrue((p.sharesByPlacement[Placement.BODY] ?: 1.0) <= 0.25, "seed $seed: overturned within the first minutes: $p")
        }
    }

    @Test
    fun aPocketDeclaredAsMountIsFoundFromClearSway() {
        val run = SimHarness.run(Scenarios.twisty(4, 30), SimOptions(placement = SimPlacement.THIGH), 4, declaredPlacement = Placement.MOUNTED)
        assertEquals(Placement.BODY, run.result.summary.placement.dominant, "${run.result.summary.placement}")
        assertEquals(LeanMethod.KINEMATIC, run.result.summary.lean.method)
    }

    @Test
    fun phonePocketedAfterPressingStartKeepsTheDeclaration() {
        for (seed in 1L..2L) {
            val run = SimHarness.run(city(seed, stowAtS = 3.0), vibratingThigh, seed, declaredPlacement = Placement.BODY)
            val s = run.result.summary
            val cd = run.processor.pipelineForTest.changeDetector
            assertTrue(cd.changes >= 1, "seed $seed: the stowing move is detected (${cd.rotationChanges}/${cd.orientationChanges})")
            assertEquals(0, s.placement.changes, "seed $seed: stowing before riding is not a change of the riding placement")
            assertTrue(DataQualityNote.PLACEMENT_CHANGED !in s.dataQuality.notes, "seed $seed: ${s.dataQuality.notes}")
            assertEquals(1.0, s.placement.sharesByPlacement[Placement.BODY], "seed $seed: ${s.placement}")
        }
    }

    @Test
    fun cityJunctionLeanIsReportedWithHonestConfidence() {
        var within2Sd = 0
        var total = 0
        val errors = ArrayList<Double>()
        for (seed in 1L..3L) for (p in listOf(SimPlacement.THIGH, SimPlacement.JACKET)) {
            val run = SimHarness.run(city(seed), SimOptions(placement = p), seed, declaredPlacement = Placement.BODY)
            val ev = SimEval(run)
            val matches = ev.corners().matches
            assertTrue(matches.size >= 18, "$p/$seed: ${matches.size} of 20 junctions found")
            var withLean = 0
            for (m in matches) {
                val c = m.detected
                val lean = c.maxLeanRad
                val apexV = c.apex.speedMps.value ?: continue
                if (apexV >= LeanModel.LOW_CONFIDENCE_SPEED_MPS) assertNotNull(lean.value, "$p/$seed corner ${c.index} at ${apexV} m/s has no lean")
                val value = lean.value ?: continue
                withLean++
                // Confidence follows the speed caps: LOW below 4 m/s, at most MEDIUM below 6 m/s.
                val fastest = (run.truth.indexAt(c.entry.offsetS)..run.truth.indexAt(c.exit.offsetS)).maxOf { run.truth.speed[it] }
                if (fastest < LeanModel.MEDIUM_CONFIDENCE_SPEED_MPS - 0.3) assertTrue(lean.confidence != Confidence.HIGH, "$p/$seed corner ${c.index}: HIGH below $fastest m/s")
                val side = if (c.direction == TurnDirection.RIGHT) 1.0 else -1.0
                val truthMax = (run.truth.indexAt(m.truth.entryS)..run.truth.indexAt(m.truth.exitS)).maxOf { side * run.truth.leanEff[it] }
                val err = value - truthMax
                errors.add(err)
                total++
                if (abs(err) <= 2 * (lean.sd ?: 0.0)) within2Sd++
            }
            assertTrue(withLean >= 18, "$p/$seed: lean on $withLean of ${matches.size} junctions")
        }
        val rms = kotlin.math.sqrt(errors.sumOf { it * it } / errors.size)
        println("FT1 city junction max lean: n=$total rms=${deg(rms)}° within2sd=${within2Sd.toDouble() / total}")
        assertTrue(deg(rms) <= 2.5, "junction max-lean RMS ${deg(rms)}°")
        assertTrue(within2Sd >= 0.9 * total, "junction max lean within 2 sd: $within2Sd of $total")
    }
}
