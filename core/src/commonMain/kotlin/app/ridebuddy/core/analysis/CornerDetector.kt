package app.ridebuddy.core.analysis

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.math.sign

/** A detected corner on the post-ride grid (indices inclusive). */
data class CornerSegment(
    val entryIdx: Int,
    val apexIdx: Int,
    val exitIdx: Int,
    val sign: Double, // +1 right, −1 left
    val headingChangeRad: Double,
    val peakLatAccel: Double,
)

/**
 * Post-ride corner detection on zero-phase signals (research §6.2; semantics CONTRACTS §5.2).
 *
 * Seeds: |a_lat| ≥ 1.0 m/s² and |ψ̇| ≥ 0.05 rad/s at v ≥ 3 m/s, held ≥ 0.3 s. A seed ends when |a_lat| stays
 * below 0.6 m/s² for 0.3 s or ψ̇ changes sign (S-bend). Same-direction seeds separated by < 0.5 s with
 * |a_lat| ≥ 0.3 m/s² throughout the gap are merged (double apex). Entry/exit are refined outward to the last
 * sample with |a_lat| ≤ max(0.3 m/s², 10 % of the peak): the start of sustained build-up and the end of the
 * unwind. Apex = maximum curvature κ = |ψ̇|/v (minimum radius); on a plateau (κ ≥ 0.95·κ_max) the centre of
 * the longest run. A corner needs |Δψ| ≥ 0.35 rad (20°), so lane changes are excluded.
 */
object CornerDetector {
    const val START_LAT = 1.0
    const val START_YAW = 0.05
    const val START_SPEED = 3.0
    const val END_LAT = 0.6
    const val HOLD_S = 0.3
    const val MERGE_GAP_S = 0.5
    const val MERGE_MIN_LAT = 0.3
    const val MIN_HEADING_RAD = 0.35
    const val ENTRY_FLOOR = 0.3
    const val ENTRY_FRACTION = 0.10
    const val PLATEAU = 0.95
    const val APEX_GAP_S = 1.0
    const val APEX_REGION_FRACTION = 0.8
    const val APEX_REGION_YAW_HZ = 0.5

    fun detect(speed: DoubleArray, yawRate: DoubleArray, latAccel: DoubleArray, tickHz: Double): List<CornerSegment> {
        val n = speed.size
        val hold = (HOLD_S * tickHz).roundToInt().coerceAtLeast(1)
        val dt = 1.0 / tickHz
        fun active(i: Int) = !latAccel[i].isNaN() && abs(latAccel[i]) >= START_LAT && abs(yawRate[i]) >= START_YAW &&
            speed[i] >= START_SPEED

        // 1. Seeds.
        data class Seed(val start: Int, val end: Int, val sign: Double)
        val seeds = ArrayList<Seed>()
        var i = 0
        while (i < n) {
            if (!active(i)) {
                i++
                continue
            }
            val s = sign(yawRate[i])
            var j = i
            while (j + 1 < n && active(j + 1) && sign(yawRate[j + 1]) == s) j++
            if (j - i + 1 < hold) {
                i = j + 1
                continue
            }
            // Extend until quiet for HOLD_S or the turn direction flips.
            var end = j
            var quiet = 0
            var k = j + 1
            while (k < n) {
                val lat = latAccel[k]
                if (lat.isNaN()) break
                val flipped = sign(yawRate[k]) == -s && abs(lat) >= START_LAT && abs(yawRate[k]) >= START_YAW
                if (flipped) break
                if (abs(lat) < END_LAT) quiet++ else {
                    quiet = 0
                    end = k
                }
                if (quiet >= hold) break
                k++
            }
            seeds.add(Seed(i, end, s))
            i = maxOf(end + 1, j + 1)
        }

        // 2. Merge same-direction seeds across short gaps (double apex).
        val merged = ArrayList<Seed>()
        for (seed in seeds) {
            val prev = merged.lastOrNull()
            if (prev != null && prev.sign == seed.sign && (seed.start - prev.end) * dt < MERGE_GAP_S) {
                var minLat = Double.POSITIVE_INFINITY
                for (k in prev.end..seed.start) minLat = minOf(minLat, abs(latAccel[k]))
                if (minLat >= MERGE_MIN_LAT) {
                    merged[merged.size - 1] = Seed(prev.start, seed.end, prev.sign)
                    continue
                }
            }
            merged.add(seed)
        }

        // 3. Refine entry/exit, apex, validity.
        val corners = ArrayList<CornerSegment>()
        var lastExit = -1
        for (seed in merged) {
            var peak = 0.0
            for (k in seed.start..seed.end) peak = max(peak, abs(latAccel[k]))
            val threshold = max(ENTRY_FLOOR, ENTRY_FRACTION * peak)
            var entry = seed.start
            while (entry - 1 > lastExit && !latAccel[entry - 1].isNaN() &&
                abs(latAccel[entry - 1]) > threshold && sign(latAccel[entry - 1]) == seed.sign
            ) entry--
            if (entry - 1 > lastExit) entry-- // the last sample at/below the threshold
            var exit = seed.end
            while (exit + 1 < n && !latAccel[exit + 1].isNaN() && abs(latAccel[exit + 1]) > threshold &&
                sign(latAccel[exit + 1]) == seed.sign
            ) exit++
            if (exit + 1 < n) exit++
            var heading = 0.0
            for (k in entry..exit) if (!yawRate[k].isNaN()) heading += yawRate[k] * dt
            if (abs(heading) < MIN_HEADING_RAD) continue
            val apex = apexIndex(speed, yawRate, entry, exit, tickHz)
            corners.add(CornerSegment(entry, apex, exit, seed.sign, heading, peak * seed.sign))
            lastExit = exit
        }
        return corners
    }

