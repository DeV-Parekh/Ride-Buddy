package app.ridebuddy.core.estimation

import kotlin.math.abs

/**
 * Estimates the effective lag τ of the receiver's Doppler speed relative to the fix timestamp (research §4.2).
 * Some chipsets low-pass the reported speed; a wrong τ shows up as braking-onset timing errors.
 *
 * For every GNSS interval with clear longitudinal acceleration, the GNSS speed change Δv is compared with the
 * IMU velocity change over the same interval shifted back by each candidate delay d ∈ [0, 1.5 s] (50 ms steps).
 * The accumulated squared mismatch is minimised over d (sub-step by parabolic interpolation). τ is adopted only
 * with enough evidence and a clear minimum, otherwise it stays at 0.
 */
class GnssLagEstimator(private val priorLagS: Double? = null) {
    private val candidates = DoubleArray(CANDIDATE_COUNT) { it * STEP_S }
    private val sse = DoubleArray(CANDIDATE_COUNT)
    private var intervals = 0

    var lagS = priorLagS?.coerceIn(0.0, MAX_LAG_S) ?: 0.0
        private set
    var adopted = false
        private set

    /**
     * 1σ uncertainty of [lagS] (s): 0.1 once estimated from this ride, 0.15 with a prior from an earlier ride of the
     * same phone, otherwise 0.3 (the plausible range is 0–1 s, research §4.1).
     */
    val uncertaintyS: Double
        get() = when {
            adopted -> 0.1
            priorLagS != null -> 0.15
            else -> 0.3
        }

    /**
     * Add one interval. [gnssDeltaV] = v_k − v_{k−1}; [imuDeltaVAt] returns ∫ a_imu dt over the interval shifted
     * back by a delay, or null when the IMU history does not cover it.
     */
    fun addInterval(gnssDeltaV: Double, intervalS: Double, imuDeltaVAt: (Double) -> Double?) {
        if (abs(gnssDeltaV) / intervalS < MIN_ACCEL) return
        val residuals = DoubleArray(CANDIDATE_COUNT)
        for (i in candidates.indices) {
            val imu = imuDeltaVAt(candidates[i]) ?: return
            residuals[i] = gnssDeltaV - imu
        }
        for (i in candidates.indices) sse[i] += residuals[i] * residuals[i]
        intervals++
        update()
    }

    private fun update() {
        if (intervals < MIN_INTERVALS) return
        var best = 0
        for (i in 1 until CANDIDATE_COUNT) if (sse[i] < sse[best]) best = i
        val atZero = sse[0]
        if (best > 0 && sse[best] > CLEAR_MINIMUM_RATIO * atZero) return
        var refined = candidates[best]
        if (best in 1 until CANDIDATE_COUNT - 1) {
            val a = sse[best - 1]
            val b = sse[best]
            val c = sse[best + 1]
            val den = a - 2 * b + c
            if (den > 0) refined += 0.5 * (a - c) / den * STEP_S
        }
        lagS = refined.coerceIn(0.0, MAX_LAG_S)
        adopted = true
    }

    companion object {
        const val STEP_S = 0.05
        const val MAX_LAG_S = 1.5
        private const val CANDIDATE_COUNT = 31
        private const val MIN_ACCEL = 1.0 // m/s², research: windows with |a_long| > 1 m/s²
        private const val MIN_INTERVALS = 20
        private const val CLEAR_MINIMUM_RATIO = 0.8
    }
}
