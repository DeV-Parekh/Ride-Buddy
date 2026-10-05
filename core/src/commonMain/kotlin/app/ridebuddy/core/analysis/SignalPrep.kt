package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.BiquadCoefficients
import app.ridebuddy.core.math.filtfilt

/** Helpers to turn trace columns into clean uniform signals for zero-phase processing. */
object SignalPrep {
    /**
     * Linearly interpolate NaN runs no longer than [maxGap] samples; longer runs stay NaN. Leading/trailing NaNs
     * are held from the nearest valid sample when within [maxGap].
     */
    fun fillShortGaps(x: DoubleArray, maxGap: Int): DoubleArray {
        val y = x.copyOf()
        val n = y.size
        var i = 0
        while (i < n) {
            if (!y[i].isNaN()) {
                i++
                continue
            }
            var j = i
            while (j < n && y[j].isNaN()) j++
            val len = j - i
            if (len <= maxGap) {
                val left = if (i > 0) y[i - 1] else Double.NaN
                val right = if (j < n) y[j] else Double.NaN
                for (k in i until j) {
                    y[k] = when {
                        !left.isNaN() && !right.isNaN() -> left + (right - left) * (k - i + 1) / (len + 1)
                        !left.isNaN() -> left
                        else -> right
                    }
                }
            }
            i = j
        }
        return y
    }

    /**
     * Zero-phase low-pass of a signal that may contain NaN runs: each finite run is filtered separately, so a gap
     * never smears into valid data.
     */
    fun zeroPhaseLowPass(x: DoubleArray, cutoffHz: Double, sampleHz: Double): DoubleArray {
        val c = BiquadCoefficients.butterworthLowPass(cutoffHz, sampleHz)
        val y = DoubleArray(x.size) { Double.NaN }
        var i = 0
        while (i < x.size) {
            if (x[i].isNaN()) {
                i++
                continue
            }
            var j = i
            while (j < x.size && !x[j].isNaN()) j++
            val seg = x.copyOfRange(i, j)
            val pad = (3 * sampleHz / cutoffHz).toInt().coerceAtLeast(6)
            val f = filtfilt(c, seg, pad)
            f.copyInto(y, i)
            i = j
        }
        return y
    }
}
