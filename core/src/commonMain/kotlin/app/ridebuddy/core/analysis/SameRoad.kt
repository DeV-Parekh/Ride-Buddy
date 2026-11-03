package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.PolylineEncoder
import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.math.wrapPi
import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LatLon
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.TurnDirection
import kotlinx.serialization.Serializable
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

// ---------------------------------------------------------------------------------------------- output (CONTRACTS §5.6)

/** How a metric compares with the previous run. */
@Serializable
enum class SameRoadChange {
    /** Current − previous > 2·√(sd₁² + sd₂²), both values at least MEDIUM. */
    HIGHER,
    LOWER,
    /** The difference is within 2σ of the combined uncertainty. */
    NO_CLEAR_CHANGE,
    /** A value, its sd or its confidence (≥ MEDIUM) is missing on either side. */
    NOT_COMPARABLE,
}

/** One metric of a matched corner on this run and on the previous run (rider's own comparison only). */
@Serializable
data class SameRoadComparison(
    val current: MeasuredValue,
    val previous: MeasuredValue,
    /** current − previous, in the unit of the field name; null when either value is missing. */
    val delta: Double?,
    /** 1σ of [delta]: √(sd₁² + sd₂²) (errors of the same phone on the same road are not negatively correlated). */
    val deltaSd: Double?,
    val change: SameRoadChange,
)

@Serializable
data class SameRoadBraking(
    val current: BrakingPattern,
    val previous: BrakingPattern,
    val currentBrakedInCorner: Boolean,
    val previousBrakedInCorner: Boolean,
    /** The pattern differs (both corners at least MEDIUM confidence). */
    val changed: Boolean,
)

/** A corner of this ride matched to a corner of a previous ride (same direction, apexes ≤ 25 m, on a matched stretch). */
@Serializable
data class SameRoadCorner(
    val cornerIndex: Int,
    val previousCornerIndex: Int,
    val direction: TurnDirection,
    val apexDistanceM: Double,
    /** The lower of the two corners' confidences. */
    val confidence: Confidence,
    val entrySpeedMps: SameRoadComparison,
    val apexSpeedMps: SameRoadComparison,
    val exitSpeedMps: SameRoadComparison,
    /** Apex speed / entry speed: how much speed the corner took, independent of the speed level. */
    val apexToEntrySpeedRatio: SameRoadComparison,
    val maxLeanRad: SameRoadComparison,
    val maxBikeLeanRad: SameRoadComparison,
    val maxDecelMps2: SameRoadComparison,
    val exitAccelMps2: SameRoadComparison,
    val smoothnessScore: SameRoadComparison,
    val braking: SameRoadBraking,
    /** Any comparison above is HIGHER/LOWER or the braking pattern changed. */
    val changed: Boolean,
)

/** A stretch of road both rides covered in the same direction (distances along each ride's simplified route). */
@Serializable
data class SameRoadStretch(
    val startM: Double,
    val endM: Double,
    val lengthM: Double,
    val previousStartM: Double,
    val previousEndM: Double,
    /** Largest distance between the two paths over the stretch (an upper bound of their Fréchet distance + 10 m). */
    val maxDeviationM: Double,
)

@Serializable
data class SameRoadRun(
    val previousRideId: String,
    val previousStartedAt: String?,
    val stretches: List<SameRoadStretch>,
    val matchedLengthM: Double,
    val corners: List<SameRoadCorner>,
    val changedCornerCount: Int,
)

/**
 * Result of [SameRoad.compare] (CONTRACTS §5.6, v1.9). Previous rides appear newest first (time order, never a
 * ranking); rides without a matched stretch are left out. There are no run times and no "fastest" anything.
 */
@Serializable
data class SameRoadResult(
    val schemaVersion: Int = 1,
    val rideId: String,
    val runs: List<SameRoadRun>,
    /** Previous rides considered (after the cap of [SameRoad.MAX_PREVIOUS], newest first). */
    val comparedRideCount: Int,
)

