package app.ridebuddy.core.scenario

import app.ridebuddy.core.events.CrashDetector
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimEventType
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Crash detection on simulated rides (research §7, §12.2): every simulated fall at ≥ 15 km/h is detected within
 * 30 s, and a long set of India-typical non-crash events (potholes, speed breakers, emergency stops right after a
 * pothole, the phone dropped or thrown on the seat while parked) raises nothing. The feature flag stays off until
 * the same holds on recorded rides (ARCHITECTURE §8).
 */
class CrashScenarioTest {
    private val crashTypes = listOf(SimEventType.CRASH_LOWSIDE, SimEventType.CRASH_HIGHSIDE, SimEventType.CRASH_COLLISION)

    @Test
    fun simulatedFallsAreDetectedWithinThirtySeconds() {
        for (placement in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET, SimPlacement.BAG)) {
            for (type in crashTypes) for (speedKmh in listOf(30.0, 60.0)) {
                val route = RouteBuilder().pullAway(speedKmh / 3.6).straight(20.0).event(type).straight(60.0).build()
                val run = SimHarness.run(route, SimOptions(placement = placement), 5, livePollHz = 2.0)
                val crashAt = run.truth.eventTimes.first { it.first == type }.second
                val first = run.live.firstOrNull { it.crashCandidate }
                val label = "$placement $type ${speedKmh.toInt()} km/h"
                assertNotNull(first, "$label not detected; rejections ${run.processor.pipelineForTest.crash.rejections}")
                val delay = run.truth.sAt(first.tNs) - crashAt
                assertTrue(delay in 0.0..30.0, "$label detected after $delay s")
                assertEquals(1, run.result.summary.events.crashCandidates, label)
                val event = assertNotNull(run.processor.crashStatus().event)
                assertTrue(event.speedBeforeMps >= 0.8 * speedKmh / 3.6, "$label speed before ${event.speedBeforeMps}")
            }
        }
    }

    @Test
    fun noFalseAlarmsFromPotholesStopsAndDroppedPhones() {
        for (placement in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET, SimPlacement.BAG)) {
            val b = RouteBuilder().pullAway(14.0)
            repeat(12) { i ->
                b.speedTo(16.0 + i % 3 * 3.0, 1.5).straight(10.0).event(SimEventType.POTHOLE, magnitude = 3.0 + i % 3).straight(10.0)
                b.event(SimEventType.POTHOLE, magnitude = 4.0).straight(3.0)
                b.speedTo(0.0, 8.5, 0.3).stop(4.0) // ≈ 0.87 g emergency stop right after a 4 g pothole
                b.speedTo(4.0, 1.5).straight(3.0).event(SimEventType.SPEED_BREAKER, magnitude = 1.5).straight(5.0)
                b.speedTo(0.0, 2.0).stop(5.0)
                b.event(if (i % 2 == 0) SimEventType.PHONE_DROP else SimEventType.PHONE_THROWN_ON_SEAT, magnitude = 15.0).stop(25.0)
            }
            val run = SimHarness.run(b.build(), SimOptions(placement = placement), 8, livePollHz = 1.0)
            assertEquals(0, run.result.summary.events.crashCandidates, "$placement: ${run.processor.pipelineForTest.crash.rejections}")
            assertTrue(run.live.none { it.crashCandidate }, "$placement live crash flag")
        }
    }

    @Test
    fun lowSpeedTipOverIsNotDetectedByDesign() {
        // Documented limitation: below 15 km/h the detector is not armed.
        val route = RouteBuilder().pullAway(3.0).straight(20.0).event(SimEventType.CRASH_LOWSIDE).straight(40.0).build()
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 2)
        assertEquals(0, run.result.summary.events.crashCandidates)
    }

    @Test
    fun theRiderCanCancelTheCountdown() {
        val route = RouteBuilder().pullAway(12.0).straight(20.0).event(SimEventType.CRASH_LOWSIDE).straight(60.0).build()
        var cancelled = false
        var processor: app.ridebuddy.core.RideProcessor? = null
        val run = SimHarness.run(route, SimOptions(placement = SimPlacement.THIGH), 9, livePollHz = 2.0, transform = { s ->
            val p = processor
            if (p != null && !cancelled && p.crashStatus().state == CrashDetector.State.COUNTDOWN) {
                assertNotNull(p.crashStatus().countdownRemainingS)
                p.cancelCrashAlert()
                cancelled = true
            }
            s
        }, onStart = { processor = it })
        assertTrue(cancelled, "the countdown started")
        assertEquals(CrashDetector.State.CANCELLED, run.processor.crashStatus().state)
        assertTrue(!run.live.last().crashCandidate)
    }
}
