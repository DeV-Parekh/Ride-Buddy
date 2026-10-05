package app.ridebuddy.core.scenario

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.DataQualityNote
import app.ridebuddy.core.model.GnssStatus
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimEventType
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** GNSS outages, spikes, multipath and mock locations (research §12.2, pitfalls 12–13). */
class GnssRobustnessTest {
    private fun tunnelRoute(outageS: Double) = RouteBuilder().pullAway(18.0).straight(60.0)
        .corner(80.0, 60.0, right = true).straight(10.0)
        .gnssOutage(outageS).straight(outageS / 2).corner(120.0, 45.0, right = false).straight(outageS / 2)
        .straight(40.0).speedTo(0.0, 2.0).stop(5.0).build()

    @Test
    fun tunnelsKeepDistanceAndLowerConfidence() {
        for ((outage, maxErr) in listOf(30.0 to 0.01, 90.0 to 0.02)) {
            val run = SimHarness.run(tunnelRoute(outage), SimOptions(placement = SimPlacement.THIGH), 7, livePollHz = 2.0)
            val ev = SimEval(run)
            assertTrue(abs(ev.distanceRelError()) <= maxErr, "${outage}s tunnel: distance error ${ev.distanceRelError() * 100}%")
            assertTrue(DataQualityNote.GNSS_GAP_TUNNEL in run.result.summary.dataQuality.notes)
            assertTrue(run.result.summary.dataQuality.gnssGapS >= outage - 2)
            // Inside the tunnel (after the 3 s staleness limit) the live status is STALE and speed confidence LOW.
            val outageStart = run.truth.route.gnssOutages.single().first
            val inside = run.live.filter { run.truth.sAt(it.tNs) in (outageStart + 5)..(outageStart + outage - 2) }
            assertTrue(inside.isNotEmpty())
            assertTrue(inside.all { it.gnss.status == GnssStatus.STALE }, "status inside the tunnel")
            assertTrue(inside.all { it.speedMps.confidence == Confidence.LOW }, "speed confidence inside the tunnel")
            // Speed is still estimated (IMU dead reckoning), and not wildly off over 30 s.
            if (outage <= 30.0) {
                val errs = inside.map { abs(it.speedMps.value!! - run.truth.at(run.truth.speed, run.truth.sAt(it.tNs))) }
                assertTrue(errs.max() <= 3.0, "dead-reckoned speed error ${errs.max()} m/s")
            }
        }
    }

    @Test
    fun gnssSpeedSpikesDoNotBecomeMaxSpeed() {
        val b = RouteBuilder().pullAway(15.0).speedTo(25.0, 1.5).straight(10.0)
        repeat(5) { b.event(SimEventType.GNSS_SPIKE).straight(15.0) }
        val route = b.speedTo(0.0, 2.5).stop(5.0).build()
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH)) {
            val run = SimHarness.run(route, SimOptions(placement = p), 11)
            val max = assertNotNull(run.result.summary.speed.maxMps.value)
            assertTrue(abs(max - 25.0) <= 0.5, "$p max speed $max m/s with five +10 m/s spikes (truth 25)")
        }
    }

    @Test
    fun multipathJumpsDoNotInflateDistance() {
        val run = SimHarness.run(
            app.ridebuddy.core.sim.Scenarios.twisty(5, 15),
            SimOptions(placement = SimPlacement.THIGH, multipathProbability = 0.05), 5,
        )
        val ev = SimEval(run)
        assertTrue(abs(ev.distanceRelError()) <= 0.01, "distance error ${ev.distanceRelError() * 100}% with multipath")
        assertTrue(DataQualityNote.GNSS_OUTLIERS_REJECTED in run.result.summary.dataQuality.notes)
    }

    @Test
    fun mockLocationLowersEverythingAndDisablesCrashDetection() {
        val route = RouteBuilder().pullAway(15.0).straight(30.0).event(SimEventType.CRASH_LOWSIDE).straight(60.0).build()
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 3, livePollHz = 1.0, transform = { s ->
            if (s is GnssFix) s.copy(isMock = true) else s
        })
        val s = run.result.summary
        assertTrue(s.dataQuality.mockLocation)
        assertTrue(DataQualityNote.MOCK_LOCATION in s.dataQuality.notes)
        assertEquals(Confidence.LOW, s.dataQuality.overallConfidence)
        assertEquals(Confidence.LOW, s.distanceM.confidence)
        assertTrue(s.speed.maxMps.value == null || s.speed.maxMps.confidence == Confidence.LOW)
        assertEquals(0, s.events.crashCandidates)
        assertFalse(run.live.any { it.crashCandidate })
        assertTrue(run.live.filter { it.speedMps.value != null }.all { it.speedMps.confidence == Confidence.LOW })
    }

    @Test
    fun noGnssAtAllIsReportedHonestly() {
        val route = RouteBuilder().pullAway(12.0).straight(40.0).corner(60.0, 90.0, right = true).straight(20.0).build()
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.MOUNTED), 2, livePollHz = 1.0, transform = { s ->
            if (s is GnssFix) null else s
        })
        val s = run.result.summary
        assertTrue(DataQualityNote.NO_GNSS in s.dataQuality.notes)
        assertNull(s.distanceM.value, "distance cannot be measured without GNSS")
        assertNull(s.route)
        assertTrue(run.live.all { it.gnss.status == GnssStatus.NO_FIX && it.position == null })
    }
}