/**
 * Same road vs your own past runs (feature A3, docs/research/features.md §3.5, docs/research/core.md §15.4). Pure:
 * the app passes this ride and the rider's previous rides from local storage.
 *
 * **Road matching.** This ride's simplified route is resampled every [STEP_M]. Each point is matched to the nearest
 * point of the previous route within [MATCH_TOLERANCE_M] whose direction differs by ≤ [MAX_HEADING_DIFF_RAD]
 * (direction-aware: the same road ridden the other way does not match), preferring the candidate that continues
 * the previous match (monotone progress along both routes, so loops and out-and-back roads pair correctly). Runs of
 * matched points with non-decreasing progress, allowing [MAX_GAP_POINTS] unmatched points in a row (≤ 140 m, e.g. a GNSS gap drawn as a chord), form a stretch; a stretch
 * counts from [MIN_STRETCH_M]. The pairing is a monotone coupling of the two paths with every pair within the
 * tolerance, so the stretches' Fréchet distance is at most [MATCH_TOLERANCE_M] plus the resampling step.
 *
 * **Corner matching.** Same direction, on the same matched stretch, and apexes ≤ [APEX_TOLERANCE_M] apart (CONTRACTS
 * §5.3 repeat rule) or entry–exit spans overlapping by ≥ half the shorter span (on a long arc the apex can fall
 * anywhere on it); one-to-one, nearest apex first.
 *
 * **Changes.** A metric is HIGHER/LOWER only when |Δ| > 2·√(sd₁² + sd₂²) and both values are at least MEDIUM; the
 * corner score has no per-corner sd, so [CORNER_SCORE_SD] (the simulated repeat-run spread) is used for both sides.
 */
object SameRoad {
    const val STEP_M = 20.0
    const val MATCH_TOLERANCE_M = 30.0
    const val MAX_HEADING_DIFF_RAD = PI / 3
    const val MIN_STRETCH_M = 2000.0
    const val MAX_GAP_POINTS = 7
    const val MAX_SKIP_M = 150.0
    const val APEX_TOLERANCE_M = 25.0
    const val MAX_PREVIOUS = 50
    /** 1σ of one corner's smoothness score between repeat runs of the same corner (simulation, core.md §15.4). */
    const val CORNER_SCORE_SD = 10.0
    /** 1σ of where the corner detector places entry and exit in time (simulation: RMS ≤ 0.5 s, core README §4). */
    const val TIMING_SD_S = 0.5
    private const val CELL_M = 60.0

    /** One ride as the matcher needs it: its simplified route (`extras.route` or the decoded `summary.route`) and corners. */
    data class Ride(val rideId: String, val startedAt: String?, val route: List<LatLon>, val corners: List<Corner>)

    /** A ride from its summary (route decoded from `summary.route.polyline`) and its corners. */
    fun rideOf(summary: RideSummary, corners: List<Corner>): Ride = Ride(
        summary.rideId, summary.startedAt,
        summary.route?.polyline?.let { PolylineEncoder.decode(it).map { p -> LatLon(p.first, p.second) } } ?: emptyList(),
        corners,
    )

    fun compare(current: Ride, previous: List<Ride>): SameRoadResult {
        val prev = previous.filter { it.rideId != current.rideId }.sortedByDescending { it.startedAt ?: "" }.take(MAX_PREVIOUS)
        if (current.route.size < 2) return SameRoadResult(rideId = current.rideId, runs = emptyList(), comparedRideCount = prev.size)
        val origin = current.route.first()
        val proj = Projection(origin.lat, origin.lon)
        val cur = Path.of(current.route.map { proj.xy(it) })
        val dense = cur.resample(STEP_M)
        val denseGrid = Grid<Int>().apply { dense.forEachIndexed { i, p -> add(p.x, p.y, p.x, p.y, i) } }
        val runs = ArrayList<SameRoadRun>()
        for (other in prev) {
            if (other.route.size < 2) continue
            val path = Path.of(other.route.map { proj.xy(it) })
            if (!bboxNear(cur, path)) continue
            val stretches = stretches(dense, path)
            if (stretches.isEmpty()) continue
            val corners = matchCorners(current, other, proj, dense, denseGrid, stretches)
            runs.add(
                SameRoadRun(
                    previousRideId = other.rideId,
                    previousStartedAt = other.startedAt,
                    stretches = stretches.map { it.out },
                    matchedLengthM = round1(stretches.sumOf { it.out.lengthM }),
                    corners = corners,
                    changedCornerCount = corners.count { it.changed },
                ),
            )
        }
        return SameRoadResult(rideId = current.rideId, runs = runs, comparedRideCount = prev.size)
    }

