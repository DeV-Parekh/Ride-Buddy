package app.ridebuddy.core.perf

import app.ridebuddy.core.WireJson
import app.ridebuddy.core.analysis.SameRoad
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * Compute budget of the v1.9 analyses on a simulated ≈ 3 h pocket ride (400 corners, GNSS only like the founder's
 * POCO X5 Pro). Slow to simulate (minutes), so it runs only with `RB_PERF=1`:
 *
 *     RB_PERF=1 ./gradlew jvmTest --tests '*FeatureComputeTest*' -i
 */
class FeatureComputeTest {
    @Test
    fun threeHourRide() {
        if (System.getenv("RB_PERF") != "1") return
        val run = SimHarness.run(Scenarios.twisty(90, 400), SimOptions(placement = SimPlacement.THIGH), 90)
        val r = run.result
        val t = run.processor.featureTimingsNs
        val ms = t.mapValues { it.value / 1e6 }
        val extrasJson = RideJson.encodeToString(app.ridebuddy.core.RideExtras.serializer(), r.extras)
        val tracesJson = r.extras.cornerTraces.sumOf { RideJson.encodeToString(app.ridebuddy.core.CornerTrace.serializer(), it).length }
        val samples = r.extras.cornerTraces.sumOf { it.speedMps.size }
        val summaryJson = RideJson.encodeToString(app.ridebuddy.core.model.RideSummary.serializer(), r.summary)
        // Same road: this ride against 20 previous copies of itself (worst case: everything matches).
        val me = SameRoad.rideOf(r.summary, r.corners)
        val prev = (1..20).map { me.copy(rideId = "01928f3e-7c1a-7b4e-9a2d-${it.toString().padStart(12, '0')}") }
        SameRoad.compare(me, prev.take(2)) // warm-up
        val t0 = System.nanoTime()
        val same = SameRoad.compare(me, prev)
        val sameMs = (System.nanoTime() - t0) / 1e6
        val envelope = WireJson.encodeRideResult(r)
        val t1 = System.nanoTime()
        WireJson.compareSameRoad(envelope, List(20) { envelope.replace(r.summary.rideId, "01928f3e-7c1a-7b4e-9a2d-${it.toString().padStart(12, '0')}") })
        val sameJsonMs = (System.nanoTime() - t1) / 1e6
        println(
            "PERF 3h: duration ${r.summary.durations.elapsedS} s, ${r.corners.size} corners, timings ms $ms; " +
                "traces ${r.extras.cornerTraces.size} (${samples} samples, ${tracesJson} B, ${tracesJson / maxOf(1, r.extras.cornerTraces.size)} B/corner, " +
                "${"%.1f".format(tracesJson.toDouble() / samples)} B/sample, truncated ${r.extras.cornerTracesTruncated}); extras ${extrasJson.length} B; " +
                "summary ${summaryJson.length} B; same road vs 20: ${"%.1f".format(sameMs)} ms (${same.runs.size} runs, ${same.runs.firstOrNull()?.corners?.size} corners), " +
                "from JSON ${"%.1f".format(sameJsonMs)} ms, envelope ${envelope.length} B",
        )
        assertTrue(t.values.sum() / 1e6 < 2000, "v1.9 analyses $ms ms")
    }
}
