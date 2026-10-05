package app.ridebuddy.core.analysis

import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.sqrt

/**
 * Score mappings for the riding-style traits (CONTRACTS §5.3: formulas owned by core, documented in README).
 *
 * Every trait maps a *dynamics* measure x (jerk in m/s³, lean rate in rad/s, or a coefficient of variation) to
 * 0..100 with s(x) = 100 / (1 + (x / x50)²): x50 is the value that scores 50; smaller (smoother) is better.
 * Scores never use speed level, so they are comparable across bikes and riders. The x50 constants are
 * PROVISIONAL engineering estimates (research §6.4) and must be calibrated on recorded rides; they are versioned
 * with CORE_VERSION.
 */
object Scoring {
    const val BRAKE_JERK_50 = 6.0 // m/s³
    const val ACCEL_JERK_50 = 5.0 // m/s³
    const val LEAN_RATE_50 = 0.35 // rad/s (RMS over a corner)
    const val LAT_JERK_50 = 4.0 // m/s³ (RMS over a corner)
    const val CV_50 = 0.15

    fun map(x: Double, x50: Double): Double {
        if (!x.isFinite() || x < 0) return Double.NaN
        val r = x / x50
        return 100.0 / (1.0 + r * r)
    }

    /** Geometric mean of the finite, positive values; NaN when none. */
    fun geometricMean(vararg s: Double): Double {
        val ok = s.filter { it.isFinite() && it > 0 }
        if (ok.isEmpty()) return Double.NaN
        return exp(ok.sumOf { ln(it) } / ok.size)
    }

    fun brakingEventScore(onsetJerk: Double, releaseJerk: Double): Double =
        geometricMean(map(onsetJerk, BRAKE_JERK_50), map(releaseJerk, BRAKE_JERK_50))

    fun accelEventScore(onsetJerk: Double): Double = map(onsetJerk, ACCEL_JERK_50)

    fun cornerScore(leanRateRms: Double, latJerkRms: Double): Double =
        geometricMean(map(leanRateRms, LEAN_RATE_50), map(latJerkRms, LAT_JERK_50))

    fun consistencyScore(entrySpeedCv: Double, apexLeanCv: Double): Double =
        geometricMean(map(entrySpeedCv, CV_50), map(apexLeanCv, CV_50))

    fun rms(x: DoubleArray, from: Int, toInclusive: Int): Double {
        var s = 0.0
        var n = 0
        for (i in from..toInclusive) {
            val v = x[i]
            if (v.isNaN()) continue
            s += v * v
            n++
        }
        return if (n == 0) Double.NaN else sqrt(s / n)
    }
}