    // ------------------------------------------------------------------------------------------ geometry

    private class Xy(val x: Double, val y: Double)

    /** Local tangent-plane projection at the origin (WGS84 radii); error < 0.5 % within 100 km. */
    private class Projection(private val lat0: Double, private val lon0: Double) {
        private val kN = Wgs84.meridianRadius(lat0 * PI / 180) * PI / 180
        private val kE = Wgs84.primeVerticalRadius(lat0 * PI / 180) * kotlin.math.cos(lat0 * PI / 180) * PI / 180
        fun xy(p: LatLon) = Xy((p.lon - lon0) * kE, (p.lat - lat0) * kN)
        fun xy(lat: Double, lon: Double) = Xy((lon - lon0) * kE, (lat - lat0) * kN)
    }

    /** A polyline with cumulative distance and segment headings (atan2(dy, dx)). */
    private class Path(val pts: List<Xy>, val cum: DoubleArray, val heading: DoubleArray) {
        val minX = pts.minOf { it.x }
        val maxX = pts.maxOf { it.x }
        val minY = pts.minOf { it.y }
        val maxY = pts.maxOf { it.y }
        val grid: Grid<Int> by lazy {
            Grid<Int>().apply {
                for (j in 0 until pts.size - 1) add(min(pts[j].x, pts[j + 1].x), min(pts[j].y, pts[j + 1].y), max(pts[j].x, pts[j + 1].x), max(pts[j].y, pts[j + 1].y), j)
            }
        }

        fun resample(step: Double): List<Dense> {
            val out = ArrayList<Dense>()
            val total = cum.last()
            var s = 0.0
            var j = 0
            while (s <= total) {
                while (j < pts.size - 2 && cum[j + 1] < s) j++
                val segLen = cum[j + 1] - cum[j]
                val f = if (segLen > 0) ((s - cum[j]) / segLen).coerceIn(0.0, 1.0) else 0.0
                out.add(Dense(pts[j].x + (pts[j + 1].x - pts[j].x) * f, pts[j].y + (pts[j + 1].y - pts[j].y) * f, s, heading[j]))
                s += step
            }
            return out
        }

        companion object {
            fun of(raw: List<Xy>): Path {
                // Drop repeated points (zero-length segments have no heading).
                val pts = ArrayList<Xy>()
                for (p in raw) if (pts.isEmpty() || hypot(p.x - pts.last().x, p.y - pts.last().y) > 0.01) pts.add(p)
                if (pts.size < 2) pts.add(Xy(pts[0].x + 0.01, pts[0].y))
                val cum = DoubleArray(pts.size)
                val heading = DoubleArray(pts.size - 1)
                for (j in 1 until pts.size) {
                    cum[j] = cum[j - 1] + hypot(pts[j].x - pts[j - 1].x, pts[j].y - pts[j - 1].y)
                    heading[j - 1] = atan2(pts[j].y - pts[j - 1].y, pts[j].x - pts[j - 1].x)
                }
                return Path(pts, cum, heading)
            }
        }
    }

    private class Dense(val x: Double, val y: Double, val s: Double, val heading: Double)

