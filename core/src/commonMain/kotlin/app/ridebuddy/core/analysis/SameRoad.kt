package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.PolylineEncoder
import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.math.wrapPi
import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LatLon
import app.ridebuddy.core.model.LeanMethod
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
    /** The corner's slowest speed (`Corner.minSpeedMps`): unlike the apex point it does not depend on where on a long arc the apex fell. */
    val apexSpeedMps: SameRoadComparison,
    val exitSpeedMps: SameRoadComparison,
    /** Slowest speed / entry speed: how much speed the corner took, independent of the speed level. */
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
 * matched points with non-decreasing progress, allowing [MAX_GAP_POINTS] unmatched points in a row (≤ 140 m, e.g. a
 * GNSS gap drawn as a chord), forward skips up to [MAX_SKIP_M] and steps back up to the tolerance (a GNSS detour on
 * either route), form a stretch; a stretch counts from [MIN_STRETCH_M]. Every pair is within the tolerance, so the
 * stretches' Fréchet distance is at most [MATCH_TOLERANCE_M] plus the step (2× the tolerance across a detour).
 * Each ride's corners are placed on its own route in time order (a road passed twice keeps its passes apart), and
 * the previous ride's corners reach this route through the stretch's coupling.
 *
 * **Corner matching.** Same direction, on the same matched stretch, and apexes ≤ [APEX_TOLERANCE_M] apart (CONTRACTS
 * §5.3 repeat rule) or entry–exit spans overlapping by ≥ half the shorter span (on a long arc the apex can fall
 * anywhere on it); one-to-one, nearest apex first.
 *
 * **Changes.** A metric is HIGHER/LOWER only when |Δ| > 2·σ and both values and both corners are at least MEDIUM.
 * σ² = sd₁² + sd₂² + the placement terms: speeds use the slowest speed for the apex, a per-side floor of
 * [SPEED_SD_FLOOR], and [TIMING_SD_S] × the local speed change at entry and exit (where the detector puts them);
 * braking peaks add [DECEL_PEAK_REL_SD]; lean adds a ride-level offset shared by all corners (a calibration
 * difference, not a corner change); the score uses [CORNER_SCORE_SD]. Corners entered in a ride's first [WARMUP_S]
 * compare only lean, slowest speed and score (forward axis still learning). A braking-pattern change needs both
 * patterns clear of detector noise. Simulation: 0 false changes over 160 seed pairs × placements (2990 corners);
 * a 10 % slower corner is detected on the mount and in thigh and jacket pockets.
 */
object SameRoad {
    const val STEP_M = 20.0
    const val MATCH_TOLERANCE_M = 30.0
    const val MAX_HEADING_DIFF_RAD = PI / 3
    const val MIN_STRETCH_M = 2000.0
    const val MAX_GAP_POINTS = 7
    const val MAX_SKIP_M = 150.0
    /** A corner is placed at most this far behind the previous corner of the same ride (positions jitter). */
    const val CORNER_BACKTRACK_M = 60.0
    const val APEX_TOLERANCE_M = 25.0
    const val MAX_PREVIOUS = 50
    /** 1σ of one corner's smoothness score between repeat runs of the same corner (simulation, core.md §15.4). */
    const val CORNER_SCORE_SD = 10.0
    /** 1σ of where the corner detector places entry and exit in time (simulation: RMS ≤ 0.5 s, core README §4). */
    const val TIMING_SD_S = 0.5
    /** Minimum per-side speed sd in a comparison (m/s). */
    const val SPEED_SD_FLOOR = 0.25
    /** Corners entered before this (s into either ride) do not compare IMU-dependent metrics (forward axis learning). */
    const val WARMUP_S = 120.0
    const val CLEAR_BRAKING_MPS2 = 2.0
    /**
     * Run-to-run spread of a braking event's IMU peak beyond its own sd (where the event is cut, attenuation from a
     * pocket; simulation): 25 % of the peak per side.
     */
    const val DECEL_PEAK_REL_SD = 0.25
    const val EXIT_ACCEL_FLOOR_MPS2 = 1.0
    /** Matched corners needed to estimate a ride-level lean offset. */
    const val MIN_CORNERS_FOR_SHIFT = 5
    private const val CELL_M = 60.0

