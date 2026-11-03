package app.ridebuddy.core.analysis

import app.ridebuddy.core.estimation.ElevationProfile
import app.ridebuddy.core.model.ClimbSummary
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ConfidenceRules
import app.ridebuddy.core.model.ElevationSource
import app.ridebuddy.core.model.GradeKind
import app.ridebuddy.core.model.GradePoint
import app.ridebuddy.core.model.GradeSegment
import app.ridebuddy.core.model.MeasuredValue
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlin.math.sqrt

/**
 * Climbs and descents (feature A7, docs/research/features.md §3.9, docs/research/core.md §15.2) on the ride's own
 * distance-based elevation profile, the one `elevation.gainM` is summed on (no second altitude filter):
 *
 * 1. Turning points with band B (GNSS max(10 m, 2σ), barometer 5 m) split the profile into rising and falling legs;
 *    dips smaller than B stay inside a climb.
 * 2. Inside a leg, the climb is the run of grid points whose grade over ±W/2 is ≥ 1 % in the leg's direction, merged
 *    across plateaus shorter than [PLATEAU_M], then trimmed to its lowest and highest point.
 * 3. A segment counts when |Δh| ≥ max(minimum, 3·√2·σ) (never noise), its length ≥ the minimum, and its mean grade is
 *    2–25 %. GNSS only: ≥ 30 m and ≥ 500 m (σ_grade ≈ √2·σ_h/L is ±1.4–2.4 %-points at 300 m), barometer: ≥ 20 m and
 *    ≥ 300 m.
 * 4. Steepest grade: the largest mean grade over any W of the segment (barometer 200 m, GNSS 500 m).
 *
 * Uncertainty: σ_Δh = √(2σ_h² + (s·Δh)²) with the profile's point σ_h and the scale error s (GNSS 10 %, the same as the
 * gain; barometer 5 %: the ISA altitude scale follows the air temperature); σ_grade = √(2σ_h²/L² + (s·grade)²); each
 * end of a segment is located to ≈ σ_h/|grade|.
 */
internal object ClimbDetector {
    const val GNSS_MIN_RISE_M = 30.0
    const val GNSS_MIN_LENGTH_M = 500.0
    const val GNSS_STEEPEST_WINDOW_M = 500.0
    const val BARO_MIN_RISE_M = 20.0
    const val BARO_MIN_LENGTH_M = 300.0
    const val BARO_STEEPEST_WINDOW_M = 200.0
    const val MIN_MEAN_GRADE = 0.02
    const val MAX_PLAUSIBLE_GRADE = 0.25
    const val RISING_GRADE = 0.01
    const val PLATEAU_M = 600.0
    const val MAX_SEGMENTS = 20
    const val RELATIVE_TRIM = 0.05
    const val GNSS_SCALE_SD = 0.10
    const val BARO_SCALE_SD = 0.05
    private const val DISTANCE_SCALE_SD = 0.003

    /**
     * [offsetOfBootS] maps the profile's boot-clock seconds to the ride offset (s since `startedAt`); [positionAt] a
     * boot-clock time (ns) to lat/lon or null.
     */
    fun detect(
        p: ElevationProfile,
        source: ElevationSource,
        mock: Boolean,
        offsetOfBootS: (Double) -> Double,
        positionAt: (Long) -> Pair<Double, Double>?,
    ): ClimbSummary {
        val gnss = !p.baro
        val minRise = if (gnss) GNSS_MIN_RISE_M else BARO_MIN_RISE_M
        val minLen = if (gnss) GNSS_MIN_LENGTH_M else BARO_MIN_LENGTH_M
        val window = if (gnss) GNSS_STEEPEST_WINDOW_M else BARO_STEEPEST_WINDOW_M
        val sigma = p.sigmaM
        val band = if (gnss) max(10.0, 2 * sigma) else 5.0
        val scale = if (gnss) GNSS_SCALE_SD else BARO_SCALE_SD
        val riseFloor = max(minRise, 3 * sqrt(2.0) * sigma)
        val h = p.altM
        val hf = p.altFineM
        val step = p.stepM
        val w = max(1, (window / step).roundToInt())
        val elevConf = if (mock) Confidence.LOW else ConfidenceRules.elevation(p.baro && p.stable, p.medianVAccM)

        val found = ArrayList<GradeSegment>()
        for ((from, to, dir) in legs(h, band)) {
            for ((a0, b0) in climbsInLeg(h, from, to, dir, w, step)) {
                val (a, b) = refine(p, a0, b0, dir)
                val seg = segment(p, a, b, dir, w, step, sigma, scale, if (gnss) max(3.0, 2 * sigma) else 1.5, elevConf, offsetOfBootS, positionAt)
                    ?: continue
                val dh = seg.heightChangeM.value ?: continue
                val len = seg.lengthM.value ?: continue
                if (abs(dh) < riseFloor || len < minLen) continue
                val g = seg.meanGradeRatio.value ?: continue
                if (abs(g) < MIN_MEAN_GRADE || abs(g) > MAX_PLAUSIBLE_GRADE) continue
                found.add(seg)
            }
        }
        val kept = if (found.size > MAX_SEGMENTS) {
            found.sortedByDescending { abs(it.heightChangeM.value ?: 0.0) }.take(MAX_SEGMENTS).sortedBy { it.start.offsetS }
        } else {
            found
        }
        return ClimbSummary(source, minRise, minLen, kept, truncated = found.size > MAX_SEGMENTS)
    }