    /** Uniform grid of axis-aligned boxes (cell [CELL_M]). */
    private class Grid<T> {
        private val cells = HashMap<Long, MutableList<T>>()
        private fun key(ix: Int, iy: Int): Long = (ix.toLong() shl 32) xor (iy.toLong() and 0xffffffffL)
        private fun ix(x: Double) = floor(x / CELL_M).toInt()
        fun add(x0: Double, y0: Double, x1: Double, y1: Double, item: T) {
            for (i in ix(x0)..ix(x1)) for (j in ix(y0)..ix(y1)) cells.getOrPut(key(i, j)) { ArrayList(2) }.add(item)
        }
        fun near(x: Double, y: Double, r: Double, out: MutableSet<T>) {
            out.clear()
            for (i in ix(x - r)..ix(x + r)) for (j in ix(y - r)..ix(y + r)) cells[key(i, j)]?.let { out.addAll(it) }
        }
    }

    private fun bboxNear(a: Path, b: Path): Boolean {
        val m = MATCH_TOLERANCE_M
        return a.minX - m <= b.maxX && b.minX - m <= a.maxX && a.minY - m <= b.maxY && b.minY - m <= a.maxY
    }

    /** Closest point of segment j of [p] to (x, y): distance and arc-length parameter along [p]. */
    private fun project(p: Path, j: Int, x: Double, y: Double): Pair<Double, Double> {
        val a = p.pts[j]
        val b = p.pts[j + 1]
        val dx = b.x - a.x
        val dy = b.y - a.y
        val l2 = dx * dx + dy * dy
        val f = if (l2 > 0) (((x - a.x) * dx + (y - a.y) * dy) / l2).coerceIn(0.0, 1.0) else 0.0
        val px = a.x + dx * f
        val py = a.y + dy * f
        return Pair(hypot(x - px, y - py), p.cum[j] + f * sqrt(l2))
    }

    private class Stretch(val out: SameRoadStretch, val fromK: Int, val toK: Int)

    private fun stretches(dense: List<Dense>, path: Path): List<Stretch> {
        val m = dense.size
        val u = DoubleArray(m) { Double.NaN }
        val dev = DoubleArray(m) { Double.NaN }
        val cand = HashSet<Int>()
        var lastU = Double.NaN
        var lastK = -1
        for (k in 0 until m) {
            val d = dense[k]
            path.grid.near(d.x, d.y, MATCH_TOLERANCE_M, cand)
            var bestU = Double.NaN
            var bestScore = Double.POSITIVE_INFINITY
            var bestDist = Double.NaN
            for (j in cand) {
                if (abs(wrapPi(path.heading[j] - d.heading)) > MAX_HEADING_DIFF_RAD) continue
                val (dist, uj) = project(path, j, d.x, d.y)
                if (dist > MATCH_TOLERANCE_M) continue
                // Continue the previous pairing when there is one (expected progress ≈ the step), else the nearest.
                val score = if (!lastU.isNaN() && k - lastK <= MAX_GAP_POINTS + 1) abs(uj - (lastU + (k - lastK) * STEP_M)) + dist else dist
                if (score < bestScore) { bestScore = score; bestU = uj; bestDist = dist }
            }
            if (!bestU.isNaN()) {
                u[k] = bestU
                dev[k] = bestDist
                lastU = bestU
                lastK = k
            }
        }
        // Runs with monotone progress.
        val out = ArrayList<Stretch>()
        var k = 0
        while (k < m) {
            if (u[k].isNaN()) { k++; continue }
            val start = k
            var end = k
            var maxDev = dev[k]
            var j = k + 1
            var gap = 0
            while (j < m) {
                if (u[j].isNaN()) {
                    gap++
                    if (gap > MAX_GAP_POINTS) break
                    j++
                    continue
                }
                val steps = j - end
                val du = u[j] - u[end]
                // Forward jumps up to MAX_SKIP_M: a GNSS detour or spike on the other route (it is longer there); a lap
                // of a loop is longer than that, so a loop never pairs with its own second pass.
                if (du < -10.0 || du > steps * STEP_M * 1.5 + MAX_SKIP_M) break
                end = j
                gap = 0
                maxDev = max(maxDev, dev[j])
                j++
            }
            val len = dense[end].s - dense[start].s
            if (len >= MIN_STRETCH_M) {
                out.add(
                    Stretch(
                        SameRoadStretch(
                            round1(dense[start].s), round1(dense[end].s), round1(len), round1(u[start]), round1(u[end]), round1(maxDev),
                        ),
                        start, end,
                    ),
                )
            }
            k = end + 1
        }
        return out
    }

