package app.ridebuddy.core.math

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.math.sqrt

/** Normalised biquad coefficients (a0 = 1). */
data class BiquadCoefficients(val b0: Double, val b1: Double, val b2: Double, val a1: Double, val a2: Double) {
    companion object {
        /**
         * 2nd-order Butterworth low-pass (Q = 1/√2) by the bilinear transform with frequency pre-warping
         * (R. Bristow-Johnson, "Audio EQ Cookbook").
         */
        fun butterworthLowPass(cutoffHz: Double, sampleRateHz: Double): BiquadCoefficients {
            require(cutoffHz > 0 && cutoffHz < sampleRateHz / 2) { "cutoff $cutoffHz Hz must be in (0, fs/2)" }
            val w0 = 2 * PI * cutoffHz / sampleRateHz
            val alpha = sin(w0) / (2 * Q_BUTTERWORTH)
            val c = cos(w0)
            val a0 = 1 + alpha
            return BiquadCoefficients(
                b0 = (1 - c) / 2 / a0, b1 = (1 - c) / a0, b2 = (1 - c) / 2 / a0,
                a1 = -2 * c / a0, a2 = (1 - alpha) / a0,
            )
        }

        /** 2nd-order Butterworth high-pass (Q = 1/√2), same design method. */
        fun butterworthHighPass(cutoffHz: Double, sampleRateHz: Double): BiquadCoefficients {
            require(cutoffHz > 0 && cutoffHz < sampleRateHz / 2) { "cutoff $cutoffHz Hz must be in (0, fs/2)" }
            val w0 = 2 * PI * cutoffHz / sampleRateHz
            val alpha = sin(w0) / (2 * Q_BUTTERWORTH)
            val c = cos(w0)
            val a0 = 1 + alpha
            return BiquadCoefficients(
                b0 = (1 + c) / 2 / a0, b1 = -(1 + c) / a0, b2 = (1 + c) / 2 / a0,
                a1 = -2 * c / a0, a2 = (1 - alpha) / a0,
            )
        }

        private val Q_BUTTERWORTH = sqrt(0.5) // Q = 1/√2
    }

    /** Gain at DC: H(z = 1). */
    fun dcGain() = (b0 + b1 + b2) / (1 + a1 + a2)
}

/** Streaming biquad, transposed direct form II. */
class Biquad(private val c: BiquadCoefficients) {
    private var z1 = 0.0
    private var z2 = 0.0
    private var initialised = false

    /** Set the state so that a constant input [x0] produces a constant output (no start-up transient). */
    fun reset(x0: Double) {
        val y0 = x0 * c.dcGain()
        // Steady state of TDF-II: z1 = y - b0 x, z2 = b2 x - a2 y.
        z2 = c.b2 * x0 - c.a2 * y0
        z1 = (c.b1 * x0 - c.a1 * y0) + z2
        initialised = true
    }

    fun filter(x: Double): Double {
        if (!initialised) reset(x)
        val y = c.b0 * x + z1
        z1 = c.b1 * x - c.a1 * y + z2
        z2 = c.b2 * x - c.a2 * y
        return y
    }

    fun copyState(): Biquad = Biquad(c).also { it.z1 = z1; it.z2 = z2; it.initialised = initialised }
}

/**
 * Zero-phase forward–backward filtering (like SciPy `filtfilt`) with odd-reflection padding at both ends
 * to suppress edge transients. NaN samples are not allowed; callers fill gaps first.
 */
fun filtfilt(c: BiquadCoefficients, x: DoubleArray, padLen: Int = 12): DoubleArray {
    val n = x.size
    if (n == 0) return DoubleArray(0)
    if (n == 1) return doubleArrayOf(x[0] * c.dcGain())
    val pad = padLen.coerceAtMost(n - 1)
    val ext = DoubleArray(n + 2 * pad)
    for (i in 0 until pad) ext[i] = 2 * x[0] - x[pad - i]
    for (i in 0 until n) ext[pad + i] = x[i]
    for (i in 0 until pad) ext[pad + n + i] = 2 * x[n - 1] - x[n - 2 - i]
    val fwd = Biquad(c)
    fwd.reset(ext[0])
    for (i in ext.indices) ext[i] = fwd.filter(ext[i])
    val bwd = Biquad(c)
    bwd.reset(ext[ext.size - 1])
    for (i in ext.indices.reversed()) ext[i] = bwd.filter(ext[i])
    return ext.copyOfRange(pad, pad + n)
}

