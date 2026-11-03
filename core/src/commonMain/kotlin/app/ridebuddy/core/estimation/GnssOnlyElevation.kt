package app.ridebuddy.core.estimation

import app.ridebuddy.core.model.Confidence
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Elevation gain and loss from GNSS altitude alone, for phones without a barometer (audit H3; the POCO X5 Pro has
 * none). GNSS altitude wanders by several metres with a correlation time of about a minute, so a gain summed over
 * time mostly measures noise (≈ 150 m on a flat 40-min ride). Here:
 *
 * 1. The altitude is resampled every [STEP_M] of travel and averaged over ±[HALF_WINDOW_M]: stops add nothing, and the
 *    profile is a function of the road, not of time.
 * 2. Turning-point hysteresis with band B = max(3 m, 2σ_alt) ignores wobbles smaller than B; a leg may climb at
 *    most [MAX_GRADE] of its length, since roads are not steeper.
 * 3. σ_alt is measured from the ride itself (the residual about a running median) and is never below the receiver's
 *    median vAcc.
 * 4. The sd is honest: the same pipeline runs on [NOISE_DRAWS] Gauss–Markov noise series of that σ (τ = [NOISE_TAU_S])
 *    on the ride's own time and distance base, giving the gain noise alone would produce. A gain that is not at least
 *    3 sd is LOW. A fixed seed keeps the result deterministic (replay parity).
 */
internal object GnssOnlyElevation {
    class Out(
        val gainM: Double,
        val lossM: Double,
        val sdM: Double,
        val noiseSigmaM: Double,
        val confidenceCap: Confidence?,
        val profile: List<Double>,
        /** Travelled distance at each input sample (m), the base of [profile] (one value per [STEP_M]). */
        val dist: DoubleArray = DoubleArray(0),
    )

    const val STEP_M = 25.0
    const val HALF_WINDOW_M = 150.0
    const val MAX_GRADE = 0.15
    const val NOISE_DRAWS = 20
    const val NOISE_TAU_S = 60.0

    fun compute(t: DoubleArray, alt: DoubleArray, speed: DoubleArray, medianVAcc: Double?): Out? {
        val n = t.size
        if (n < 2) return null
        val dist = travelled(t, speed)
        val sigma = max(max(residualRms(t, alt), medianVAcc ?: 0.0), 1.0)
        val band = max(3.0, 2 * sigma)
        val profile = profile(dist, alt) ?: return Out(0.0, 0.0, 0.0, sigma, Confidence.LOW, emptyList(), dist)
        val (gain, loss) = turningPoints(profile, band)
        // Noise-only gain on the same base.
        val rng = Lcg(0x5EED_E1E7L + n)
        var sum = 0.0
        var sum2 = 0.0
        val noise = DoubleArray(n)
        repeat(NOISE_DRAWS) {
            var e = rng.gaussian() * sigma
            noise[0] = e
            for (k in 1 until n) {
                val a = exp(-max(0.0, t[k] - t[k - 1]) / NOISE_TAU_S)
                e = e * a + rng.gaussian() * sigma * sqrt(1 - a * a)
                noise[k] = e
            }
            val p = profile(dist, noise)
            val g = if (p == null) 0.0 else turningPoints(p, band).first
            sum += g
            sum2 += g * g
        }
        val mean = sum / NOISE_DRAWS
        val sdNoise = sqrt(max(0.0, sum2 / NOISE_DRAWS - mean * mean))
        val sd = sqrt(sq(SCALE_SD * max(gain, loss)) + sq(mean) + sq(sdNoise))
        val cap = if (max(gain, loss) < 3 * sd) Confidence.LOW else null
        return Out(gain, loss, sd, sigma, cap, profile, dist)
    }

    /** Distance travelled at each sample from the fix speeds (trapezoid; steps over gaps > 30 s add nothing). */
    fun travelled(t: DoubleArray, speed: DoubleArray): DoubleArray {
        val n = t.size
        val dist = DoubleArray(n)
        for (k in 1 until n) {
            val dt = t[k] - t[k - 1]
            val v = 0.5 * (max(0.0, speed[k - 1]) + max(0.0, speed[k]))
            dist[k] = dist[k - 1] + if (dt in 0.0..30.0) v * dt else 0.0
        }
        return dist
    }

