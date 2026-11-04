package app.ridebuddy.core.scenario

import app.ridebuddy.core.analysis.SameRoad
import app.ridebuddy.core.analysis.SameRoadChange
import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.model.BikeLeanMethod
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.sim.RideSimulator
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Two honesty fixes (docs/research/audit-core-accuracy.md H7, H8):
 * - braking/acceleration peaks measured while the longitudinal channel was 1 Hz GNSS (forward axis not yet learnt)
 *   are LOW with a wide sd, and every event peak carries its ≈ 10 % model error;
 * - the mount reference's sd reflects its correlated error, and a mounted ride that fell back to KINEMATIC lean is
 *   not compared with ATTITUDE lean.
 */
class HonestyRegressionTest {
    private val route = Scenarios.twisty(61, 8)

    @Test
    fun cornerBrakingPeaksAreInsideTheirUncertaintyInEveryPlacement() {
        var n = 0
        var within = 0
        var gnssSourced = 0
        var worstZ = 0.0
        for (p in SimPlacement.entries) for (seed in 100L..105L) {
            val run = SimHarness.run(route, SimOptions(placement = p, initialHeadingRad = 0.9), seed)
            val rideMax = run.result.summary.accel.maxBrakingMps2
            val truthMax = run.truth.route.longitudinal.filter { it.braking }.maxOf { it.peakMps2 }
            assertTrue(abs(rideMax.value!! - truthMax) <= 2 * rideMax.sd!! + 0.1, "$p/$seed ride max braking $rideMax vs $truthMax")
            for (c in run.result.corners) {
                val mv = c.braking.maxDecelMps2
                val v = mv.value ?: continue
                val truth = run.truth.route.longitudinal.filter { it.braking && it.endS >= c.entry.offsetS - 5 && it.startS <= c.exit.offsetS }
                    .maxOfOrNull { it.peakMps2 } ?: continue
                val err = v - truth
                val sd = mv.sd!!
                n++
                if (abs(err) <= 2 * sd) within++
                worstZ = maxOf(worstZ, abs(err) / sd)
                // Never a confident peak that is badly wrong: an under-read of > 1 m/s² must be LOW.
                if (err < -1.0) {
                    gnssSourced++
                    assertEquals(Confidence.LOW, mv.confidence, "$p/$seed corner ${c.index}: $v vs truth $truth, sd $sd")
                }
                assertTrue(mv.confidence != Confidence.HIGH || abs(err) <= 0.6, "$p/$seed corner ${c.index}: HIGH $v vs $truth")
            }
        }
        println("H7 corner braking peaks: $n, within 2 sd ${within * 100 / n} %, worst |err|/sd ${"%.2f".format(worstZ)}, GNSS-sourced under-reads $gnssSourced")
        assertTrue(within >= 0.95 * n, "within 2 sd: $within of $n")
        assertTrue(worstZ <= 3.0, "worst |err|/sd $worstZ")
    }

    @Test
    fun mountReferenceErrorIsInsideItsSdAndAttitudeLeanIsCalibrated() {
        var refWithin = 0
        var seeds = 0
        for (seed in 100L..120L) {
            val o = SimOptions(placement = SimPlacement.MOUNTED, initialHeadingRad = 0.9)
            val zTrue = RideSimulator(route, o, seed).initialMountOrientation.inverseRotate(Vec3(0.0, 0.0, 1.0))
            val run = SimHarness.run(route, o, seed)
            val p = run.processor.pipelineForTest
            val refErr = acos((p.mountReference.down!! dot zTrue).coerceIn(-1.0, 1.0))
            seeds++
            if (refErr <= 2 * p.mountReference.sdRad) refWithin++
            val ser = run.processor.analysisSeries!!
            if (ser.leanMethod != LeanMethod.ATTITUDE) {
                // A detected placement change makes the post-ride fall back to KINEMATIC (effective) lean; the bike lean
                // is then ESTIMATED and its ± covers the chassis lean.
                val bike = run.result.summary.lean.bike!!
                assertEquals(BikeLeanMethod.ESTIMATED, bike.method)
                for (c in run.result.corners) {
                    val b = c.maxBikeLeanRad ?: continue
                    val v = b.value ?: continue
                    val tc = run.truth.route.corners.minBy { abs(it.apexS - c.apex.offsetS) }
                    val truth = abs(run.truth.at(run.truth.leanChassis, tc.apexS))
                    assertTrue(abs(v - truth) <= 2.5 * b.sd!!, "seed $seed corner ${c.index}: bike lean $v ± ${b.sd} vs $truth")
                    assertTrue(b.confidence != Confidence.HIGH)
                }
                continue
            }
            val t0 = ser.tNs[0]
            var se = 0.0
            var sd = 0.0
            var cnt = 0
            for (i in ser.tNs.indices) {
                val l = ser.lean[i]
                if (l.isNaN()) continue
                val tl = run.truth.at(run.truth.leanChassis, (ser.tNs[i] - t0) / 1e9)
                if (abs(tl) < 0.15) continue
                se += (l - tl) * (l - tl); sd += ser.leanSd[i]; cnt++
            }
            val rms = sqrt(se / cnt)
            assertTrue(rms <= 1.1 * sd / cnt, "seed $seed: attitude lean RMS ${rms * 180 / PI}° vs mean sd ${sd / cnt * 180 / PI}°")
            // MEASURED bike lean is the attitude lean itself.
            assertEquals(BikeLeanMethod.MEASURED, run.result.summary.lean.bike!!.method)
            assertEquals(run.result.summary.lean.maxLeftRad, run.result.summary.lean.bike!!.maxLeftRad)
        }
        println("H8 mount reference error within 2 sd on $refWithin of $seeds seeds")
        assertTrue(refWithin >= seeds - 1, "reference error within 2 sd: $refWithin of $seeds")
    }

    @Test
    fun sameRoadNeverComparesEffectiveWithChassisLean() {
        // The same road on a mount (ATTITUDE, chassis lean) and in a trouser pocket (KINEMATIC, effective lean). Until
        // core 0.3.2 this used a mounted seed with a spurious placement change; that change no longer happens.
        val a = SimHarness.run(route, SimOptions(placement = SimPlacement.MOUNTED, initialHeadingRad = 0.9), 111).result
        val b = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH, initialHeadingRad = 0.9), 112).result
        assertEquals(LeanMethod.ATTITUDE, a.summary.lean.method)
        assertEquals(LeanMethod.KINEMATIC, b.summary.lean.method)
        val run = SameRoad.compare(SameRoad.rideOf(b.summary, b.corners), listOf(SameRoad.rideOf(a.summary, a.corners))).runs.single()
        assertTrue(run.corners.all { it.maxLeanRad.change == SameRoadChange.NOT_COMPARABLE })
        assertEquals(0, run.changedCornerCount, "no change flagged: ${run.corners.filter { it.changed }.map { it.cornerIndex }}")
    }
}
