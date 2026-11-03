package app.ridebuddy.engine.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Regression tests for docs/research/audit-engine.md (logic part). */
class AuditLogicTest {
    @Test
    fun e3_aStreamThatNeverDeliversIsSilentOnceArmed() {
        val h = SensorHealth()
        // Not armed: a stream never seen is not reported (old behaviour, kept for callers that never arm).
        assertFalse(h.silent(SensorHealth.Stream.GYRO, 60_000_000_000L))
        h.arm(10_000_000_000L)
        assertFalse(h.silent(SensorHealth.Stream.GYRO, 10_000_000_000L + SensorHealth.NEVER_SEEN_GRACE_NS)) // grace
        assertTrue(h.silent(SensorHealth.Stream.GYRO, 10_000_000_000L + SensorHealth.NEVER_SEEN_GRACE_NS + 1))
        // Once samples flow, the normal 1.2 s silence rule applies.
        h.onSample(SensorHealth.Stream.GYRO, 14_000_000_000L, 14_100_000_000L)
        assertFalse(h.silent(SensorHealth.Stream.GYRO, 15_000_000_000L))
        assertTrue(h.silent(SensorHealth.Stream.GYRO, 15_300_000_000L))
    }

    @Test
    fun e3_healthSnapshotReportsRatesLagAndGaps() {
        val h = SensorHealth()
        var t = 0L
        repeat(2_200) {
            h.onSample(SensorHealth.Stream.ACCEL, t, t + 120_000_000L)
            t += 5_000_000L
        }
        val snap = h.snapshot()
        assertEquals(200.0, snap["accelHz"])
        assertEquals(null, snap["gyroHz"])
        assertEquals(120L, snap["lagP95Ms"])
        assertEquals(0.0, snap["imuGapS"])
        J.obj(snap) // encodable for engine.log
    }

    @Test
    fun e2_engineGuardSwallowsExceptionsAndRateLimitsReports() {
        val reports = ArrayList<String>()
        val g = EngineGuard(reportEvery = 1000) { where, n, e -> reports.add("$where#$n:${e.message}") }
        var after = 0
        repeat(2_500) {
            val ok = g.run("accel") { throw IllegalStateException("bad sample") }
            assertFalse(ok)
            after++ // the caller continues: the process is not killed
        }
        assertTrue(g.run("tick") { })
        assertFalse(g.run("tick") { error("boom") })
        assertEquals(2_500, after)
        assertEquals(2_501L, g.total)
        assertEquals(listOf("accel#1:bad sample", "accel#1000:bad sample", "accel#2000:bad sample", "tick#1:boom"), reports)
        assertEquals(mapOf("accel" to 2_500L, "tick" to 1L), g.counts())
        // A reporter that throws must not escape either.
        val noisy = EngineGuard { _, _, _ -> throw RuntimeException("log failed") }
        assertFalse(noisy.run("x") { throw IllegalArgumentException() })
    }
}
