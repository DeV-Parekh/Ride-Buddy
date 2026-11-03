package app.ridebuddy.core.scenario

import app.ridebuddy.core.RideResult
import app.ridebuddy.core.WireJson
import app.ridebuddy.core.analysis.SameRoad
import app.ridebuddy.core.analysis.SameRoadChange
import app.ridebuddy.core.analysis.SameRoadCorner
import app.ridebuddy.core.analysis.SameRoadResult
import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.sim.Route
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.abs
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Same road vs own past runs (A3): the same road ridden several times, one run with a slower corner. */
class SameRoadTest {
    /**
     * 16 corners (30–90 m radius) joined by straights of fixed length, starting from the same point and heading on
     * every run. [slowCorner] takes that corner at 80 % of its speed; the braking and acceleration around it are
     * longer, and the straight before it is shortened by the same distance, so the road itself is unchanged.
     */
    private fun road(routeSeed: Long, slowCorner: Int? = null, factor: Double = 0.8): Route {
        val r = DeterministicRandom(routeSeed)
        val cruise = 14.0
        val b = RouteBuilder().pullAway(cruise).straight(20.0)
        repeat(16) { i ->
            val radius = listOf(30.0, 45.0, 60.0, 90.0)[r.nextInt(4)]
            val angle = r.uniform(50.0, 120.0)
            val right = r.nextDouble() < 0.5
            val straightM = cruise * r.uniform(8.0, 14.0)
            var vc = sqrt(3.5 * radius).coerceIn(8.0, 13.0)
            if (i == slowCorner) vc *= factor
            val dDec = (cruise + vc) / 2 * ((cruise - vc) / 2.5 + 0.5)
            val dAcc = (cruise + vc) / 2 * ((cruise - vc) / 1.5 + 0.6)
            b.straight((straightM - dDec - dAcc) / cruise).speedTo(vc, 2.5, 0.5).corner(radius, angle, right, 1.0).speedTo(cruise, 1.5, 0.6)
        }
        return b.straight(10.0).speedTo(0.0, 2.5, 0.5).stop(5.0).build()
    }

    private val options = SimOptions(placement = SimPlacement.THIGH, initialHeadingRad = 0.9)
    private val cache = HashMap<String, RideResult>()
    private fun ride(routeSeed: Long, simSeed: Long, slowCorner: Int? = null, factor: Double = 0.8, placement: SimPlacement = SimPlacement.THIGH): RideResult =
        cache.getOrPut("$routeSeed/$simSeed/$slowCorner/$factor/$placement") {
            SimHarness.run(road(routeSeed, slowCorner, factor), options.copy(placement = placement), simSeed).result
        }