    /**
     * Altitude every [STEP_M] of travel (mean of the samples within ±STEP/2, else linear), then a ±[halfWindowM] mean.
     */
    fun profile(dist: DoubleArray, alt: DoubleArray, halfWindowM: Double = HALF_WINDOW_M): List<Double>? {
        val total = dist.last()
        if (total < 2 * STEP_M) return null
        val steps = (total / STEP_M).toInt() + 1
        val raw = DoubleArray(steps)
        var k = 0
        for (i in 0 until steps) {
            val s = i * STEP_M
            while (k + 1 < dist.size && dist[k + 1] < s - STEP_M / 2) k++
            var acc = 0.0
            var cnt = 0
            var j = k
            while (j < dist.size && dist[j] < s + STEP_M / 2) {
                if (dist[j] >= s - STEP_M / 2) {
                    acc += alt[j]
                    cnt++
                }
                j++
            }
            raw[i] = if (cnt > 0) acc / cnt else interpolate(dist, alt, s)
        }
        val half = (halfWindowM / STEP_M).toInt()
        val prefix = DoubleArray(steps + 1)
        for (i in 0 until steps) prefix[i + 1] = prefix[i] + raw[i]
        return List(steps) { i ->
            val lo = max(0, i - half)
            val hi = min(steps - 1, i + half)
            (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1)
        }
    }

    private fun interpolate(dist: DoubleArray, alt: DoubleArray, s: Double): Double {
        var j = 0
        while (j + 1 < dist.size && dist[j + 1] < s) j++
        if (j + 1 >= dist.size) return alt.last()
        val span = dist[j + 1] - dist[j]
        return if (span <= 0) alt[j] else alt[j] + (alt[j + 1] - alt[j]) * (s - dist[j]) / span
    }

    /**
     * Turning-point hysteresis: a climb counts in full, from its low to its peak, once it exceeds [band] and is
     * confirmed by a drop of [band] (or the end of the ride); smaller wobbles never count. A leg can climb at most
     * MAX_GRADE of its length.
     */
    private fun turningPoints(p: List<Double>, band: Double): Pair<Double, Double> {
        var gain = 0.0
        var loss = 0.0
        var dir = 0
        var base = p.first()
        var baseI = 0
        var peak = p.first()
        var peakI = 0
        var lo = p.first()
        var loI = 0
        var hi = p.first()
        var hiI = 0
        fun leg(from: Double, fromI: Int, to: Double, toI: Int) = min(abs(to - from), MAX_GRADE * STEP_M * (toI - fromI))
        for ((i, h) in p.withIndex()) {
            when (dir) {
                0 -> {
                    if (h < lo) { lo = h; loI = i }
                    if (h > hi) { hi = h; hiI = i }
                    if (h - lo >= band) { dir = 1; base = lo; baseI = loI; peak = h; peakI = i }
                    else if (hi - h >= band) { dir = -1; base = hi; baseI = hiI; peak = h; peakI = i }
                }
                1 -> if (h > peak) { peak = h; peakI = i } else if (peak - h >= band) {
                    gain += leg(base, baseI, peak, peakI)
                    dir = -1; base = peak; baseI = peakI; peak = h; peakI = i
                }
                else -> if (h < peak) { peak = h; peakI = i } else if (h - peak >= band) {
                    loss += leg(base, baseI, peak, peakI)
                    dir = 1; base = peak; baseI = peakI; peak = h; peakI = i
                }
            }
        }
        if (dir == 1) gain += leg(base, baseI, peak, peakI) else if (dir == -1) loss += leg(base, baseI, peak, peakI)
        return Pair(gain, loss)
    }

    /** RMS of the altitude about a ±60 s running median (the fast part of the receiver's vertical noise). */
    private fun residualRms(t: DoubleArray, alt: DoubleArray): Double {
        if (alt.size < 5) return 0.0
        var lo = 0
        var hi = 0
        var ss = 0.0
        val window = ArrayList<Double>()
        for (i in alt.indices) {
            while (t[i] - t[lo] > 60.0) lo++
            while (hi + 1 < alt.size && t[hi + 1] - t[i] <= 60.0) hi++
            window.clear()
            for (j in lo..hi) window.add(alt[j])
            window.sort()
            ss += sq(alt[i] - window[window.size / 2])
        }
        return sqrt(ss / alt.size)
    }

    private fun sq(x: Double) = x * x

    /** Real-climb scale error of a GNSS profile (estimate). */
    private const val SCALE_SD = 0.10

    /** Small deterministic generator (no platform randomness, so replays match). */
    private class Lcg(seed: Long) {
        private var s = seed
        private fun next(): Double {
            s = s * 6364136223846793005L + 1442695040888963407L
            return ((s ushr 11).toDouble() + 0.5) / (1L shl 53).toDouble()
        }

        fun gaussian(): Double {
            val u1 = next()
            val u2 = next()
            return sqrt(-2.0 * kotlin.math.ln(u1)) * kotlin.math.cos(2 * kotlin.math.PI * u2)
        }
    }
}
