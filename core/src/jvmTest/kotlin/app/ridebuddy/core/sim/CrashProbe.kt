package app.ridebuddy.core.sim

import app.ridebuddy.core.sim.Scenarios.pullAway
import kotlin.test.Test

class CrashProbe {
    @Test
    fun falsePositives() {
        if (System.getenv("RB_FP") == null) return
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET, SimPlacement.BAG)) for (seed in 1L..2L) {
            val b = RouteBuilder().pullAway(14.0)
            repeat(12) { i ->
                b.speedTo(16.0 + i % 3 * 3.0, 1.5).straight(10.0).event(SimEventType.POTHOLE, magnitude = 3.0 + i % 3).straight(10.0)
                b.event(SimEventType.POTHOLE, magnitude = 4.0).straight(3.0)
                b.speedTo(0.0, 8.5, 0.3).stop(4.0) // hard stop ≈ 0.87 g right after a big pothole
                b.speedTo(4.0, 1.5).straight(3.0).event(SimEventType.SPEED_BREAKER, magnitude = 1.5).straight(5.0)
                b.speedTo(0.0, 2.0).stop(5.0).event(if (i % 2 == 0) SimEventType.PHONE_DROP else SimEventType.PHONE_THROWN_ON_SEAT, magnitude = 15.0).stop(25.0)
            }
            val route = b.build()
            val run = SimHarness.run(route, SimOptions(placement = p), seed)
            val pl = run.processor.pipelineForTest
            println("FP $p seed=$seed ride=${route.durationS.toInt()} s confirmed=${pl.crash.confirmedCount} state=${pl.crash.state} rejections=${pl.crash.rejections.groupBy { "${it.trigger}/${it.reason}" }.mapValues { it.value.size }}")
        }
    }

    @Test
    fun probe() {
        if (System.getenv("RB_CRASH") == null) return
        for (p in listOf(SimPlacement.THIGH, SimPlacement.MOUNTED, SimPlacement.JACKET)) for (type in listOf(SimEventType.CRASH_LOWSIDE, SimEventType.CRASH_HIGHSIDE, SimEventType.CRASH_COLLISION)) for (speed in listOf(8.3, 16.7)) {
            val route = RouteBuilder().pullAway(speed).straight(20.0).event(type).straight(60.0).build()
            val run = SimHarness.run(route, SimOptions(placement = p), 3, livePollHz = 2.0)
            val first = run.live.firstOrNull { it.crashCandidate }
            val crashS = run.truth.eventTimes.first { it.first == type }.second
            val st = run.processor.crashStatus()
            println("CRASH $p $type v=$speed detectedAfter=${first?.let { run.truth.sAt(it.tNs) - crashS }} state=${st.state} event=${st.event} rejections=${run.processor.pipelineForTest.crash.rejections.map { "${it.trigger}/${it.reason}@${"%.1f".format(run.truth.sAt(it.tNs) - crashS)}" }}")
        }
    }
}
