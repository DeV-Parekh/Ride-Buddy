package app.ridebuddy.core.scenario

import app.ridebuddy.core.analysis.SameRoad
import app.ridebuddy.core.analysis.SameRoadChange
import app.ridebuddy.core.analysis.SameRoadCorner
import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Same road, unchanged riding (CONTRACTS §5.6 change rule): consecutive seed pairs of the same simulated road in every
 * placement must flag no HIGHER/LOWER and no braking change. `RB_SAMEROAD_LONG=1` adds two longer roads (30 and 20
 * corners, 10 pairs per placement each).
 */
class SameRoadFalseChangeTest {
    private fun flagged(c: SameRoadCorner): List<String> {
        val m = mapOf(
            "entrySpeed" to c.entrySpeedMps, "apexSpeed" to c.apexSpeedMps, "exitSpeed" to c.exitSpeedMps,
            "ratio" to c.apexToEntrySpeedRatio, "lean" to c.maxLeanRad, "bikeLean" to c.maxBikeLeanRad,
            "decel" to c.maxDecelMps2, "exitAccel" to c.exitAccelMps2, "score" to c.smoothnessScore,
        )
        val out = m.filterValues { it.change == SameRoadChange.HIGHER || it.change == SameRoadChange.LOWER }
            .map { (k, v) -> "c${c.cornerIndex}/p${c.previousCornerIndex} $k ${v.current.value} vs ${v.previous.value} (2σ ${v.deltaSd?.let { 2 * it }})" }
        return if (c.braking.changed) out + "c${c.cornerIndex} braking ${c.braking.previous}→${c.braking.current}" else out
    }

    private fun survey(route: Long, corners: Int, seeds: Int): Triple<Int, Int, List<String>> {
        var pairs = 0
        var matched = 0
        val flags = ArrayList<String>()
        for (p in SimPlacement.entries) {
            val o = SimOptions(placement = p, initialHeadingRad = 0.9)
            val runs = (0 until seeds).map { SimHarness.run(Scenarios.twisty(route, corners), o, 100L + it).result }
            for (k in 1 until runs.size) {
                val res = SameRoad.compare(SameRoad.rideOf(runs[k].summary, runs[k].corners), listOf(SameRoad.rideOf(runs[k - 1].summary, runs[k - 1].corners)))
                pairs++
                assertEquals(1, res.runs.size, "$p seeds ${99 + k}/${100 + k}: the same road must match")
                val cs = res.runs.single().corners
                matched += cs.size
                cs.flatMap(::flagged).forEach { flags.add("$p ${100 + k}: $it") }
            }
        }
        return Triple(pairs, matched, flags)
    }

    @Test
    fun unchangedRidingFlagsNothingInAnyPlacement() {
        val (pairs, matched, flags) = survey(61, 8, 21)
        println("A3 false-change survey twisty(61, 8): $pairs pairs, $matched matched corners, ${flags.size} flags $flags")
        assertEquals(80, pairs)
        assertTrue(flags.isEmpty(), "false changes: $flags")
    }

    /** The engine fixture's pair (twisty(61, 8), thigh, seeds 61 and 62) once flagged corner 3's apex speed. */
    @Test
    fun theEngineFixturePairFlagsNothing() {
        val o = SimOptions(placement = SimPlacement.THIGH, initialHeadingRad = 0.9)
        val a = SimHarness.run(Scenarios.twisty(61, 8), o, 61).result
        val b = SimHarness.run(Scenarios.twisty(61, 8), o, 62).result
        val run = SameRoad.compare(SameRoad.rideOf(b.summary, b.corners), listOf(SameRoad.rideOf(a.summary, a.corners))).runs.single()
        val flags = run.corners.flatMap(::flagged)
        assertTrue(flags.isEmpty(), "false changes: $flags")
        assertEquals(0, run.changedCornerCount)
    }

    @Test
    fun longerRoadsFlagNothing() {
        if (System.getenv("RB_SAMEROAD_LONG") != "1") return
        for ((route, corners) in listOf(64L to 30, 65L to 20)) {
            val (pairs, matched, flags) = survey(route, corners, 11)
            println("A3 false-change survey twisty($route, $corners): $pairs pairs, $matched matched corners, ${flags.size} flags $flags")
            assertTrue(flags.isEmpty(), "false changes: $flags")
        }
    }

    /** With the default per-seed heading the simulator lays the same program on a rotated road: a different road. */
    @Test
    fun randomHeadingsAreDifferentRoadsInTheSimulator() {
        val o = SimOptions(placement = SimPlacement.THIGH)
        val a = SimHarness.run(Scenarios.twisty(61, 8), o, 101).result
        val b = SimHarness.run(Scenarios.twisty(61, 8), o, 102).result
        val endGap = Wgs84.stepDistance(a.summary.route!!.end.lat, a.summary.route!!.end.lon, b.summary.route!!.end.lat, b.summary.route!!.end.lon)
        println("A3 random headings: the two rides end ${endGap.toInt()} m apart")
        assertTrue(endGap > 500, "the two rides end $endGap m apart: they are different roads")
        assertTrue(SameRoad.compare(SameRoad.rideOf(b.summary, b.corners), listOf(SameRoad.rideOf(a.summary, a.corners))).runs.isEmpty())
    }
}
