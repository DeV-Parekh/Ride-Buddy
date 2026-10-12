package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Adverse conditions from the core accuracy audit (docs/research/audit-core-accuracy.md §4). Each test reproduces a
 * case where a wrong value used to be shown, and states the bound the fix must keep.
 */
class AdverseConditionsTest {
    private val seeds = listOf(1L, 2L)

    /** Audit H1: a rigid mount at constant speed looks like rest to the IMU; a GNSS gap must not become a stop. */
    @Test
    fun constantSpeedOutageIsNotAStop() {
        val route = RouteBuilder().pullAway(20.0).straight(60.0).gnssOutage(60.0).straight(100.0).speedTo(0.0, 2.0).stop(5.0).build()
        val outage = route.gnssOutages.single()
        val cases = listOf(
            SimOptions(placement = SimPlacement.MOUNTED, engineVibration = true),
            SimOptions(placement = SimPlacement.MOUNTED, engineVibration = false), // an EV, or a very smooth engine
            SimOptions(placement = SimPlacement.THIGH),
        )
        for (o in cases) for (seed in seeds) {
            val run = SimHarness.run(route, o, seed, livePollHz = 2.0)
            val tag = "${o.placement}/vib=${o.engineVibration}/$seed"
            val inside = run.live.filter { run.truth.sAt(it.tNs) in (outage.first + 2)..(outage.second - 1) }
            assertTrue(inside.isNotEmpty(), tag)
            assertTrue(inside.all { it.motion == MotionState.MOVING }, "$tag: a stop was reported inside the GNSS gap")
            val err = inside.maxOf { abs((it.speedMps.value ?: 0.0) - run.truth.at(run.truth.speed, run.truth.sAt(it.tNs))) }
            assertTrue(err <= 3.0, "$tag: live speed error $err m/s inside the gap")
            val d = run.result.summary.distanceM
            val truth = run.truth.totalDistance
            val e = assertNotNull(d.value) - truth
            assertTrue(abs(e) / truth <= 0.02, "$tag: distance error ${e / truth * 100} %")
            assertTrue(abs(e) <= 2 * (d.sd ?: 0.0) + 1.0, "$tag: distance error $e m vs sd ${d.sd}")
            assertTrue(abs(SimEval(run).distanceRelError()) <= 0.02, tag)
        }
    }

    /**
     * Audit H2: recording started while already riding, and the first fix(es) carry a bogus speed. The filter must not
     * start from one unconfirmed fix, and the ride's max speed must not take it.
     */
    @Test
    fun recordingStartedWhileMovingWithBadFirstFix() {
        val route = RouteBuilder().pullAway(15.0).straight(150.0).speedTo(0.0, 2.0).stop(5.0).build()
        val truthMax = 15.0
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH)) for (bogus in listOf(15.0, 30.0)) for (badFixes in listOf(1, 2)) {
            val opts = SimOptions(placement = p)
            val cut = opts.t0Ns + 30_000_000_000L
            var corrupted = 0
            val run = SimHarness.run(route, opts, 3, livePollHz = 2.0, transform = { x ->
                val t = when (x) {
                    is AccelSample -> x.tNs
                    is GyroSample -> x.tNs
                    is GnssFix -> x.tNs
                    is BaroSample -> x.tNs
                    else -> Long.MAX_VALUE
                }
                when {
                    t < cut -> null
                    x is GnssFix && corrupted < badFixes && x.speedMps != null -> {
                        corrupted++
                        x.copy(speedMps = x.speedMps!! + bogus)
                    }
                    else -> x
                }
            })
            val tag = "$p/+$bogus/x$badFixes"
            val max = run.result.summary.speed.maxMps
            val v = assertNotNull(max.value, tag)
            assertTrue(v <= truthMax + 0.6 || max.confidence == Confidence.LOW, "$tag: post-ride max speed $v (${max.confidence}), truth $truthMax")
            val liveMax = run.live.last().maxSpeedMps
            val lv = assertNotNull(liveMax.value, tag)
            assertTrue(lv <= truthMax + 0.6 || liveMax.confidence == Confidence.LOW, "$tag: live max speed $lv (${liveMax.confidence}), truth $truthMax")
        }
    }
}
