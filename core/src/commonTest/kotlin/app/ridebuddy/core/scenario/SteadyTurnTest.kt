package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEval.Companion.deg
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRuns
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * The coordinated-turn trap regression (research pitfall 1): a 60 s constant-radius turn at 40° effective lean and
 * 15 m/s. An attitude filter that trusts the accelerometer would slowly align "down" with the bike's own vertical and
 * under-read the lean by ≈ 7° (research §2.1); the unit-level control in `AttitudeEskfTest` shows that this test
 * setup bites when the compensation is removed.
 */
class SteadyTurnTest {
    private val seeds = listOf(1L, 2L, 3L)

    @Test
    fun kinematicLeanInPocketWithinTwoDegrees() {
        for (p in listOf(SimPlacement.THIGH, SimPlacement.JACKET)) for (s in seeds) {
            val run = SimRuns.steadyTurn(p, s)
            val st = SimEval(run).steadyLeanOffline(minLean = 0.3, fromS = 20.0)
            assertEquals(LeanMethod.KINEMATIC, run.result.summary.lean.method)
            assertTrue(st.count > 500, "$p/$s steady samples ${st.count}")
            assertTrue(deg(st.rms) <= 2.0, "$p/$s KINEMATIC lean RMS ${deg(st.rms)}°: $st")
            val live = SimEval(run).steadyLeanLive(minLean = 0.3, fromS = 20.0)
            assertTrue(deg(live.rms) <= 2.0, "$p/$s live KINEMATIC lean RMS ${deg(live.rms)}°: $live")
        }
    }

    @Test
    fun attitudeLeanOnAMountWithinTwoDegrees() {
        for (s in seeds) {
            val run = SimRuns.steadyTurn(SimPlacement.MOUNTED, s)
            val st = SimEval(run).steadyLeanOffline(minLean = 0.3, fromS = 20.0)
            assertEquals(LeanMethod.ATTITUDE, run.result.summary.lean.method, "seed $s")
            assertTrue(deg(st.rms) <= 2.0, "seed $s ATTITUDE lean RMS ${deg(st.rms)}°: $st")
            assertTrue(abs(deg(st.bias)) <= 1.0, "seed $s ATTITUDE lean bias ${deg(st.bias)}°: $st")
        }
    }

    @Test
    fun maxLeanMatchesTheTurnAndSignsFollowTheContract() {
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH)) {
            val run = SimRuns.steadyTurn(p, 1)
            val lean = run.result.summary.lean
            val truth = run.truth
            val truthMax = if (lean.method == LeanMethod.ATTITUDE) truth.leanChassis.max() else truth.leanEff.max()
            val maxRight = assertNotNull(lean.maxRightRad.value, "$p max right lean")
            assertTrue(abs(deg(maxRight - truthMax)) <= 2.5, "$p max right ${deg(maxRight)}° vs truth ${deg(truthMax)}°")
            // A right-hand turn: positive lean, positive lateral acceleration and yaw rate (CONTRACTS §1.4).
            val maxLeft = lean.maxLeftRad.value ?: 0.0
            assertTrue(deg(maxLeft) < 5.0, "$p left lean in a right turn: ${deg(maxLeft)}°")
            val corner = run.result.corners.single()
            assertEquals(TurnDirection.RIGHT, corner.direction)
            assertTrue(corner.headingChangeRad > 0)
            assertTrue((corner.apex.leanRad.value ?: 0.0) > 0)
            val midTurn = run.live.filter { truth.sAt(it.tNs) in 60.0..90.0 }
            assertTrue(midTurn.isNotEmpty())
            assertTrue(midTurn.all { (it.yawRateRadps ?: 0.0) > 0 && (it.latAccelMps2.value ?: 0.0) > 0 && (it.leanRad.value ?: 0.0) > 0 })
        }
    }

    @Test
    fun leftTurnMirrorsTheSigns() {
        val run = SimHarness.run(Scenarios.steadyTurn(12.0, 30.0, 40.0, right = false), SimOptions(placement = SimPlacement.THIGH), 4, livePollHz = 5.0)
        val corner = run.result.corners.single()
        assertEquals(TurnDirection.LEFT, corner.direction)
        assertTrue(corner.headingChangeRad < 0)
        assertTrue((corner.apex.leanRad.value ?: 0.0) < 0)
        val maxLeft = assertNotNull(run.result.summary.lean.maxLeftRad.value)
        assertTrue(abs(deg(maxLeft) - 30.0) <= 2.5, "max left ${deg(maxLeft)}°")
        val midTurn = run.live.filter { run.truth.sAt(it.tNs) in 50.0..70.0 }
        assertTrue(midTurn.all { (it.yawRateRadps ?: 0.0) < 0 && (it.latAccelMps2.value ?: 0.0) < 0 && (it.leanRad.value ?: 0.0) < 0 })
    }
}
