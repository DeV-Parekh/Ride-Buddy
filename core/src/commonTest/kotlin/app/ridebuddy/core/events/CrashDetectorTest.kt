package app.ridebuddy.core.events

import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Vec3
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** State-machine behaviour of [CrashDetector] with synthetic inputs (research §7.2). */
class CrashDetectorTest {
    private val tick = 50_000_000L
    private val riding = Vec3(0.0, 0.0, 1.0)
    private val onItsSide = Vec3(1.0, 0.0, 0.0)

    /** Drives the detector at 20 Hz; [speed] and [down] are functions of the time in seconds. */
    private class Driver(val d: CrashDetector) {
        var t = 0L
        fun run(seconds: Double, speed: (Double) -> Double, down: Vec3, quiet: Boolean = false, riding: Boolean = false) {
            val end = t + (seconds * 1e9).toLong()
            while (t < end) {
                t += 50_000_000L
                d.onTick(t, speed(t / 1e9), still = quiet, quiet = quiet, ridingMotion = riding, down = down, mock = false)
            }
        }

        fun impact(g: Double, samples: Int = 6) {
            repeat(samples) { d.onAccel(t + it * 5_000_000L, Vec3(0.0, g * G0, 0.0)) }
        }

        fun tumble(rateRadps: Double, seconds: Double) {
            var k = 0L
            while (k * 5_000_000L < seconds * 1e9) {
                d.onGyro(t + k * 5_000_000L, Vec3(rateRadps, 0.0, 0.0))
                k++
            }
        }
    }

    @Test
    fun armsOnlyAfterSustainedRidingAboveFifteenKmh() {
        val drv = Driver(CrashDetector())
        drv.run(10.0, { 3.5 }, riding)
        assertEquals(CrashDetector.State.IDLE, drv.d.state, "12.6 km/h does not arm")
        drv.run(4.0, { 6.0 }, riding)
        assertEquals(CrashDetector.State.IDLE, drv.d.state, "needs 5 s")
        drv.run(2.0, { 6.0 }, riding)
        assertEquals(CrashDetector.State.ARMED, drv.d.state)
        drv.run(11.0, { 0.0 }, riding)
        assertEquals(CrashDetector.State.IDLE, drv.d.state, "disarms 10 s after riding stopped")
    }

    @Test
    fun impactThenCollapseThenNoRidingRaisesTheAlertAfterTheCountdown() {
        val drv = Driver(CrashDetector(countdownS = 30.0))
        drv.run(8.0, { 12.0 }, riding)
        drv.impact(8.0)
        drv.tumble(5.0, 0.6)
        assertEquals(CrashDetector.State.CANDIDATE, drv.d.state)
        drv.run(6.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.POST_EVENT, drv.d.state)
        val event = assertNotNull(drv.d.event)
        assertTrue(event.tumbled, "tumble seen: $event")
        assertTrue(event.peakAccelMps2 >= 7.9 * G0, "peak: $event")
        drv.run(15.5, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.COUNTDOWN, drv.d.state)
        assertTrue(drv.d.crashCandidate)
        assertTrue((drv.d.countdownRemainingS(drv.t) ?: 0.0) in 25.0..30.0, "remaining ${drv.d.countdownRemainingS(drv.t)}")
        drv.run(30.5, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.ALERT, drv.d.state)
        assertEquals(1, drv.d.confirmedCount)
    }

    @Test
    fun aPotholeWhileRidingOnIsRejected() {
        val drv = Driver(CrashDetector())
        drv.run(8.0, { 15.0 }, riding)
        drv.impact(6.5)
        drv.run(12.0, { 15.0 }, riding, riding = true)
        assertEquals(CrashDetector.State.ARMED, drv.d.state)
        assertEquals(CrashDetector.RejectReason.NO_SPEED_COLLAPSE, drv.d.rejections.single().reason)
    }

    @Test
    fun aPotholeFollowedByANormalStopIsNotSevere() {
        val drv = Driver(CrashDetector())
        drv.run(8.0, { 14.0 }, riding)
        drv.impact(5.0) // below the 6 g "strong impact" level, no tumble, no orientation change
        val t0 = drv.t / 1e9
        drv.run(12.0, { s -> maxOf(0.0, 14.0 - 3.0 * (s - t0)) }, riding, quiet = true)
        assertEquals(CrashDetector.RejectReason.NOT_SEVERE, drv.d.rejections.single().reason)
        assertFalse(drv.d.crashCandidate)
    }

