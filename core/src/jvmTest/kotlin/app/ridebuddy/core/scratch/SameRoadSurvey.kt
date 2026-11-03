package app.ridebuddy.core.scratch

import app.ridebuddy.core.analysis.SameRoad
import app.ridebuddy.core.analysis.SameRoadChange
import app.ridebuddy.core.sim.*
import kotlin.test.Test

class SameRoadSurvey {
    @Test
    fun survey() {
        if (System.getenv("RB_SCRATCH") == null) return
        val seeds = (System.getenv("RB_N") ?: "6").toInt()
        val flags = HashMap<String, Int>()
        var corners = 0
        var pairs = 0
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET, SimPlacement.BAG)) {
            val o = SimOptions(placement = p, initialHeadingRad = 0.9)
            val runs = (0 until seeds).map { SimHarness.run(Scenarios.twisty(61, 8), o, 100L + it).result }
            for (k in 1 until runs.size) {
                val res = SameRoad.compare(SameRoad.rideOf(runs[k].summary, runs[k].corners), listOf(SameRoad.rideOf(runs[k - 1].summary, runs[k - 1].corners)))
                pairs++
                for (c in res.runs.flatMap { it.corners }) {
                    corners++
                    val m = mapOf("entry" to c.entrySpeedMps, "apex" to c.apexSpeedMps, "exit" to c.exitSpeedMps, "ratio" to c.apexToEntrySpeedRatio,
                        "lean" to c.maxLeanRad, "bike" to c.maxBikeLeanRad, "decel" to c.maxDecelMps2, "exitAcc" to c.exitAccelMps2, "score" to c.smoothnessScore)
                    for ((k2, v) in m) if (v.change == SameRoadChange.HIGHER || v.change == SameRoadChange.LOWER) {
                        flags[k2] = (flags[k2] ?: 0) + 1
                        println("FLAG $p ${runs[k].summary.rideId.takeLast(3)} c${c.cornerIndex} $k2 ${v.current.value} vs ${v.previous.value} d=${v.delta} sd=${v.deltaSd}")
                    }
                    if (c.braking.changed) { flags["braking"] = (flags["braking"] ?: 0) + 1; println("FLAG $p c${c.cornerIndex} braking ${c.braking}") }
                }
                if (res.runs.isEmpty()) println("NOMATCH $p pair $k")
            }
        }
        println("SURVEY pairs=$pairs corners=$corners flags=$flags")
    }
}
