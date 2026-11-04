package app.ridebuddy.core.sim

import kotlin.math.PI
import kotlin.test.Test

/**
 * Placement-detector features in simulation (a development tool, not an assertion suite): per-window residual rotation,
 * down-vector spread and vibration for each placement, to compare with the field values in docs/research/field-test-1.md.
 * Run with: RB_PLACEMENT_SURVEY=1 [RB_SEEDS=3] ./gradlew jvmTest --tests '*PlacementSurvey*' --rerun -i
 */
class PlacementSurvey {
    @Test
    fun survey() {
        System.getenv("RB_PLACEMENT_SURVEY") ?: return
        val seeds = (System.getenv("RB_SEEDS") ?: "3").toInt()
        for (p in SimPlacement.entries) for (seed in 1..seeds.toLong()) {
            val run = SimRuns.twisty(p, seed)
            val log = run.processor.pipelineForTest.placementDetector.windowLog
            val rot = log.mapNotNull { it.features.residualRotationRadps }.sorted()
            val spread = log.mapNotNull { it.features.downSpreadRad?.let { s -> s * 180 / PI } }.sorted()
            val hf = log.map { it.features.hfRmsMps2 }.sorted()
            fun q(x: List<Double>, f: Double) = if (x.isEmpty()) Double.NaN else x[((x.size - 1) * f).toInt()]
            if (System.getenv("RB_WINDOWS") != null) for (w in log) println(
                "PW %s %.0f rot=%s spread=%s vote=%s -> %s".format(
                    p, w.ridingS, w.features.residualRotationRadps?.let { "%.3f".format(it) }, w.features.downSpreadRad?.let { "%.2f".format(it * 180 / PI) },
                    w.vote, w.placementAfter,
                ),
            )
            println(
                "PS %s seed=%d windows=%d rot min/med/max %.3f/%.3f/%.3f spread %.2f/%.2f/%.2f° hf %.2f/%.2f/%.2f -> %s".format(
                    p, seed, log.size, q(rot, 0.0), q(rot, 0.5), q(rot, 1.0), q(spread, 0.0), q(spread, 0.5), q(spread, 1.0),
                    q(hf, 0.0), q(hf, 0.5), q(hf, 1.0), run.result.summary.placement,
                ),
            )
        }
    }
}