    // ------------------------------------------------------------------------------------------ corners

    /** A corner placed on this ride's resampled route: along-road position of entry, apex and exit, and its stretch. */
    private class Placed(val sEntry: Double, val sApex: Double, val sExit: Double, val stretch: Int, val apex: Xy?)

    private fun place(c: Corner, proj: Projection, dense: List<Dense>, denseGrid: Grid<Int>, stretches: List<Stretch>, tmp: HashSet<Int>): Placed? {
        fun s(lat: Double?, lon: Double?): Pair<Double, Int>? {
            if (lat == null || lon == null) return null
            val p = proj.xy(lat, lon)
            denseGrid.near(p.x, p.y, MATCH_TOLERANCE_M + STEP_M, tmp)
            val k = tmp.minByOrNull { hypot(dense[it].x - p.x, dense[it].y - p.y) } ?: return null
            if (hypot(dense[k].x - p.x, dense[k].y - p.y) > MATCH_TOLERANCE_M + STEP_M) return null
            return dense[k].s to k
        }
        val apex = s(c.apex.lat, c.apex.lon)
        val entry = s(c.entry.lat, c.entry.lon)
        val exit = s(c.exit.lat, c.exit.lon)
        val mid = apex ?: if (entry != null && exit != null) ((entry.first + exit.first) / 2 to (entry.second + exit.second) / 2) else return null
        val stretch = stretches.indexOfFirst { mid.second in it.fromK..it.toK }
        if (stretch < 0) return null
        val half = c.lengthM / 2
        val sEntry = entry?.first?.takeIf { it <= mid.first } ?: (mid.first - half)
        val sExit = exit?.first?.takeIf { it >= mid.first } ?: (mid.first + half)
        return Placed(sEntry, mid.first, sExit, stretch, c.apex.lat?.let { proj.xy(it, c.apex.lon ?: return@let null) })
    }

    /**
     * Corners of the two rides on the same matched stretch, in the same direction, whose apexes are ≤ 25 m apart or
     * whose entry–exit spans along the road overlap by ≥ half the shorter one. On a long constant-radius arc every
     * point is an apex (CONTRACTS §5.2), so two runs can put the apex 50 m apart on the same corner; the span overlap
     * still pairs them. One-to-one, nearest apex along the road first.
     */
    private fun matchCorners(
        current: Ride, other: Ride, proj: Projection, dense: List<Dense>, denseGrid: Grid<Int>, stretches: List<Stretch>,
    ): List<SameRoadCorner> {
        val tmp = HashSet<Int>()
        val cur = current.corners.map { place(it, proj, dense, denseGrid, stretches, tmp) }
        val prev = other.corners.map { place(it, proj, dense, denseGrid, stretches, tmp) }
        val pairs = ArrayList<Triple<Double, Int, Int>>() // along-road apex distance, current index, previous index
        for ((ci, pc) in cur.withIndex()) {
            pc ?: continue
            val c = current.corners[ci]
            for ((pi, pp) in prev.withIndex()) {
                pp ?: continue
                val p = other.corners[pi]
                if (p.direction != c.direction || pp.stretch != pc.stretch) continue
                val apexD = if (pc.apex != null && pp.apex != null) hypot(pc.apex.x - pp.apex.x, pc.apex.y - pp.apex.y) else Double.POSITIVE_INFINITY
                val overlap = min(pc.sExit, pp.sExit) - max(pc.sEntry, pp.sEntry)
                val shorter = min(pc.sExit - pc.sEntry, pp.sExit - pp.sEntry).coerceAtLeast(1.0)
                if (apexD <= APEX_TOLERANCE_M || overlap >= 0.5 * shorter) pairs.add(Triple(abs(pc.sApex - pp.sApex), ci, pi))
            }
        }
        pairs.sortWith(compareBy({ it.first }, { it.second }, { it.third }))
        val usedC = HashSet<Int>()
        val usedP = HashSet<Int>()
        val out = ArrayList<SameRoadCorner>()
        for ((d, ci, pi) in pairs) {
            if (ci in usedC || pi in usedP) continue
            usedC.add(ci)
            usedP.add(pi)
            val a = cur[ci]!!.apex
            val b2 = prev[pi]!!.apex
            out.add(compareCorner(current.corners[ci], other.corners[pi], if (a != null && b2 != null) hypot(a.x - b2.x, a.y - b2.y) else d))
        }
        return out.sortedBy { it.cornerIndex }
    }