/** First-order exponential smoother with time constant τ, robust to irregular steps. */
class OnePoleLowPass(private val tauS: Double) {
    var value = 0.0
        private set
    var initialised = false
        private set

    fun update(x: Double, dtS: Double): Double {
        if (!initialised) {
            value = x
            initialised = true
            return value
        }
        val a = 1.0 - exp(-dtS / tauS)
        value += a * (x - value)
        return value
    }

    fun reset() {
        initialised = false
        value = 0.0
    }
}

/**
 * Savitzky–Golay first derivative on a uniform grid. For a quadratic (or linear) fit over a symmetric window of
 * 2m+1 points the centre-derivative weights are k / Σk² (Savitzky & Golay 1964), divided by the sample step.
 * Near the ends the window shrinks symmetrically; the first and last samples use one-sided differences.
 */
fun savitzkyGolayDerivative(x: DoubleArray, dtS: Double, halfWindow: Int): DoubleArray {
    val n = x.size
    val out = DoubleArray(n)
    if (n < 2) return out
    for (i in 0 until n) {
        val m = minOf(halfWindow, i, n - 1 - i)
        if (m == 0) {
            out[i] = if (i == 0) (x[1] - x[0]) / dtS else (x[n - 1] - x[n - 2]) / dtS
            continue
        }
        var num = 0.0
        var den = 0.0
        for (k in -m..m) {
            num += k * x[i + k]
            den += (k * k).toDouble()
        }
        out[i] = num / den / dtS
    }
    return out
}

/**
 * Savitzky–Golay second derivative on a uniform grid: the quadratic fit over a symmetric window of 2m+1 points has
 * curvature 2c with c = Σ(k² − S₂/N)·x_k / Σ(k² − S₂/N)², S₂ = Σk², N = 2m+1 (Savitzky & Golay 1964), divided by
 * the squared step. The window shrinks symmetrically near the ends (0 at the first and last sample).
 */
fun savitzkyGolaySecondDerivative(x: DoubleArray, dtS: Double, halfWindow: Int): DoubleArray {
    val n = x.size
    val out = DoubleArray(n)
    for (i in 0 until n) {
        val m = minOf(halfWindow, i, n - 1 - i)
        if (m == 0) continue
        val mean = m * (m + 1) / 3.0 // S₂/N for k = −m..m
        var num = 0.0
        var den = 0.0
        for (k in -m..m) {
            val w = k * k - mean
            num += w * x[i + k]
            den += w * w
        }
        out[i] = 2 * num / den / (dtS * dtS)
    }
    return out
}

/** Centred moving average over 2·halfWindow+1 samples (window shrinks at the ends). */
fun movingAverage(x: DoubleArray, halfWindow: Int): DoubleArray {
    val n = x.size
    val prefix = DoubleArray(n + 1)
    for (i in 0 until n) prefix[i + 1] = prefix[i] + x[i]
    return DoubleArray(n) { i ->
        val lo = maxOf(0, i - halfWindow)
        val hi = minOf(n - 1, i + halfWindow)
        (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1)
    }
}

/** Sliding-window minimum over a centred window (monotonic deque, O(n)). */
fun slidingMin(x: DoubleArray, halfWindow: Int): DoubleArray = slidingExtreme(x, halfWindow) { a, b -> a <= b }

/** Sliding-window maximum over a centred window (monotonic deque, O(n)). */
fun slidingMax(x: DoubleArray, halfWindow: Int): DoubleArray = slidingExtreme(x, halfWindow) { a, b -> a >= b }

private inline fun slidingExtreme(x: DoubleArray, halfWindow: Int, better: (Double, Double) -> Boolean): DoubleArray {
    val n = x.size
    val out = DoubleArray(n)
    val deque = IntArray(n)
    var head = 0
    var tail = 0
    var next = 0
    for (i in 0 until n) {
        val hi = minOf(n - 1, i + halfWindow)
        while (next <= hi) {
            while (tail > head && better(x[next], x[deque[tail - 1]])) tail--
            deque[tail++] = next
            next++
        }
        val lo = i - halfWindow
        while (deque[head] < lo) head++
        out[i] = x[deque[head]]
    }
    return out
}