    /** Rising (+1) and falling (−1) legs between turning points that differ by at least [band]. */
    internal fun legs(h: DoubleArray, band: Double): List<Triple<Int, Int, Int>> {
        val out = ArrayList<Triple<Int, Int, Int>>()
        if (h.size < 2) return out
        var dir = 0
        var baseI = 0
        var peakI = 0
        var loI = 0
        var hiI = 0
        for (i in h.indices) {
            val x = h[i]
            when (dir) {
                0 -> {
                    if (x < h[loI]) loI = i
                    if (x > h[hiI]) hiI = i
                    if (x - h[loI] >= band) { dir = 1; baseI = loI; peakI = i } else if (h[hiI] - x >= band) { dir = -1; baseI = hiI; peakI = i }
                }
                1 -> if (x > h[peakI]) peakI = i else if (h[peakI] - x >= band) {
                    out.add(Triple(baseI, peakI, 1)); dir = -1; baseI = peakI; peakI = i
                }
                else -> if (x < h[peakI]) peakI = i else if (x - h[peakI] >= band) {
                    out.add(Triple(baseI, peakI, -1)); dir = 1; baseI = peakI; peakI = i
                }
            }
        }
        if (dir != 0 && peakI > baseI) out.add(Triple(baseI, peakI, dir))
        return out
    }

    /**
     * Sub-intervals of the leg [from]..[to] that climb (dir +1) or descend (dir −1) steadily: runs of points whose
     * grade over ±w/2 grid steps is ≥ 1 % in the leg's direction, merged across plateaus shorter than PLATEAU_M,
     * each trimmed to its extreme points.
     */
    private fun climbsInLeg(h: DoubleArray, from: Int, to: Int, dir: Int, w: Int, step: Double): List<Pair<Int, Int>> {
        val half = max(1, w / 2)
        val rising = BooleanArray(to - from + 1) { k ->
            val i = from + k
            val lo = max(from, i - half)
            val hi = min(to, i + half)
            hi > lo && dir * (h[hi] - h[lo]) / ((hi - lo) * step) >= RISING_GRADE
        }
        val runs = ArrayList<IntArray>()
        var k = 0
        while (k < rising.size) {
            if (!rising[k]) { k++; continue }
            var e = k
            while (e + 1 < rising.size && rising[e + 1]) e++
            val last = runs.lastOrNull()
            if (last != null && (k - last[1]) * step < PLATEAU_M) last[1] = e else runs.add(intArrayOf(k, e))
            k = e + 1
        }
        return runs.map { r ->
            // The grade test looks ±half ahead and behind, so the run may start or end up to half a window inside the slope.
            var a = max(from, from + r[0] - half)
            var b = min(to, from + r[1] + half)
            // Trim to the run's own extremes: lowest point first, highest point last (mirrored for a descent).
            var lowI = a
            for (i in a..b) if (dir * h[i] < dir * h[lowI]) lowI = i
            var highI = lowI
            for (i in lowI..b) if (dir * h[i] >= dir * h[highI]) highI = i
            a = lowI
            b = max(highI, a)
            Pair(a, b)
        }.filter { it.second > it.first }
    }

    /**
     * Segment ends on the narrow-mean profile: the extreme within the wide mean's half-width of each end (the wide
     * mean spreads a slope by that much on each side).
     */
    private fun refine(p: ElevationProfile, a: Int, b: Int, dir: Int): Pair<Int, Int> {
        val hf = p.altFineM
        val half = (p.halfWindowM / p.stepM).roundToInt()
        if (half <= 1) return Pair(a, b)
        var a2 = a
        for (i in max(0, a - half)..min(b - 1, a + half)) if (dir * hf[i] < dir * hf[a2]) a2 = i
        var b2 = b
        for (i in max(a2 + 1, b - half)..min(hf.size - 1, b + half)) if (dir * hf[i] > dir * hf[b2]) b2 = i
        return Pair(a2, max(b2, a2 + 1))
    }

