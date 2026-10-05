package app.ridebuddy.core.math

import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.sqrt

/** Small, allocation-light statistics helpers. All functions ignore nothing: callers pass clean data. */
object Stats {
    fun mean(x: DoubleArray): Double = if (x.isEmpty()) Double.NaN else x.sum() / x.size
    fun mean(x: List<Double>): Double = if (x.isEmpty()) Double.NaN else x.sum() / x.size

    /** Sample standard deviation (n − 1). */
    fun std(x: List<Double>): Double {
        if (x.size < 2) return Double.NaN
        val m = mean(x)
        return sqrt(x.sumOf { (it - m) * (it - m) } / (x.size - 1))
    }

    /** Coefficient of variation σ/|μ| (sample σ); NaN when undefined. */
    fun cv(x: List<Double>): Double {
        val m = mean(x)
        if (x.size < 2 || abs(m) < 1e-12) return Double.NaN
        return std(x) / abs(m)
    }

    /** Percentile with linear interpolation between order statistics (p in [0, 100]). */
    fun percentile(x: List<Double>, p: Double): Double {
        if (x.isEmpty()) return Double.NaN
        val s = x.sorted()
        return percentileSorted(s, p)
    }

    fun percentileSorted(s: List<Double>, p: Double): Double {
        if (s.isEmpty()) return Double.NaN
        if (s.size == 1) return s[0]
        val pos = (p / 100.0).coerceIn(0.0, 1.0) * (s.size - 1)
        val lo = pos.toInt()
        val hi = minOf(lo + 1, s.size - 1)
        val f = pos - lo
        return s[lo] * (1 - f) + s[hi] * f
    }

    fun median(x: List<Double>) = percentile(x, 50.0)

    /** Weighted median: smallest value whose cumulative weight reaches half the total weight. */
    fun weightedMedian(values: List<Double>, weights: List<Double>): Double {
        require(values.size == weights.size)
        if (values.isEmpty()) return Double.NaN
        val idx = values.indices.sortedBy { values[it] }
        val total = weights.sum()
        var acc = 0.0
        for (i in idx) {
            acc += weights[i]
            if (acc >= total / 2) return values[i]
        }
        return values[idx.last()]
    }

    /** Standard normal CDF Φ(z) via [erfc]. */
    fun normalCdf(z: Double): Double = 0.5 * erfc(-z / sqrt(2.0))

    /**
     * Complementary error function, Numerical Recipes `erfcc` (Chebyshev fit, fractional error < 1.2e-7).
     */
    fun erfc(x: Double): Double {
        val z = abs(x)
        val t = 1.0 / (1.0 + 0.5 * z)
        val ans = t * exp(
            -z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
                t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 +
                    t * (-0.82215223 + t * 0.17087277)))))))),
        )
        return if (x >= 0) ans else 2.0 - ans
    }

    /**
     * One-sided Mann–Whitney U test that sample [b] is stochastically *smaller* than sample [a].
     * Normal approximation with tie correction and continuity correction. Returns the p-value.
     */
    fun mannWhitneyLessP(a: List<Double>, b: List<Double>): Double {
        val n1 = a.size
        val n2 = b.size
        if (n1 == 0 || n2 == 0) return 1.0
        data class Obs(val v: Double, val fromA: Boolean)
        val all = a.map { Obs(it, true) } + b.map { Obs(it, false) }
        val sorted = all.sortedBy { it.v }
        val ranks = DoubleArray(sorted.size)
        var tieTerm = 0.0
        var i = 0
        while (i < sorted.size) {
            var j = i
            while (j + 1 < sorted.size && sorted[j + 1].v == sorted[i].v) j++
            val avg = (i + j) / 2.0 + 1.0
            for (k in i..j) ranks[k] = avg
            val t = (j - i + 1).toDouble()
            tieTerm += t * t * t - t
            i = j + 1
        }
        var rankSumB = 0.0
        for (k in sorted.indices) if (!sorted[k].fromA) rankSumB += ranks[k]
        val uB = rankSumB - n2 * (n2 + 1) / 2.0
        val mu = n1 * n2 / 2.0
        val n = (n1 + n2).toDouble()
        val variance = n1 * n2 / 12.0 * ((n + 1) - tieTerm / (n * (n - 1)))
        if (variance <= 0) return 1.0
        // Small U for b means b ranks low (smaller). Continuity correction +0.5.
        val z = (uB - mu + 0.5) / sqrt(variance)
        return normalCdf(z)
    }
}