    private fun compareCorner(c: Corner, p: Corner, apexDistance: Double): SameRoadCorner {
        // A change can only be claimed between corners whose detection is itself reliable (from a bag, entry and exit
        // timing is coarse and the corner is LOW).
        val ok = c.confidence >= Confidence.MEDIUM && p.confidence >= Confidence.MEDIUM
        val entry = cmp(c.entry.speedMps, p.entry.speedMps, entryPlacementSd(c), entryPlacementSd(p), ok)
        // "Apex" speed is compared as the corner's slowest speed: on a long arc the apex can be placed anywhere on it
        // (CONTRACTS §5.2), and two runs placed it up to 55 m apart, 2 m/s apart in speed while braking.
        val apex = cmp(c.minSpeedMps, p.minSpeedMps, 0.0, 0.0, ok)
        val exit = cmp(c.exit.speedMps, p.exit.speedMps, exitPlacementSd(c), exitPlacementSd(p), ok)
        val ratio = cmp(ratio(c), ratio(p), ratioPlacementSd(c), ratioPlacementSd(p), ok)
        val lean = cmp(c.maxLeanRad, p.maxLeanRad, 0.0, 0.0, ok)
        val bike = cmp(c.maxBikeLeanRad ?: MeasuredValue.UNAVAILABLE, p.maxBikeLeanRad ?: MeasuredValue.UNAVAILABLE, 0.0, 0.0, ok)
        // The strongest braking around the corner is only comparable when both runs braked the same way: otherwise a
        // weak event inside one run's 5 s window is compared with the other run's real braking (the pattern change is
        // reported in `braking`).
        val samePattern = c.braking.pattern == p.braking.pattern && c.braking.pattern != BrakingPattern.NONE
        val decel = cmp(c.braking.maxDecelMps2, p.braking.maxDecelMps2, 0.0, 0.0, ok && samePattern)
        val exitAccel = cmp(c.exitAccelMps2, p.exitAccelMps2, 0.0, 0.0, ok)
        val score = cmp(scoreMv(c), scoreMv(p), 0.0, 0.0, ok)
        val braking = SameRoadBraking(
            c.braking.pattern, p.braking.pattern, c.braking.brakedInCorner, p.braking.brakedInCorner,
            changed = ok && c.braking.pattern != p.braking.pattern,
        )
        val all = listOf(entry, apex, exit, ratio, lean, bike, decel, exitAccel, score)
        return SameRoadCorner(
            cornerIndex = c.index,
            previousCornerIndex = p.index,
            direction = c.direction,
            apexDistanceM = round1(apexDistance),
            confidence = minOf(c.confidence, p.confidence),
            entrySpeedMps = entry,
            apexSpeedMps = apex,
            exitSpeedMps = exit,
            apexToEntrySpeedRatio = ratio,
            maxLeanRad = lean,
            maxBikeLeanRad = bike,
            maxDecelMps2 = decel,
            exitAccelMps2 = exitAccel,
            smoothnessScore = score,
            braking = braking,
            changed = braking.changed || all.any { it.change == SameRoadChange.HIGHER || it.change == SameRoadChange.LOWER },
        )
    }

