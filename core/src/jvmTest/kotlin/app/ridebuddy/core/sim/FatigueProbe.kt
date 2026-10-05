package app.ridebuddy.core.sim

import kotlin.test.Test

class FatigueProbe {
    @Test
    fun probe() {
        if (System.getenv("RB_FAT") == null) return
        for (degrade in listOf(true, false)) for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH)) {
            val n = 160
            val route = Scenarios.twisty(31, n, degradeFrom = if (degrade) n * 2 / 3 else Int.MAX_VALUE)
            val t0 = System.nanoTime()
            val run = SimHarness.run(route, SimOptions(placement = p), 31)
            val degradeAt = route.corners.getOrNull(n * 2 / 3 + n / 5)?.entryS
            println("FAT degrade=$degrade $p ride=${route.durationS.toInt()} s (${(System.nanoTime() - t0) / 1e6} ms) degradeAt~$degradeAt fatigue=${run.result.style.fatigue}")
            println("FAT traits=${run.result.style.traits.byKey().mapValues { it.value.score }} insights=${run.result.style.insights.map { it.key }}")
        }
    }
}