    @Test
    fun ridingAwayAfterTheEventCancelsIt() {
        val drv = Driver(CrashDetector())
        drv.run(8.0, { 12.0 }, riding)
        drv.impact(10.0)
        drv.tumble(5.0, 0.6)
        drv.run(6.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.POST_EVENT, drv.d.state)
        drv.run(3.0, { 5.0 }, riding, riding = true)
        assertEquals(CrashDetector.RejectReason.RIDING_RESUMED, drv.d.rejections.single().reason)
        assertFalse(drv.d.crashCandidate)
    }

    @Test
    fun cancelStopsTheCountdownAndDetectionReArms() {
        val drv = Driver(CrashDetector())
        drv.run(8.0, { 12.0 }, riding)
        drv.impact(10.0)
        drv.tumble(5.0, 0.6)
        drv.run(22.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.COUNTDOWN, drv.d.state)
        drv.d.cancel()
        assertEquals(CrashDetector.State.CANCELLED, drv.d.state)
        assertFalse(drv.d.crashCandidate)
        drv.run(6.0, { 10.0 }, riding)
        assertEquals(CrashDetector.State.ARMED, drv.d.state)
    }

    @Test
    fun ridingAwayDuringTheCountdownCancelsItAndDetectionReArms() {
        // Audit finding: a rider who picks the bike up and rides off within the countdown must not trigger an SOS.
        val drv = Driver(CrashDetector(countdownS = 30.0))
        drv.run(8.0, { 12.0 }, riding)
        drv.impact(10.0)
        drv.tumble(5.0, 0.6)
        drv.run(22.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.COUNTDOWN, drv.d.state)
        drv.run(6.0, { 8.0 }, riding, riding = true)
        assertEquals(CrashDetector.State.CANCELLED, drv.d.state)
        assertFalse(drv.d.crashCandidate)
        assertEquals(CrashDetector.RejectReason.RIDING_RESUMED, drv.d.rejections.last().reason)
        drv.run(40.0, { 8.0 }, riding, riding = true)
        assertEquals(CrashDetector.State.ARMED, drv.d.state, "detection re-arms")
        assertEquals(1, drv.d.confirmedCount, "the candidate itself is still counted")
    }

    @Test
    fun briefMovementDoesNotCancelTheCountdown() {
        // A Doppler spike or someone jogging a few steps with the phone must not silence a real alert.
        val drv = Driver(CrashDetector(countdownS = 30.0))
        drv.run(8.0, { 12.0 }, riding)
        drv.impact(10.0)
        drv.tumble(5.0, 0.6)
        drv.run(22.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.COUNTDOWN, drv.d.state)
        drv.run(3.0, { 6.0 }, riding, riding = true)
        drv.run(4.0, { 3.0 }, riding, riding = true)
        assertEquals(CrashDetector.State.COUNTDOWN, drv.d.state)
        drv.run(30.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.ALERT, drv.d.state)
    }

    @Test
    fun ridingAfterTheAlertReArmsDetection() {
        val drv = Driver(CrashDetector(countdownS = 30.0))
        drv.run(8.0, { 12.0 }, riding)
        drv.impact(10.0)
        drv.tumble(5.0, 0.6)
        drv.run(55.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.ALERT, drv.d.state)
        drv.run(6.0, { 10.0 }, riding, riding = true)
        assertEquals(CrashDetector.State.CANCELLED, drv.d.state)
        assertFalse(drv.d.crashCandidate)
        drv.run(6.0, { 10.0 }, riding, riding = true)
        assertEquals(CrashDetector.State.ARMED, drv.d.state)
        // A second crash later in the ride is detected again.
        drv.impact(10.0)
        drv.tumble(5.0, 0.6)
        drv.run(22.0, { 0.0 }, onItsSide, quiet = true)
        assertEquals(CrashDetector.State.COUNTDOWN, drv.d.state)
        assertEquals(2, drv.d.confirmedCount)
    }

    @Test
    fun mockLocationDisablesDetection() {
        val d = CrashDetector()
        var t = 0L
        repeat(200) {
            t += tick
            d.onTick(t, 12.0, still = false, quiet = false, ridingMotion = true, down = riding, mock = true)
        }
        assertEquals(CrashDetector.State.IDLE, d.state)
    }

    @Test
    fun clippedAccelerometerIsATriggerAndMarksThePeakAsALowerBound() {
        val range = 8 * G0
        val drv = Driver(CrashDetector(accelMaxRangeMps2 = range))
        drv.run(8.0, { 12.0 }, riding)
        drv.d.onAccel(drv.t, Vec3(range, 0.0, 0.0))
        assertEquals(CrashDetector.State.CANDIDATE, drv.d.state)
        drv.run(6.0, { 0.0 }, onItsSide, quiet = true)
        val event = assertNotNull(drv.d.event)
        assertTrue(event.saturated)
    }
}
