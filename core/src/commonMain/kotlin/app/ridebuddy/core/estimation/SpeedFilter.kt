package app.ridebuddy.core.estimation

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

/**
 * One-dimensional speed Kalman filter (research §4.2).
 *
 * Two modes share the speed state v:
 *  - [Mode.IMU_AIDED], state [v, b]: prediction integrates the IMU forward acceleration a_imu minus a slowly
 *    varying bias b (gravity leakage from small tilt/axis errors plus accelerometer offset);
 *  - [Mode.GNSS_ONLY], state [v, a]: constant-acceleration model driven by jerk noise, used until the forward
 *    axis is known (or when the IMU is unavailable).
 *
 * GNSS Doppler speed updates are applied at the fix epoch shifted by the estimated receiver lag τ: the speed at
 * t − τ is v(t) − ∫_{t−τ}^{t} (a_imu − b) dt, so the measurement model is z + ΔV = v + bτ (IMU mode) or
 * z = v − aτ (GNSS-only mode). Updates are χ²-gated (NIS > 9 rejected); three consecutive rejections force an
 * accepted update with 4× R, which recovers from real speed changes after a tunnel.
 */
class SpeedFilter {
    enum class Mode { IMU_AIDED, GNSS_ONLY }

    var mode = Mode.GNSS_ONLY
        private set
    var v = 0.0
        private set
    var second = 0.0 // b (IMU mode) or a (GNSS-only mode)
        private set
    private var p00 = 25.0
    private var p01 = 0.0
    private var p11 = 1.0
    private var consecutiveRejections = 0
    var initialised = false
        private set

    /** A first GNSS speed waiting for a second, agreeing one before the filter starts from it (audit H2). */
    private var candidate = Double.NaN
    private var candidateVar = 0.0

    /** Accepted GNSS updates since the filter was (re)started from GNSS; ZUPT-started filters count as settled. */
    private var updatesSinceInit = SETTLED_UPDATES

    /**
     * Times the filter was restarted because its start turned out wrong (forced acceptance within the first
     * [SETTLED_UPDATES] updates). The pipeline marks the tick and drops maxima set before it.
     */
    var resetCount = 0
        private set

    val speedSd get() = sqrt(p00.coerceAtLeast(0.0))
    val secondSd get() = sqrt(p11.coerceAtLeast(0.0))

    /** Covariance as (p00, p01, p11). */
    fun covariance() = Triple(p00, p01, p11)

    fun initialise(speed: Double, speedVariance: Double) {
        v = speed
        p00 = speedVariance
        p01 = 0.0
        second = 0.0
        p11 = if (mode == Mode.IMU_AIDED) INITIAL_BIAS_VAR else INITIAL_ACCEL_VAR
        initialised = true
    }

    /** Switch mode, keeping v and its variance; the second state restarts from [secondValue]. */
    fun switchMode(newMode: Mode, secondValue: Double = 0.0) {
        if (newMode == mode) return
        mode = newMode
        second = secondValue
        p01 = 0.0
        p11 = if (newMode == Mode.IMU_AIDED) INITIAL_BIAS_VAR else INITIAL_ACCEL_VAR
    }

    /**
     * Predict over [dtS]. In IMU mode [aImu] is the mean forward specific force over the step and
     * [accelNoisePsd] (m/s²/√Hz) its error. In GNSS-only mode both are ignored: the acceleration follows a
     * Singer model (decays with τ = 2 s, driven by white jerk), so it cannot run away during a GNSS gap.
     * Returns the transition F = [[1, f01], [0, f11]] for RTS smoothing.
     */
    fun predict(dtS: Double, aImu: Double, accelNoisePsd: Double): Transition {
        if (!initialised || dtS <= 0) return Transition(0.0, 1.0)
        return when (mode) {
            Mode.IMU_AIDED -> {
                // x' = [v + (a_imu − b)dt, b]; F = [[1, −dt], [0, 1]].
                v += (aImu - second) * dtS
                val t = Transition(-dtS, 1.0)
                propagateCovariance(t, accelNoisePsd * accelNoisePsd * dtS, 0.0, BIAS_RW * BIAS_RW * dtS)
                t
            }
            Mode.GNSS_ONLY -> {
                val decay = kotlin.math.exp(-dtS / SINGER_TAU_S)
                v += second * dtS
                second *= decay
                val qj = JERK_PSD * JERK_PSD
                val t = Transition(dtS, decay)
                propagateCovariance(t, qj * dtS * dtS * dtS / 3, qj * dtS * dtS / 2, qj * dtS)
                t
            }
        }
    }

    /** State transition F = [[1, f01], [0, f11]]. */
    data class Transition(val f01: Double, val f11: Double)

    /** P' = F P Fᵀ + Q with symmetric Q = [[q00, q01], [q01, q11]]. */
    private fun propagateCovariance(t: Transition, q00: Double, q01: Double, q11: Double) {
        val n00 = p00 + 2 * t.f01 * p01 + t.f01 * t.f01 * p11 + q00
        val n01 = t.f11 * (p01 + t.f01 * p11) + q01
        val n11 = t.f11 * t.f11 * p11 + q11
        p00 = n00
        p01 = n01
        p11 = n11
    }

