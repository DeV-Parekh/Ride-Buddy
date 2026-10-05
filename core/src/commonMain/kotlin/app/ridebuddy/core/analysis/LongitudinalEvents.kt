package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.movingAverage
import kotlin.math.abs
import kotlin.math.roundToInt

/** A braking or acceleration event on the 20 Hz post-ride grid. Indices are inclusive. */
data class LongitudinalEvent(
    val kind: Kind,
    val startIdx: Int,
    val endIdx: Int,
    val peakIdx: Int,
    /** Magnitude ≥ 0 of the 0.2 s moving-average peak (m/s²). */
    val peakMps2: Double,
    val peakSd: Double,
    /** 20→80 % rising-edge jerk magnitude (m/s³); NaN when undefined. */
    val onsetJerkMps3: Double,
    /** 80→20 % falling-edge jerk magnitude (m/s³); NaN when undefined. */
    val releaseJerkMps3: Double,
) {
    enum class Kind { BRAKING, ACCELERATION }

    val score: Double
        get() = if (kind == Kind.BRAKING) Scoring.brakingEventScore(onsetJerkMps3, releaseJerkMps3)
        else Scoring.accelEventScore(onsetJerkMps3)
}

/**
 * Braking and acceleration events (CONTRACTS §5.2 and research §6.3).
 *
 * A braking event is longAccel ≤ −1.0 m/s² sustained ≥ 0.3 s; its boundaries extend outward to where longAccel
 * crosses −0.3 m/s². The peak is the extreme of the 0.2 s moving average. Onset jerk = 0.6·|peak| / (t₈₀ − t₂₀)
 * on the rising edge, which is far more robust to noise than the maximum of the derivative; release jerk is the
 * same on the falling edge. Acceleration events mirror this with +1.0 / +0.3 m/s².
 */
object LongitudinalEvents {
    const val TRIGGER = 1.0
    const val BOUNDARY = 0.3
    const val MIN_DURATION_S = 0.3
    const val HARD_BRAKING_MPS2 = 0.6 * 9.80665 // 5.88 m/s², CONTRACTS §5.1

    fun detect(longAccel: DoubleArray, longSd: DoubleArray, tickHz: Double, kind: LongitudinalEvent.Kind): List<LongitudinalEvent> {
        val sign = if (kind == LongitudinalEvent.Kind.BRAKING) -1.0 else 1.0
        // Work with the magnitude in the event direction: positive while braking (or accelerating).
        val x = DoubleArray(longAccel.size) { if (longAccel[it].isNaN()) Double.NaN else sign * longAccel[it] }
        val minTicks = (MIN_DURATION_S * tickHz).roundToInt()
        val avg = movingAverage(x.map { if (it.isNaN()) 0.0 else it }.toDoubleArray(), (0.1 * tickHz).roundToInt())
        val events = ArrayList<LongitudinalEvent>()
        var i = 0
        val n = x.size
        while (i < n) {
            if (!(x[i] >= TRIGGER)) {
                i++
                continue
            }
            var j = i
            while (j + 1 < n && x[j + 1] >= TRIGGER) j++
            if (j - i + 1 < minTicks) {
                i = j + 1
                continue
            }
            var start = i
            while (start > 0 && x[start - 1] > BOUNDARY) start--
            var end = j
            while (end + 1 < n && x[end + 1] > BOUNDARY) end++
            // Merge with the previous event when the boundaries touch (one braking manoeuvre).
            val prev = events.lastOrNull()
            if (prev != null && start <= prev.endIdx + 1) {
                events.removeAt(events.size - 1)
                start = prev.startIdx
            }
            events.add(build(kind, x, avg, longSd, start, end, tickHz))
            i = end + 1
        }
        return events
    }

    private fun build(
        kind: LongitudinalEvent.Kind, x: DoubleArray, avg: DoubleArray, sd: DoubleArray,
        start: Int, end: Int, tickHz: Double,
    ): LongitudinalEvent {
        var peakIdx = start
        for (k in start..end) if (avg[k] > avg[peakIdx]) peakIdx = k
        val peak = avg[peakIdx]
        val dt = 1.0 / tickHz
        val onset = edgeJerk(x, start, peakIdx, peak, rising = true, dt = dt)
        val release = edgeJerk(x, peakIdx, end, peak, rising = false, dt = dt)
        return LongitudinalEvent(kind, start, end, peakIdx, peak, sd[peakIdx].takeIf { it.isFinite() } ?: Double.NaN, onset, release)
    }

    /** 0.6·peak / |t₈₀ − t₂₀| with linearly interpolated crossing times. */
    private fun edgeJerk(x: DoubleArray, from: Int, to: Int, peak: Double, rising: Boolean, dt: Double): Double {
        if (peak <= 0 || to <= from) return Double.NaN
        val lo = 0.2 * peak
        val hi = 0.8 * peak
        val t20: Double
        val t80: Double
        if (rising) {
            t20 = crossing(x, from, to, lo, upward = true) ?: return Double.NaN
            t80 = crossing(x, from, to, hi, upward = true) ?: return Double.NaN
        } else {
            t80 = crossing(x, from, to, hi, upward = false) ?: return Double.NaN
            t20 = crossing(x, from, to, lo, upward = false) ?: return Double.NaN
        }
        val span = abs(t80 - t20) * dt
        return if (span < dt * 0.5) 0.6 * peak / (dt * 0.5) else 0.6 * peak / span
    }

    /** First fractional index in [from, to] where x crosses [level] in the given direction. */
    private fun crossing(x: DoubleArray, from: Int, to: Int, level: Double, upward: Boolean): Double? {
        for (k in from until to) {
            val a = x[k]
            val b = x[k + 1]
            if (a.isNaN() || b.isNaN()) continue
            val crosses = if (upward) a < level && b >= level else a > level && b <= level
            if (crosses) return k + (level - a) / (b - a)
        }
        // Already beyond the level at the start of the edge.
        val first = x[from]
        if (!first.isNaN() && (if (upward) first >= level else first <= level)) return from.toDouble()
        return null
    }
}