    /**
     * The apex *region* of a corner, used to estimate the apex lean and radius: the contiguous run around the maximum
     * of the curvature κ = |ψ̇|/v computed from [smoothYawRate] (a yaw rate low-passed well below the rider's body
     * sway, ≈ 0.5 Hz) where κ ≥ [APEX_REGION_FRACTION]·κ_max.
     *
     * Why not the single apex tick: the apex is chosen where the measured κ is largest, and κ carries the same yaw
     * noise as the kinematic lean (φ = atan(v·ψ̇/g₀)), so the lean *at* that tick is biased upward by the noise that
     * selected it (≈ +3° in a pocket in simulation). A region defined by a heavily smoothed κ depends on the road
     * geometry rather than on the noise, and averaging over it removes the selection bias (simulation: |bias| ≤ 0.1°,
     * see README §4.1).
     */
    fun apexRegion(speed: DoubleArray, smoothYawRate: DoubleArray, entry: Int, exit: Int): IntRange {
        val kappa = DoubleArray(exit - entry + 1) { k ->
            val i = entry + k
            if (smoothYawRate[i].isNaN() || speed[i].isNaN()) 0.0 else abs(smoothYawRate[i]) / max(speed[i], 1.0)
        }
        var argMax = 0
        for (k in kappa.indices) if (kappa[k] > kappa[argMax]) argMax = k
        val threshold = APEX_REGION_FRACTION * kappa[argMax]
        var lo = argMax
        while (lo - 1 >= 0 && kappa[lo - 1] >= threshold) lo--
        var hi = argMax
        while (hi + 1 < kappa.size && kappa[hi + 1] >= threshold) hi++
        return (entry + lo)..(entry + hi)
    }

    /**
     * Apex = minimum radius. On a constant-radius arc κ has a plateau; noise breaks it into fragments, so the apex
     * is the centre of the region around the κ maximum where κ stays ≥ 0.95·κ_max (a ±2–3 % speed error makes a constant radius look uneven), bridging dips shorter than
     * [APEX_GAP_S] that do not fall below 0.9·κ_max.
     */
    private fun apexIndex(speed: DoubleArray, yawRate: DoubleArray, entry: Int, exit: Int, tickHz: Double): Int {
        val kappa = DoubleArray(exit - entry + 1) { k ->
            val i = entry + k
            if (yawRate[i].isNaN()) 0.0 else abs(yawRate[i]) / max(speed[i], 1.0)
        }
        var argMax = 0
        for (k in kappa.indices) if (kappa[k] > kappa[argMax]) argMax = k
        val kMax = kappa[argMax]
        val maxGap = (APEX_GAP_S * tickHz).roundToInt()
        fun extend(step: Int): Int {
            var last = argMax
            var k = argMax + step
            var gap = 0
            while (k in kappa.indices) {
                if (kappa[k] < 0.9 * kMax) break
                if (kappa[k] >= PLATEAU * kMax) {
                    last = k
                    gap = 0
                } else if (++gap > maxGap) {
                    break
                }
                k += step
            }
            return last
        }
        val lo = extend(-1)
        val hi = extend(1)
        return entry + (lo + hi) / 2
    }
}
