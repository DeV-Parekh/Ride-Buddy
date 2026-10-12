package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Matrix
import app.ridebuddy.core.math.Vec3
import kotlin.math.acos
import kotlin.math.exp
import kotlin.math.sqrt

/**
 * Estimates the vehicle's forward axis x̂ in the phone frame by joint linear least squares (research §3.1).
 *
 * With the phone rigid to the vehicle over one GNSS interval, the mean horizontal specific force is
 *
 *     h̄ = ā_long · x + (mean a_lat·d̂) × x + c
 *
 * where ā_long is the GNSS Doppler acceleration over the interval, a_lat = v·ψ̇ is the gyro-derived centripetal
 * acceleration, d̂ is the down vector (so d̂ × x̂ = right), and c absorbs a constant offset (gravity leakage from a
 * small tilt error, accelerometer bias). The model is linear in θ = (x, c), so a recursive weighted least
 * squares with exponential forgetting gives x̂ = normalise(x ⟂ d̂). Unlike PCA, the signed references fix the
 * direction: there is no 180° ambiguity, and corners add information instead of contaminating the estimate.
 */
class ForwardAxisEstimator(private var forgettingTauS: Double) {
    private var a = Matrix(6, 6) // Σ w Wᵀ W
    private var y = DoubleArray(6) // Σ w Wᵀ h̄
    private var residualSq = 0.0 // Σ w |residual|² (forgotten like A)
    private var weightSum = 0.0
    private var effectiveCount = 0.0
    private var prior: Vec3? = null
    private var priorStrength = 0.0

    var estimate: Vec3? = null
        private set
    var angleSdRad: Double = Double.POSITIVE_INFINITY
        private set
    var scale: Double = Double.NaN
        private set

    fun setForgettingTau(tauS: Double) {
        forgettingTauS = tauS
    }

    /** True when x̂ is usable: angular sd ≤ 5°, enough evidence and a physically plausible scale. */
    val isValid: Boolean
        get() = estimate != null && angleSdRad <= VALID_SD_RAD && effectiveCount >= MIN_EQUATIONS &&
            scale in 0.4..1.6

    /**
     * Add one interval. [meanH] = mean horizontal specific force (phone frame), [aLong] = GNSS Doppler
     * acceleration over the same interval, [meanLatDown] = mean of a_lat·d̂, [meanDown] = mean d̂,
     * [intervalS] the interval length (drives forgetting), [sigma] the expected per-axis noise (m/s²).
     */
    fun addInterval(meanH: Vec3, aLong: Double, meanLatDown: Vec3, meanDown: Vec3, intervalS: Double, sigma: Double) {
        // Forget only as fast as new information arrives (audit H4). An interval of steady cruising (no longitudinal or
        // lateral acceleration) says nothing about x, so it must not erase what earlier accelerations taught; otherwise
        // the axis decays on every straight and speed/jerk fall back to GNSS only. A real placement change is caught
        // by PlacementChangeDetector, which resets the regression.
        val excitation = (aLong * aLong + meanLatDown.norm() * meanLatDown.norm()) / (sigma * sigma)
        val lambda = exp(-intervalS / forgettingTauS * kotlin.math.min(1.0, excitation / EXCITATION_REF))
        a = a * lambda
        for (i in y.indices) y[i] *= lambda
        residualSq *= lambda
        weightSum *= lambda
        effectiveCount *= lambda
        priorStrength *= lambda

        val w = 1.0 / (sigma * sigma)
        // Rows of W = [M | I], M = a_long·I + [L]×, so that W θ = M x + c.
        val l = meanLatDown
        val rows = arrayOf(
            doubleArrayOf(aLong, -l.z, l.y, 1.0, 0.0, 0.0),
            doubleArrayOf(l.z, aLong, -l.x, 0.0, 1.0, 0.0),
            doubleArrayOf(-l.y, l.x, aLong, 0.0, 0.0, 1.0),
        )
        val h = doubleArrayOf(meanH.x, meanH.y, meanH.z)
        // Residual against the current estimate, before adding this interval (for σ_res).
        val theta = solve()
        if (theta != null) {
            for (r in 0 until 3) {
                var pred = 0.0
                for (j in 0 until 6) pred += rows[r][j] * theta[j]
                val e = h[r] - pred
                residualSq += w * e * e
            }
            weightSum += 3 * w
        }
        for (r in 0 until 3) for (i in 0 until 6) {
            y[i] += w * rows[r][i] * h[r]
            for (j in 0 until 6) a[i, j] = a[i, j] + w * rows[r][i] * rows[r][j]
        }
        effectiveCount += 1.0
        refresh(meanDown)
    }

    /**
     * Forget the regression after a placement change, keeping the old x̂ as a weak prior so the estimate does
     * not have to restart from nothing if the change was only a small shift.
     */
    fun reset(keepWeakPrior: Boolean) {
        prior = if (keepWeakPrior) estimate else null
        priorStrength = if (prior != null) PRIOR_STRENGTH else 0.0
        a = Matrix(6, 6)
        y = DoubleArray(6)
        residualSq = 0.0
        weightSum = 0.0
        effectiveCount = 0.0
        estimate = null
        angleSdRad = Double.POSITIVE_INFINITY
        scale = Double.NaN
    }

    /** Recent normalised residual level (dimensionless, ≈ 1 when the noise model fits). */
    fun normalisedResidual(): Double = if (weightSum > 0) sqrt(residualSq / weightSum) else Double.NaN

    private fun solve(): DoubleArray? {
        val m = a.copy()
        val rhs = y.copyOf()
        // Weak ridge on the offset c (keeps it bounded on straight, steady roads) and on x towards the prior.
        for (i in 3 until 6) m[i, i] = m[i, i] + OFFSET_RIDGE
        val pr = prior
        for (i in 0 until 3) {
            m[i, i] = m[i, i] + priorStrength + 1e-9
            if (pr != null) rhs[i] += priorStrength * pr[i]
        }
        return m.solveSpd(rhs)
    }

    private fun refresh(meanDown: Vec3) {
        val theta = solve() ?: return
        val x = Vec3(theta[0], theta[1], theta[2])
        val d = meanDown.normalized()
        val horizontal = x.rejectFrom(d)
        val n = horizontal.norm()
        if (n < 1e-6) return
        val xHat = horizontal / n
        scale = n
        estimate = xHat
        // Angular sd: uncertainty of x along the horizontal direction perpendicular to x̂, divided by |x|.
        val m = a.copy()
        for (i in 3 until 6) m[i, i] = m[i, i] + OFFSET_RIDGE
        for (i in 0 until 3) m[i, i] = m[i, i] + priorStrength + 1e-9
        val cov = m.inverseSpd() ?: return
        val sigma2 = if (weightSum > 0) (residualSq / weightSum).coerceAtLeast(0.05) else 1.0
        val u = d cross xHat
        var v = 0.0
        for (i in 0 until 3) for (j in 0 until 3) v += u[i] * cov[i, j] * u[j]
        angleSdRad = sqrt(v * sigma2) / n
    }

    companion object {
        /** Interval excitation (signal²/σ²) at which the full forgetting rate applies. */
        const val EXCITATION_REF = 1.0
        val VALID_SD_RAD = 5.0 * kotlin.math.PI / 180.0
        const val MIN_EQUATIONS = 15.0
        private const val OFFSET_RIDGE = 1e-3
        private const val PRIOR_STRENGTH = 2.0

        /** Angle between two unit vectors (rad). */
        fun angleBetween(a: Vec3, b: Vec3): Double = acos((a dot b).coerceIn(-1.0, 1.0))
    }
}