    /**
     * The segment between the extremes [a] (low) and [b] (high, mirrored for a descent). Its slope is measured between
     * the points where the profile leaves the low by [delta] and last comes within [delta] of the high, so the flat
     * road (and its noise extremes) around a climb does not count; the height and length then add back the two
     * [delta] ends at that slope.
     */
    private fun segment(
        p: ElevationProfile, a: Int, b: Int, dir: Int, w: Int, step: Double, sigma: Double, scale: Double, deltaMin: Double,
        elevConf: Confidence, offsetOfBootS: (Double) -> Double, positionAt: (Long) -> Pair<Double, Double>?,
    ): GradeSegment? {
        val h = p.altFineM
        // Also ≥ 5 % of the climb: a slow drift before or after it (weather, airflow, GNSS wander) is not part of it.
        val delta = max(deltaMin, RELATIVE_TRIM * abs(h[b] - h[a]))
        var a1 = a
        while (a1 + 1 < b && dir * (h[a1 + 1] - h[a]) <= delta) a1++
        var b1 = b
        while (b1 - 1 > a1 && dir * (h[b] - h[b1 - 1]) <= delta) b1--
        if (b1 <= a1) return null
        val inner = (b1 - a1) * step
        val g = (h[b1] - h[a1]) / inner
        if (dir * g <= 0) return null
        val extra = min(delta / abs(g), 0.5 * ((b - a) * step - inner).coerceAtLeast(0.0))
        val len = inner + 2 * extra
        val dh = g * len
        val shift = (extra / step).roundToInt()
        val aOut = max(a, a1 - shift)
        val bOut = min(b, b1 + shift)
        // Steepest window (inside the measured slope).
        var steepI = a1
        var steep = g
        var windowM = inner
        if (b1 - a1 > w) {
            windowM = w * step
            steep = Double.NEGATIVE_INFINITY
            for (i in a1..b1 - w) {
                val gi = dir * (h[i + w] - h[i]) / windowM
                if (gi > steep) { steep = gi; steepI = i }
            }
            steep *= dir
        }
        val dhSd = sqrt(2 * sq(sigma) + sq(scale * dh))
        // Each end is located to about the trim height over the slope: a slow altitude drift next to the climb
        // (GNSS wander, weather) shifts it by that much, which also changes the mean grade.
        val endSd = min(deltaMin / max(abs(g), 1e-3), 0.25 * len)
        val lenSd = sqrt(sq(DISTANCE_SCALE_SD * len) + 2 * sq(endSd))
        val gSd = sqrt(2 * sq(sigma / inner) + sq(scale * g) + 2 * sq(g * endSd / len))
        val steepSd = sqrt(2 * sq(sigma / windowM) + sq(scale * steep))
        var dhConf = elevConf
        if (abs(dh) < 3 * dhSd) dhConf = dhConf.cap(Confidence.LOW)
        val lenConf = ConfidenceRules.distance(lenSd, len).cap(elevConf)
        val gConf = gradeRule(gSd).cap(elevConf)
        val steepConf = gradeRule(steepSd).cap(elevConf)
        fun point(i: Int): GradePoint {
            val tS = p.tS[i]
            val pos = positionAt((tS * 1e9).roundToLong())
            return GradePoint(round3(offsetOfBootS(tS)), pos?.first, pos?.second, round1(h[i]))
        }
        return GradeSegment(
            kind = if (dir > 0) GradeKind.CLIMB else GradeKind.DESCENT,
            start = point(aOut),
            end = point(bOut),
            lengthM = MeasuredValue.of(round1(len), lenConf, round1(lenSd)),
            heightChangeM = MeasuredValue.of(round1(dh), dhConf, round1(dhSd)),
            meanGradeRatio = MeasuredValue.of(round4(g), gConf, round4(gSd)),
            maxGradeRatio = MeasuredValue.of(round4(steep), steepConf, round4(steepSd)),
            maxGradeWindowM = round1(windowM),
            maxGradeStartOffsetS = round3(offsetOfBootS(p.tS[steepI])),
            confidence = minOf(dhConf, gConf),
        )
    }

    /** Grade confidence (v1.9): 1σ ≤ 0.5 %-points HIGH, ≤ 1.5 MEDIUM, else LOW; capped by the elevation rule. */
    fun gradeRule(sd: Double): Confidence = when {
        sd <= 0.005 -> Confidence.HIGH
        sd <= 0.015 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    private fun sq(x: Double) = x * x
    private fun round1(x: Double) = kotlin.math.round(x * 10) / 10
    private fun round3(x: Double) = kotlin.math.round(x * 1000) / 1000
    private fun round4(x: Double) = kotlin.math.round(x * 10000) / 10000
}