    /**
     * GNSS Doppler update. [measured] is the GNSS speed, [variance] its variance, [delayS] the total delay
     * between the speed's validity time and the filter time, [imuDeltaV] = ∫ a_imu dt over that delay
     * (IMU mode only). Returns true when accepted.
     */
    fun gnssUpdate(measured: Double, variance: Double, delayS: Double, imuDeltaV: Double): Boolean {
        if (!initialised) {
            // Never start from one unconfirmed fix: recording often starts while already riding, and the first fix
            // after a cold start is the least reliable (audit H2). Two consecutive fixes must agree.
            val agree = !candidate.isNaN() && abs(measured - candidate) <= MAX_INIT_DISAGREEMENT + 3 * sqrt(variance + candidateVar)
            if (!agree) {
                candidate = measured
                candidateVar = variance
                return false
            }
            initialise(measured, variance)
            candidate = Double.NaN
            updatesSinceInit = 1
            return true
        }
        val (z, h1) = when (mode) {
            Mode.IMU_AIDED -> Pair(measured + imuDeltaV, delayS)
            Mode.GNSS_ONLY -> Pair(measured, -delayS)
        }
        val predicted = v + h1 * second
        val innovation = z - predicted
        var r = variance
        val s = p00 + 2 * h1 * p01 + h1 * h1 * p11 + r
        val nis = innovation * innovation / s
        if (nis > NIS_GATE) {
            consecutiveRejections++
            if (consecutiveRejections < FORCE_AFTER) return false
            if (updatesSinceInit < SETTLED_UPDATES) {
                // Still settling and every new fix disagrees: the start itself was wrong. Restart from the new fix.
                initialise(measured, variance)
                consecutiveRejections = 0
                updatesSinceInit = 1
                resetCount++
                return true
            }
            r *= 4.0
            if (mode == Mode.IMU_AIDED) {
                p01 = 0.0
                p11 = max(p11, INITIAL_BIAS_VAR)
            }
        }
        consecutiveRejections = 0
        scalarUpdate(innovation, h1, r)
        if (updatesSinceInit < SETTLED_UPDATES) updatesSinceInit++
        return true
    }

    /** Zero-velocity update (stationary evidence): z = 0 with R = σ². */
    fun zeroVelocityUpdate(sigma: Double) {
        if (!initialised) {
            initialise(0.0, sigma * sigma)
            candidate = Double.NaN
            updatesSinceInit = SETTLED_UPDATES
            return
        }
        scalarUpdate(-v, 0.0, sigma * sigma)
    }

    /** Update with H = [1, h1]. */
    private fun scalarUpdate(innovation: Double, h1: Double, r: Double) {
        val ph0 = p00 + h1 * p01 // (P Hᵀ)_0
        val ph1 = p01 + h1 * p11 // (P Hᵀ)_1
        val s = ph0 + h1 * ph1 + r
        val k0 = ph0 / s
        val k1 = ph1 / s
        v += k0 * innovation
        second += k1 * innovation
        // P = P − K S Kᵀ (symmetric form).
        p00 -= k0 * k0 * s
        p01 -= k0 * k1 * s
        p11 -= k1 * k1 * s
        p00 = p00.coerceAtLeast(1e-8)
        p11 = p11.coerceAtLeast(1e-10)
    }

    /** Raise the speed variance (e.g. after an IMU gap with GNSS-only knowledge). */
    fun inflateSpeedVariance(minVariance: Double) {
        if (p00 < minVariance) p00 = minVariance
    }

    /** Current estimate of the forward acceleration: a_imu − b (IMU mode) or a (GNSS-only mode). */
    fun acceleration(aImu: Double): Double = if (mode == Mode.IMU_AIDED) aImu - second else second

    fun copyState(): SpeedFilter = SpeedFilter().also {
        it.mode = mode; it.v = v; it.second = second
        it.p00 = p00; it.p01 = p01; it.p11 = p11
        it.initialised = initialised
        it.consecutiveRejections = consecutiveRejections
        it.candidate = candidate
        it.candidateVar = candidateVar
        it.updatesSinceInit = updatesSinceInit
        it.resetCount = resetCount
    }

    companion object {
        const val NIS_GATE = 9.0
        const val FORCE_AFTER = 3
        /** Two first fixes may differ by this much plus 3σ (≈ 1.2 s of hard acceleration) and still confirm each other. */
        const val MAX_INIT_DISAGREEMENT = 6.0
        /** A GNSS-started filter counts as settled after this many accepted updates. */
        const val SETTLED_UPDATES = 10
        const val BIAS_RW = 0.005 // σ_b, m/s²/√s (estimate)
        const val JERK_PSD = 1.0 // m/s³/√Hz
        const val SINGER_TAU_S = 2.0
        const val INITIAL_BIAS_VAR = 0.3 * 0.3
        const val INITIAL_ACCEL_VAR = 1.0
    }
}