    /**
     * Speed error from where the corner's entry was detected: the detector's timing is uncertain by ≈ [TIMING_SD_S]
     * (simulation: entry/exit RMS ≤ 0.5 s), and while the rider brakes into the corner the speed changes by the local
     * deceleration in that time. The deceleration is the larger of the braking at entry and the mean slope to the apex.
     */
    private fun entryPlacementSd(c: Corner): Double {
        val v = c.entry.speedMps.value ?: return 0.0
        val vMin = c.minSpeedMps.value ?: c.apex.speedMps.value ?: return 0.0
        val dt = max(c.apex.offsetS - c.entry.offsetS, 0.5)
        return TIMING_SD_S * max(c.braking.decelAtEntryMps2 ?: 0.0, abs(v - vMin) / dt)
    }

    /** As [entryPlacementSd] for the exit: the larger of the exit acceleration and the mean slope from the apex. */
    private fun exitPlacementSd(c: Corner): Double {
        val v = c.exit.speedMps.value ?: return 0.0
        val vMin = c.minSpeedMps.value ?: c.apex.speedMps.value ?: return 0.0
        val dt = max(c.exit.offsetS - c.apex.offsetS, 0.5)
        return TIMING_SD_S * max(abs(c.exitAccelMps2.value ?: 0.0), abs(v - vMin) / dt)
    }

    private fun ratioPlacementSd(c: Corner): Double {
        val e = c.entry.speedMps.value ?: return 0.0
        val m = c.minSpeedMps.value ?: return 0.0
        if (e < 1.0) return 0.0
        return m / e * entryPlacementSd(c) / e
    }

    /** Slowest / entry speed with first-order propagated sd; the lower confidence of the two speeds. */
    private fun ratio(c: Corner): MeasuredValue {
        val e = c.entry.speedMps
        val a = c.minSpeedMps
        val ev = e.value ?: return MeasuredValue.UNAVAILABLE
        val av = a.value ?: return MeasuredValue.UNAVAILABLE
        if (ev < 1.0) return MeasuredValue.UNAVAILABLE
        val r = av / ev
        val sd = if (e.sd == null || a.sd == null) null else r * sqrt(sq(a.sd / max(av, 0.5)) + sq(e.sd / ev))
        return MeasuredValue.of(round4(r), minOf(e.confidence!!, a.confidence!!), sd?.let(::round4))
    }

    private fun scoreMv(c: Corner): MeasuredValue {
        val s = c.smoothness.score ?: return MeasuredValue.UNAVAILABLE
        return MeasuredValue.of(s.toDouble(), c.confidence, CORNER_SCORE_SD)
    }

    /**
     * [extraCur]/[extraPrev]: placement sd added to each side's own sd in quadrature (the reported MeasuredValues stay
     * the corners' own). [comparable] false gives NOT_COMPARABLE.
     */
    private fun cmp(cur: MeasuredValue, prev: MeasuredValue, extraCur: Double, extraPrev: Double, comparable: Boolean): SameRoadComparison {
        val a = cur.value
        val b = prev.value
        if (a == null || b == null) return SameRoadComparison(cur, prev, null, null, SameRoadChange.NOT_COMPARABLE)
        val delta = round4(a - b)
        val sdA = cur.sd
        val sdB = prev.sd
        if (sdA == null || sdB == null) return SameRoadComparison(cur, prev, delta, null, SameRoadChange.NOT_COMPARABLE)
        val sd = sqrt(sdA * sdA + sdB * sdB + extraCur * extraCur + extraPrev * extraPrev)
        val ok = comparable && (cur.confidence ?: Confidence.LOW) >= Confidence.MEDIUM && (prev.confidence ?: Confidence.LOW) >= Confidence.MEDIUM
        val change = when {
            !ok -> SameRoadChange.NOT_COMPARABLE
            delta > 2 * sd -> SameRoadChange.HIGHER
            delta < -2 * sd -> SameRoadChange.LOWER
            else -> SameRoadChange.NO_CLEAR_CHANGE
        }
        return SameRoadComparison(cur, prev, delta, round4(sd), change)
    }

    private fun sq(x: Double) = x * x
    private fun round1(x: Double) = kotlin.math.round(x * 10) / 10
    private fun round4(x: Double) = kotlin.math.round(x * 10000) / 10000
}
