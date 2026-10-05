package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.model.ElevationSource
import app.ridebuddy.core.model.Placement
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEval.Companion.deg
import app.ridebuddy.core.sim.SimEventType
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** Elevation gain with and without a barometer (research §4, pitfall 5) and mid-ride placement changes (§3.2). */
class ElevationAndPlacementTest {
    /** Rolling hills: three climbs and three descents of ±8 %, ≈ 75 m each, at 15 m/s. */
    private val hills = RouteBuilder().pullAway(15.0).straight(20.0).apply {
        repeat(3) {
            gradeTo(0.08, 10.0).straight(55.0).gradeTo(0.0, 10.0).straight(20.0)
            gradeTo(-0.08, 10.0).straight(55.0).gradeTo(0.0, 10.0).straight(20.0)
        }
    }.speedTo(0.0, 2.0).stop(5.0).build()

    private fun gainError(run: app.ridebuddy.core.sim.SimRun): Double {
        val truth = run.truth.elevationGainLoss().first
        val gain = assertNotNull(run.result.summary.elevation.gainM.value)
        return (gain - truth) / truth
    }

    @Test
    fun gnssOnlyGainWithinTwentyPercentAtModestConfidence() {
        for (seed in 1L..3L) {
            val run = SimHarness.run(hills, SimOptions(placement = SimPlacement.THIGH), seed)
            val e = run.result.summary.elevation
            assertEquals(ElevationSource.GNSS, e.source)
            assertTrue(abs(gainError(run)) <= 0.2, "seed $seed gain error ${gainError(run) * 100}%")
            assertTrue(e.gainM.confidence != Confidence.HIGH, "GNSS-only elevation is never high (CONTRACTS §3.2)")
        }
    }

    @Test
    fun barometerGainWithinFivePercentAtHighConfidence() {
        val run = SimHarness.run(hills, SimOptions(placement = SimPlacement.THIGH, baro = true), 4)
        val e = run.result.summary.elevation
        assertEquals(ElevationSource.BARO, e.source)
        assertTrue(abs(gainError(run)) <= 0.05, "gain error ${gainError(run) * 100}%")
        assertEquals(Confidence.HIGH, e.gainM.confidence)
        assertTrue(run.result.summary.dataQuality.baroAvailable)
    }

    @Test
    fun barometerDynamicPressureIsDetectedAndRemoved() {
        // Airflow makes the barometer read low pressure at speed: 0.3·½ρv² ≈ 78 Pa ≈ 7 m at 15 m/s.
        val route = RouteBuilder().pullAway(10.0).straight(30.0).apply {
            repeat(4) {
                speedTo(25.0, 1.5).gradeTo(0.06, 10.0).straight(50.0).gradeTo(0.0, 10.0).straight(30.0)
                speedTo(8.0, 1.5).gradeTo(-0.06, 10.0).straight(70.0).gradeTo(0.0, 10.0).straight(30.0)
            }
        }.speedTo(0.0, 2.0).stop(5.0).build()
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.MOUNTED, baro = true, baroDynamicCoefficient = 0.3), 5)
        val s = run.result.summary
        assertEquals(ElevationSource.FUSED, s.elevation.source)
        assertTrue(DataQualityNote.BARO_DYNAMIC_PRESSURE in s.dataQuality.notes)
        assertTrue(abs(gainError(run)) <= 0.1, "gain error ${gainError(run) * 100}% after removing dynamic pressure")
    }

    @Test
    fun backpackLeanIsNeverClaimedToBeAccurate() {
        // A backpack swings like a pendulum (±8–15°): lean from it is unreliable and must say so. Distance and speed
        // come from GNSS Doppler and stay accurate.
        for (seed in 1L..2L) {
            val run = app.ridebuddy.core.sim.SimRuns.twisty(SimPlacement.BAG, seed)
            val ev = SimEval(run)
            for (st in listOf(ev.steadyLeanOffline(fromS = 60.0), ev.steadyLeanLive(fromS = 60.0))) {
                assertEquals(0.0, st.highShare, "bag lean labelled HIGH: $st")
                assertTrue(st.within2Sd >= 0.85, "bag lean sd calibration: $st")
            }
            assertTrue(run.result.summary.lean.maxLeftRad.confidence != Confidence.HIGH)
            assertTrue(run.result.summary.lean.maxRightRad.confidence != Confidence.HIGH)
            assertTrue(abs(ev.distanceRelError()) <= 0.01)
            assertTrue(ev.speedOffline().rms <= 0.3)
            assertEquals(0, run.result.summary.placement.changes, "no spurious placement changes from the swinging")
            assertEquals(0, run.result.summary.events.crashCandidates)
        }
    }

    @Test
    fun placementChangeIsDetectedAndLeanRecovers() {
        // Thigh pocket → jacket pocket 250 s into a twisty ride (the phone is moved by hand over 1.5 s).
        val base = Scenarios.twisty(12, 40)
        val events = base.events + app.ridebuddy.core.sim.SimEvent(SimEventType.PLACEMENT_CHANGE, 250.0, (SimPlacement.JACKET.ordinal + 1).toDouble())
        val route = app.ridebuddy.core.sim.Route(base.phases, base.corners, base.longitudinal, events, base.gnssOutages)
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 12, livePollHz = 2.0)
        val s = run.result.summary
        assertTrue(DataQualityNote.PLACEMENT_CHANGED in s.dataQuality.notes)
        assertTrue(s.placement.changes >= 1, "changes ${s.placement}")
        assertEquals(Placement.BODY, s.placement.dominant)
        // Confidence is capped at MEDIUM for 60 s after the change (CONTRACTS §3.2).
        val after = run.live.filter { run.truth.sAt(it.tNs) in 255.0..300.0 && it.leanRad.value != null }
        assertTrue(after.isNotEmpty() && after.all { it.leanRad.confidence != Confidence.HIGH }, "lean capped after the change")
        assertTrue(after.all { it.placement == Placement.UNKNOWN || it.placementConfidence != Confidence.HIGH })
        // Accuracy is restored once the forward axis has been re-learnt.
        val restored = SimEval(run).steadyLeanOffline(fromS = 330.0)
        assertTrue(restored.count > 100)
        assertTrue(deg(restored.rms) <= 3.0, "lean RMS after the change ${deg(restored.rms)}°")
        assertTrue(abs(SimEval(run).distanceRelError()) <= 0.01)
    }
}