    @Test
    fun aTenPercentSlowerCornerIsDetectedInEveryPocketAndOnTheMount() {
        for (p in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET)) for ((x, y) in listOf(61L to 63L, 64L to 66L)) {
            val before = ride(77, x, placement = p)
            val after = ride(77, y, slowCorner = 10, factor = 0.9, placement = p)
            val run = SameRoad.compare(sr(after), listOf(sr(before))).runs.single()
            val target = run.corners.single { it.cornerIndex == 10 }
            assertEquals(SameRoadChange.LOWER, target.apexSpeedMps.change, "$p $x/$y slowest speed ${target.apexSpeedMps}")
            val others = run.corners.filter { it.cornerIndex != 10 && it.changed }
            assertTrue(others.isEmpty(), "$p $x/$y unchanged corners flagged: ${others.map { it.cornerIndex }}")
        }
    }

    private fun sr(r: RideResult) = SameRoad.rideOf(r.summary, r.corners)

    private fun speedChanged(c: SameRoadCorner) = listOf(c.entrySpeedMps, c.apexSpeedMps, c.exitSpeedMps).any { it.change == SameRoadChange.HIGHER || it.change == SameRoadChange.LOWER }

    @Test
    fun theSameRoadMatchesEveryCornerAndOnlyTheSlowedCornerChanges() {
        val a = ride(77, 61)
        val b = ride(77, 62)
        val c = ride(77, 63, slowCorner = 6)
        val same = SameRoad.compare(sr(b), listOf(sr(a)))
        assertEquals(1, same.runs.size)
        val run = same.runs.single()
        val routeLen = b.extras.route.zipWithNext { p, q -> app.ridebuddy.core.math.Wgs84.stepDistance(p.lat, p.lon, q.lat, q.lon) }.sum()
        assertTrue(run.matchedLengthM >= 0.9 * routeLen, "matched ${run.matchedLengthM} of $routeLen m")
        assertTrue(run.stretches.all { it.maxDeviationM <= SameRoad.MATCH_TOLERANCE_M })
        // A corner without any GNSS position on either run (fixes rejected around it) cannot be placed on the road.
        fun placed(c: app.ridebuddy.core.model.Corner) = c.apex.lat != null || (c.entry.lat != null && c.exit.lat != null)
        fun matchable(x: RideResult, y: RideResult) = x.corners.indices.count { placed(x.corners[it]) && y.corners.getOrNull(it)?.let(::placed) == true }
        assertEquals(matchable(b, a), run.corners.size, "every placeable corner matched: ${run.corners.map { it.cornerIndex }}")
        assertTrue(matchable(b, a) >= 14, "placeable ${matchable(b, a)}")
        assertTrue(run.corners.all { it.cornerIndex == it.previousCornerIndex }, "pairs ${run.corners.map { it.cornerIndex to it.previousCornerIndex }}")
        println("A3 apex distances ${run.corners.map { it.apexDistanceM }}")
        val falseSame = run.corners.count { speedChanged(it) }
        val anyChangedSame = run.corners.count { it.changed }

        val slowed = SameRoad.compare(sr(c), listOf(sr(a))).runs.single()
        assertEquals(matchable(c, a), slowed.corners.size, "every placeable corner matched with the slowed corner")
        val target = slowed.corners.single { it.cornerIndex == 6 }
        assertEquals(SameRoadChange.LOWER, target.apexSpeedMps.change, "slowed corner apex speed ${target.apexSpeedMps}")
        // Entry speed is measured while braking into the corner, so where the detector puts the entry adds up to
        // 0.5 s × the deceleration to its sd; it may or may not clear 2σ.
        assertTrue(target.entrySpeedMps.change in setOf(SameRoadChange.LOWER, SameRoadChange.NO_CLEAR_CHANGE), "slowed corner entry speed ${target.entrySpeedMps}")
        assertTrue(target.changed)
        val others = slowed.corners.filter { it.cornerIndex != 6 }
        val falseSlowed = others.count { speedChanged(it) }
        val anyChangedSlowed = others.count { it.changed }
        println("A3 same road: ${run.corners.size} corners matched; speed changes flagged on identical runs: $falseSame, any metric: $anyChangedSame; slowed run, other corners: speed $falseSlowed, any $anyChangedSlowed")
        // Identical riding: no corner speed may be flagged; across all nine metrics at most one corner in 16 (2σ rule).
        assertEquals(0, falseSame + falseSlowed, "speed flagged on unchanged corners")
        assertTrue(anyChangedSame <= 1 && anyChangedSlowed <= 1, "metrics flagged on unchanged corners: $anyChangedSame, $anyChangedSlowed")
    }

    @Test
    fun cornerScoreRepeatSpreadIsCoveredByTheAssumedSd() {
        val diffs = ArrayList<Double>()
        for ((x, y) in listOf(61L to 62L, 61L to 64L, 62L to 64L)) {
            val run = SameRoad.compare(sr(ride(77, y)), listOf(sr(ride(77, x)))).runs.single()
            run.corners.mapNotNull { it.smoothnessScore.delta }.forEach { diffs.add(it) }
        }
        val sdOne = sqrt(diffs.sumOf { it * it } / diffs.size / 2)
        println("A3 corner score repeat-run sd ${sdOne} (assumed ${SameRoad.CORNER_SCORE_SD}), n=${diffs.size}")
        assertTrue(sdOne <= SameRoad.CORNER_SCORE_SD, "measured repeat sd $sdOne")
    }

    @Test
    fun aDifferentRoadOrTheSameRoadReversedDoesNotMatch() {
        val a = ride(77, 61)
        val other = ride(78, 65)
        val res = SameRoad.compare(sr(other), listOf(sr(a)))
        assertTrue(res.runs.isEmpty(), "different road matched: ${res.runs.map { it.stretches }}")
        val reversed = sr(a).let { it.copy(rideId = "01928f3e-7c1a-7b4e-9a2d-00000000beef", route = it.route.reversed()) }
        assertTrue(SameRoad.compare(reversed, listOf(sr(a))).runs.isEmpty(), "reversed road must not match (direction-aware)")
        assertTrue(SameRoad.compare(sr(a), listOf(sr(a))).runs.isEmpty(), "a ride is never compared with itself")
    }

    @Test
    fun jsonEntryPointSkipsUnreadableRidesAndKeepsNoRanking() {
        val a = ride(77, 61)
        val b = ride(77, 62)
        val json = WireJson.compareSameRoad(WireJson.encodeRideResult(b), listOf(WireJson.encodeRideResult(a), "{not json", "{}"))
        val res = RideJson.decodeFromString(SameRoadResult.serializer(), json)
        assertEquals(1, res.runs.size)
        assertEquals(a.summary.rideId, res.runs.single().previousRideId)
        for (k in listOf("rank", "fastest", "best", "time")) assertTrue(!json.contains("\"$k"), "no '$k' field")
        // Previous runs are listed newest first.
        val older = sr(a).copy(rideId = "01928f3e-7c1a-7b4e-9a2d-00000000aaaa", startedAt = "2020-01-01T00:00:00.000Z")
        val order = SameRoad.compare(sr(b), listOf(older, sr(a))).runs.map { it.previousRideId }
        assertEquals(listOf(a.summary.rideId, older.rideId), order)
        assertTrue(abs(res.runs.single().matchedLengthM) > 0)
    }
}