    /** One ride as the matcher needs it: its simplified route (`extras.route` or the decoded `summary.route`) and corners. */
    data class Ride(
        val rideId: String,
        val startedAt: String?,
        val route: List<LatLon>,
        val corners: List<Corner>,
        /** `summary.lean.method`: effective lean (`maxLeanRad`) is only comparable between rides with the same method. */
        val leanMethod: LeanMethod? = null,
    )

    /** A ride from its summary (route decoded from `summary.route.polyline`) and its corners. */
    fun rideOf(summary: RideSummary, corners: List<Corner>): Ride = Ride(
        summary.rideId, summary.startedAt,
        summary.route?.polyline?.let { PolylineEncoder.decode(it).map { p -> LatLon(p.first, p.second) } } ?: emptyList(),
        corners,
        summary.lean.method,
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
            val corners = matchCorners(current, other, proj, dense, denseGrid, stretches, path)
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

    /** A matched stretch; [s]/[u] are the coupled along-road positions on this route and the previous one. */
    private class Stretch(val out: SameRoadStretch, val fromK: Int, val toK: Int, val s: DoubleArray, val u: DoubleArray) {
        /** This route's position coupled to the previous route's [uq], or null outside the stretch (± 50 m). */
        fun sAt(uq: Double): Double? {
            if (uq < u.first() - 50 || uq > u.last() + 50) return null
            var i = 0
            while (i + 1 < u.size && u[i + 1] < uq) i++
            if (i + 1 >= u.size || uq <= u[i]) return s[i] + (uq - u[i]).coerceAtMost(0.0)
            val f = (uq - u[i]) / (u[i + 1] - u[i]).coerceAtLeast(1e-6)
            return s[i] + f * (s[i + 1] - s[i])
        }
    }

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
            val cs = arrayListOf(dense[k].s)
            val cu = arrayListOf(u[k])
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
                // Small steps back (≤ the tolerance) are a detour or spike on this route: the nearest point of the other
                // route then falls slightly behind. The pairing stays monotone because the stretch keeps u[end].
                if (du < -MATCH_TOLERANCE_M || du > steps * STEP_M * 1.5 + MAX_SKIP_M) break
                if (du < 0) { j++; gap = 0; maxDev = max(maxDev, dev[j - 1]); continue }
                end = j
                gap = 0
                maxDev = max(maxDev, dev[j])
                cs.add(dense[j].s)
                cu.add(u[j])
                j++
            }
            val len = dense[end].s - dense[start].s
            if (len >= MIN_STRETCH_M) {
                out.add(
                    Stretch(
                        SameRoadStretch(
                            round1(dense[start].s), round1(dense[end].s), round1(len), round1(u[start]), round1(u[end]), round1(maxDev),
                        ),
                        start, end, cs.toDoubleArray(), cu.toDoubleArray(),
                    ),
                )
            }
            k = end + 1
        }
        return out
    }

    // ------------------------------------------------------------------------------------------ corners

    /** A corner on a ride's own resampled route: along-road positions of entry, apex (or mid) and exit. */
    private class Placed(val sEntry: Double, val sApex: Double, val sExit: Double, val apex: Xy?)

    /**
     * Places a ride's corners on its own resampled route [dense], in time order: where the road passes the same place
     * twice, each point takes the nearest candidate not behind the previous corner (corners are in time order, so
     * also in route order). This keeps a corner of the second pass off the first pass.
     */
    private fun placeAll(corners: List<Corner>, proj: Projection, dense: List<Dense>, grid: Grid<Int>): List<Placed?> {
        val tmp = HashSet<Int>()
        var lastS = Double.NEGATIVE_INFINITY
        fun s(lat: Double?, lon: Double?, notBefore: Double): Double? {
            if (lat == null || lon == null) return null
            val p = proj.xy(lat, lon)
            grid.near(p.x, p.y, MATCH_TOLERANCE_M + STEP_M, tmp)
            val near = tmp.filter { hypot(dense[it].x - p.x, dense[it].y - p.y) <= MATCH_TOLERANCE_M + STEP_M }
            val ahead = near.filter { dense[it].s >= notBefore - CORNER_BACKTRACK_M }
            val k = (ahead.ifEmpty { near }).minByOrNull { if (dense[it].s >= notBefore - CORNER_BACKTRACK_M) dense[it].s - notBefore + hypot(dense[it].x - p.x, dense[it].y - p.y) * 10 else Double.MAX_VALUE }
                ?: return null
            return dense[k].s
        }
        return corners.map { c ->
            val entry = s(c.entry.lat, c.entry.lon, lastS)
            val apex = s(c.apex.lat, c.apex.lon, entry ?: lastS)
            val exit = s(c.exit.lat, c.exit.lon, apex ?: entry ?: lastS)
            val mid = apex ?: if (entry != null && exit != null) (entry + exit) / 2 else null
            if (mid == null) null else {
                lastS = mid
                val half = c.lengthM / 2
                Placed(
                    entry?.takeIf { it <= mid } ?: (mid - half), mid, exit?.takeIf { it >= mid } ?: (mid + half),
                    c.apex.lat?.let { proj.xy(it, c.apex.lon ?: return@let null) },
                )
            }
        }
    }

    /**
     * Corners of the two rides on the same matched stretch, in the same direction, whose apexes are ≤ 25 m apart or
     * whose entry–exit spans along the road overlap by ≥ half the shorter one. On a long constant-radius arc every
     * point is an apex (CONTRACTS §5.2), so two runs can put the apex 50 m apart on the same corner; the span overlap
     * still pairs them. One-to-one, nearest apex along the road first.
     */
    private fun matchCorners(
        current: Ride, other: Ride, proj: Projection, dense: List<Dense>, denseGrid: Grid<Int>, stretches: List<Stretch>,
        path: Path,
    ): List<SameRoadCorner> {
        val cur = placeAll(current.corners, proj, dense, denseGrid)
        val prevDense = path.resample(STEP_M)
        val prevGrid = Grid<Int>().apply { prevDense.forEachIndexed { i, p -> add(p.x, p.y, p.x, p.y, i) } }
        // Previous corners on the previous route, then through the stretch coupling onto this route.
        val prevOwn = placeAll(other.corners, proj, prevDense, prevGrid)
        class Mapped(val stretch: Int, val sEntry: Double, val sApex: Double, val sExit: Double)
        val prev = prevOwn.map { pp ->
            pp ?: return@map null
            val st = stretches.indexOfFirst { it.sAt(pp.sApex) != null }
            if (st < 0) return@map null
            val str = stretches[st]
            val a = str.sAt(pp.sApex)!!
            Mapped(st, str.sAt(pp.sEntry) ?: (a - (pp.sApex - pp.sEntry)), a, str.sAt(pp.sExit) ?: (a + (pp.sExit - pp.sApex)))
        }
        val pairs = ArrayList<Triple<Double, Int, Int>>() // along-road apex distance, current index, previous index
        for ((ci, pc) in cur.withIndex()) {
            pc ?: continue
            val c = current.corners[ci]
            val cst = stretches.indexOfFirst { pc.sApex >= it.out.startM - STEP_M && pc.sApex <= it.out.endM + STEP_M }
            if (cst < 0) continue
            for ((pi, pp) in prev.withIndex()) {
                pp ?: continue
                val p = other.corners[pi]
                if (p.direction != c.direction || pp.stretch != cst) continue
                val ppApex = prevOwn[pi]!!.apex
                // The apex distance only counts where the two apexes are also close along the road (not a crossing).
                val apexD = if (pc.apex != null && ppApex != null && abs(pc.sApex - pp.sApex) <= 2 * APEX_TOLERANCE_M) {
                    hypot(pc.apex.x - ppApex.x, pc.apex.y - ppApex.y)
                } else {
                    Double.POSITIVE_INFINITY
                }
                val overlap = min(pc.sExit, pp.sExit) - max(pc.sEntry, pp.sEntry)
                val shorter = min(pc.sExit - pc.sEntry, pp.sExit - pp.sEntry).coerceAtLeast(1.0)
                if (apexD <= APEX_TOLERANCE_M || overlap >= 0.5 * shorter) pairs.add(Triple(abs(pc.sApex - pp.sApex), ci, pi))
            }
        }
        pairs.sortWith(compareBy({ it.first }, { it.second }, { it.third }))
        val usedC = HashSet<Int>()
        val usedP = HashSet<Int>()
        val chosen = ArrayList<Triple<Int, Int, Double>>()
        for ((d, ci, pi) in pairs) {
            if (ci in usedC || pi in usedP) continue
            usedC.add(ci)
            usedP.add(pi)
            val a = cur[ci]!!.apex
            val b2 = prevOwn[pi]!!.apex
            chosen.add(Triple(ci, pi, if (a != null && b2 != null) hypot(a.x - b2.x, a.y - b2.y) else d))
        }
        // A lean difference shared by (nearly) every corner of the two rides is a ride-level offset (e.g. a mount
        // reference or tyre setting that differs), which corner data cannot tell from a rider who leans more
        // everywhere: it is not attributed to single corners (it enters each corner's comparison sd).
        fun commonShift(sel: (Corner) -> MeasuredValue?): Double {
            val d = chosen.mapNotNull { (ci, pi, _) ->
                val x = sel(current.corners[ci])?.value
                val y = sel(other.corners[pi])?.value
                if (x == null || y == null) null else x - y
            }.sorted()
            return if (d.size < MIN_CORNERS_FOR_SHIFT) 0.0 else abs(d[d.size / 2])
        }
        val leanShift = commonShift { it.maxLeanRad }
        val bikeShift = commonShift { it.maxBikeLeanRad }
        // ATTITUDE lean is the chassis lean, KINEMATIC the bike + rider effective lean (CONTRACTS §3.3), a few degrees
        // less: a mounted ride whose post-ride fell back to KINEMATIC (a detected placement change) read 3.7° "less" on
        // every corner. Only bike lean compares across methods.
        val sameMethod = current.leanMethod == null || other.leanMethod == null || current.leanMethod == other.leanMethod
        return chosen.map { (ci, pi, d) -> compareCorner(current.corners[ci], other.corners[pi], d, leanShift, bikeShift, sameMethod) }.sortedBy { it.cornerIndex }
    }

    private fun compareCorner(c: Corner, p: Corner, apexDistance: Double, leanShift: Double, bikeShift: Double, sameLeanMethod: Boolean): SameRoadCorner {
        // A change can only be claimed between corners whose detection is itself reliable (from a bag, entry and exit
        // timing is coarse and the corner is LOW).
        val ok = c.confidence >= Confidence.MEDIUM && p.confidence >= Confidence.MEDIUM
        // In a ride's first minutes the forward axis is still being learnt: longitudinal acceleration (and the
        // IMU-aided speed between fixes) comes from 1 Hz GNSS and under-reads short braking (simulation: 1.3 vs
        // 2.9 m/s² on the same braking). Such corners compare only lean and the slowest speed.
        val warm = c.entry.offsetS >= WARMUP_S && p.entry.offsetS >= WARMUP_S
        val entry = cmp(c.entry.speedMps, p.entry.speedMps, entryPlacementSd(c), entryPlacementSd(p), ok && warm, SPEED_SD_FLOOR)
        // "Apex" speed is compared as the corner's slowest speed: on a long arc the apex can be placed anywhere on it
        // (CONTRACTS §5.2), and two runs placed it up to 55 m apart, 2 m/s apart in speed while braking.
        val apex = cmp(c.minSpeedMps, p.minSpeedMps, 0.0, 0.0, ok, SPEED_SD_FLOOR)
        val exit = cmp(c.exit.speedMps, p.exit.speedMps, exitPlacementSd(c), exitPlacementSd(p), ok && warm, SPEED_SD_FLOOR)
        val ratio = cmp(ratio(c), ratio(p), ratioPlacementSd(c), ratioPlacementSd(p), ok && warm)
        val lean = cmp(c.maxLeanRad, p.maxLeanRad, leanShift, 0.0, ok && sameLeanMethod)
        val bike = cmp(c.maxBikeLeanRad ?: MeasuredValue.UNAVAILABLE, p.maxBikeLeanRad ?: MeasuredValue.UNAVAILABLE, bikeShift, 0.0, ok)
        // The strongest braking around the corner is only comparable when both runs braked the same way: otherwise a
        // weak event inside one run's 5 s window is compared with the other run's real braking (the pattern change is
        // reported in `braking`).
        val samePattern = c.braking.pattern == p.braking.pattern && c.braking.pattern != BrakingPattern.NONE
        val decel = cmp(
            c.braking.maxDecelMps2, p.braking.maxDecelMps2, DECEL_PEAK_REL_SD * (c.braking.maxDecelMps2.value ?: 0.0),
            DECEL_PEAK_REL_SD * (p.braking.maxDecelMps2.value ?: 0.0), ok && warm && samePattern,
        )
        val exitAccel = cmp(c.exitAccelMps2, p.exitAccelMps2, 0.0, 0.0, ok && warm)
        val score = cmp(scoreMv(c), scoreMv(p), 0.0, 0.0, ok)
        val braking = SameRoadBraking(
            c.braking.pattern, p.braking.pattern, c.braking.brakedInCorner, p.braking.brakedInCorner,
            changed = ok && warm && c.braking.pattern != p.braking.pattern && clearPattern(c) && clearPattern(p),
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
     * A braking pattern is clear when its defining timing is not within detector noise: braking released (or not)
     * at least 2·[TIMING_SD_S] from entry separates BEFORE_TURN_IN from TRAIL_BRAKING, and a corner with braking
     * (any pattern but NONE) needs a deceleration of at least [CLEAR_BRAKING_MPS2] (well above the −1 m/s² event
     * threshold, so detecting or missing a gentle event is not a change).
     */
    private fun clearPattern(c: Corner): Boolean {
        val b = c.braking
        if (b.pattern == BrakingPattern.NONE) return true
        if ((b.maxDecelMps2.value ?: 0.0) < CLEAR_BRAKING_MPS2) return false
        val release = b.brakeReleaseOffsetS ?: return true
        return when (b.pattern) {
            BrakingPattern.BEFORE_TURN_IN, BrakingPattern.TRAIL_BRAKING -> abs(release - c.entry.offsetS) >= 2 * TIMING_SD_S
            else -> true
        }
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
        // Braking into the corner: the entry falls somewhere on that braking, at up to its peak deceleration.
        val braking = if (c.braking.pattern == BrakingPattern.NONE) 0.0 else c.braking.maxDecelMps2.value ?: 0.0
        return TIMING_SD_S * maxOf(c.braking.decelAtEntryMps2 ?: 0.0, braking, abs(v - vMin) / dt)
    }

    /** As [entryPlacementSd] for the exit: the larger of the exit acceleration and the mean slope from the apex. */
    private fun exitPlacementSd(c: Corner): Double {
        val v = c.exit.speedMps.value ?: return 0.0
        val vMin = c.minSpeedMps.value ?: c.apex.speedMps.value ?: return 0.0
        val dt = max(c.exit.offsetS - c.apex.offsetS, 0.5)
        // Riders open the throttle around the exit, after the window `exitAccelMps2` averages: at least
        // [EXIT_ACCEL_FLOOR_MPS2] of speed change is assumed there.
        return TIMING_SD_S * maxOf(abs(c.exitAccelMps2.value ?: 0.0), abs(v - vMin) / dt, EXIT_ACCEL_FLOOR_MPS2)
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
     * [sdFloor]: minimum per-side sd. [extraCur]/[extraPrev]: placement sd added to each side's own sd in quadrature (the reported MeasuredValues stay
     * the corners' own). [comparable] false gives NOT_COMPARABLE.
     */
    private fun cmp(
        cur: MeasuredValue, prev: MeasuredValue, extraCur: Double, extraPrev: Double, comparable: Boolean, sdFloor: Double = 0.0,
    ): SameRoadComparison {
        val a = cur.value
        val b = prev.value
        if (a == null || b == null) return SameRoadComparison(cur, prev, null, null, SameRoadChange.NOT_COMPARABLE)
        val delta = round4(a - b)
        val sdA = cur.sd?.let { max(it, sdFloor) }
        val sdB = prev.sd?.let { max(it, sdFloor) }
        if (sdA == null || sdB == null) return SameRoadComparison(cur, prev, delta, null, SameRoadChange.NOT_COMPARABLE)
        // Speeds: each side's sd is at least [SPEED_SD_FLOOR], the post-ride speed RMS (core README §4).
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
