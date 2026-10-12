package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.MotionState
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
}
