package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Mat3
import app.ridebuddy.core.math.Matrix
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import kotlin.math.PI
import kotlin.math.sqrt

/**
 * Error-state Kalman filter for the phone's tilt (gravity direction) and gyro bias (research note §2.2).
 *
 * Nominal state: q (rotation phone → L, a local-level frame with z down and unreferenced yaw) and the gyro bias
 * b (phone frame, rad/s). Error state δx = [δθ, δb] with the right perturbation q_true = q ⊗ Exp(δθ)
 * (Solà 2017, "Quaternion kinematics for the error-state Kalman filter").
 *
 * The accelerometer update uses `z = f̄ − a_comp`, the block-mean specific force minus the vehicle's own
 * horizontal acceleration (longitudinal + centripetal). Without this compensation the filter's vertical slaves
 * to the bike frame in long corners (the coordinated-turn trap, research §2.1).
 */
class AttitudeEskf(
    private val gyroNoiseDensity: Double = 2.5e-4, // σ_g, rad/s/√Hz (Android CDD HiFi limit 0.014 °/s/√Hz)
    private val biasRandomWalk: Double = 2e-5, // σ_bw, rad/s²/√Hz (estimate)
    private val scaleFactorSd: Double = 0.01, // gyro scale-factor error after OS calibration (research §11: 1–2 %)
    private val adaptiveAccelNoise: Boolean = true,
) {
    var q: Quaternion = Quaternion.IDENTITY
        private set
    var bias: Vec3 = Vec3.ZERO
        private set
    var p: Matrix = Matrix.identity(6)
        private set
    var initialised = false
        private set

    private var consecutiveAccelRejections = 0

    /**
     * Adaptive scale of the accelerometer-update noise (covariance matching, Mehra 1970): the mean normalised
     * innovation squared of a consistent filter equals the measurement dimension (3). When the phone's motion is
     * less rigid than the model assumes (a swinging bag), the NIS runs high, R is scaled up, and the filter's tilt
     * uncertainty — which feeds the yaw-rate and lean sd — stays honest. Bounded to [1, 10].
     */
    var accelNoiseScale = 1.0
        private set
    private var meanNis = Double.NaN

    /** Unit "down" vector expressed in the phone frame: d̂ = R(q)ᵀ e_z. */
    fun down(): Vec3 = q.inverseRotate(Vec3.Z)

    /**
     * Start from a measured down direction. [tiltSdRad] and [biasSdRadps] set the initial covariance
     * (research §2.2: 5° and 0.5 °/s when started from a quasi-static window).
     */
    fun initialise(downInPhone: Vec3, tiltSdRad: Double, biasSdRadps: Double, initialBias: Vec3 = Vec3.ZERO) {
        // R(q) must map d̂ (phone) onto e_z (L): q = rotation taking d̂ to e_z.
        q = Quaternion.fromTwoVectors(downInPhone.normalized(), Vec3.Z)
        bias = initialBias
        val tv = tiltSdRad * tiltSdRad
        val bv = biasSdRadps * biasSdRadps
        p = Matrix.diagonal(tv, tv, tv, bv, bv, bv)
        initialised = true
        consecutiveAccelRejections = 0
        pendingRotation = Quaternion.IDENTITY
        pendingDtS = 0.0
    }

    private var pendingRotation = Quaternion.IDENTITY
    private var pendingDtS = 0.0

    /**
     * Propagate with one gyro sample over [dtS] seconds (zero-order hold). The nominal quaternion is integrated at
     * the full sample rate; the covariance is propagated in ≤ 50 ms batches with the accumulated rotation, which
     * is equivalent to first order for the rotations seen on a motorcycle and 10× cheaper.
     */
    fun propagate(omegaMeasured: Vec3, dtS: Double) {
        if (!initialised || dtS <= 0) return
        val step = Quaternion.exp((omegaMeasured - bias) * dtS)
        q = (q * step).normalized()
        pendingRotation = pendingRotation * step
        pendingDtS += dtS
        if (pendingDtS >= COVARIANCE_BATCH_S) flushCovariance()
    }

    /**
     * Apply the batched covariance propagation: F = [[R(Δθ)ᵀ, −IΔt], [0, I]],
     * Q = diag((σ_g²Δt + (s·|Δθ|)²)·I, σ_bw²Δt·I). The (s·|Δθ|)² term is the gyro scale-factor error s on the
     * rotation Δθ of the batch: without it the filter grows overconfident in a phone that rotates a lot (pocket sway,
     * roll-in) and stops listening to the accelerometer.
     */
    fun flushCovariance() {
        if (pendingDtS <= 0) return
        val dt = pendingDtS
        val rotation = pendingRotation.normalized().angle()
        val rT = pendingRotation.normalized().toMatrix().transpose()
        val f = Matrix.identity(6)
        f[0, 0] = rT.m00; f[0, 1] = rT.m01; f[0, 2] = rT.m02
        f[1, 0] = rT.m10; f[1, 1] = rT.m11; f[1, 2] = rT.m12
        f[2, 0] = rT.m20; f[2, 1] = rT.m21; f[2, 2] = rT.m22
        f[0, 3] = -dt; f[1, 4] = -dt; f[2, 5] = -dt
        val qg = gyroNoiseDensity * gyroNoiseDensity * dt + (scaleFactorSd * rotation) * (scaleFactorSd * rotation)
        val qb = biasRandomWalk * biasRandomWalk * dt
        p = (f * p * f.transpose() + Matrix.diagonal(qg, qg, qg, qb, qb, qb)).symmetrize()
        pendingRotation = Quaternion.IDENTITY
        pendingDtS = 0.0
        clampYawVariance()
    }

    /** Inflate the tilt covariance, e.g. after a long IMU gap or a placement change. */
    fun inflateTilt(tiltSdRad: Double, biasSdRadps: Double? = null) {
        flushCovariance()
        val tv = tiltSdRad * tiltSdRad
        for (i in 0 until 3) {
            if (p[i, i] < tv) p[i, i] = tv
        }
        if (biasSdRadps != null) {
            val bv = biasSdRadps * biasSdRadps
            for (i in 3 until 6) if (p[i, i] < bv) p[i, i] = bv
        }
    }

    /**
     * Add [tiltVarianceRad2] to the tilt covariance (isotropic): rotation that happened but could not be measured,
     * e.g. during an IMU delivery gap.
     */
    fun addTiltVariance(tiltVarianceRad2: Double) {
        flushCovariance()
        for (i in 0 until 3) p[i, i] = p[i, i] + tiltVarianceRad2
    }

    /**
     * Accelerometer update. [z] = f̄ − a_comp (phone frame), predicted h = −g₀·d̂, H = [−g₀[d̂]×, 0].
     * [r] is the 3×3 measurement covariance. The update is χ²-gated (NIS > 16.27 = χ²₃ at 99.9 %); after 20
     * consecutive rejections it is accepted with R×10 to avoid lock-out after a real change.
     */
    fun accelUpdate(z: Vec3, r: Mat3): UpdateOutcome {
        if (!initialised) return UpdateOutcome.SKIPPED
        flushCovariance()
        val d = down()
        val predicted = d * -G0
        val innovation = z - predicted
        val hTheta = Mat3.skew(d).toMatrix() * -G0
        val h = Matrix(3, 6)
        for (i in 0 until 3) for (j in 0 until 3) h[i, j] = hTheta[i, j]
        var rm = r.toMatrix() * accelNoiseScale
        val nis = nis(h, rm, innovation)
        adaptNoiseScale(nis)
        if (nis > CHI2_3_999) {
            consecutiveAccelRejections++
            if (consecutiveAccelRejections < FORCE_ACCEPT_AFTER) return UpdateOutcome.REJECTED
            rm = rm * 10.0
        }
        consecutiveAccelRejections = 0
        applyUpdate(h, rm, doubleArrayOf(innovation.x, innovation.y, innovation.z))
        return UpdateOutcome.ACCEPTED
    }

    /**
     * GNSS course-rate update (research §2.2): [measuredYawRate] = Δcourse/Δt; predicted = mean (ω − b)·d̂ over the
     * same interval, supplied as [predictedYawRate] with the interval means [meanOmega] and [meanDown].
     * H = [(ω̄ × d̄)ᵀ, −d̄ᵀ]. Gated with χ²₁ at 99.9 % (10.83).
     */
    fun yawRateUpdate(
        measuredYawRate: Double,
        predictedYawRate: Double,
        meanOmega: Vec3,
        meanDown: Vec3,
        variance: Double,
    ): UpdateOutcome {
        if (!initialised) return UpdateOutcome.SKIPPED
        flushCovariance()
        val w = meanOmega - bias
        val hTheta = w cross meanDown
        val h = Matrix.row(hTheta.x, hTheta.y, hTheta.z, -meanDown.x, -meanDown.y, -meanDown.z)
        val rm = Matrix.diagonal(variance)
        val innovation = measuredYawRate - predictedYawRate
        if (nis(h, rm, Vec3(innovation, 0.0, 0.0), scalar = true) > CHI2_1_999) return UpdateOutcome.REJECTED
        applyUpdate(h, rm, doubleArrayOf(innovation))
        return UpdateOutcome.ACCEPTED
    }

    /** Zero-rate update while the vehicle is stationary and still: z = ω̄, h = b. */
    fun zeroRateUpdate(meanOmega: Vec3, sigmaRadps: Double) {
        if (!initialised) return
        flushCovariance()
        val h = Matrix(3, 6)
        h[0, 3] = 1.0; h[1, 4] = 1.0; h[2, 5] = 1.0
        val v = sigmaRadps * sigmaRadps
        val innovation = meanOmega - bias
        applyUpdate(h, Matrix.diagonal(v, v, v), doubleArrayOf(innovation.x, innovation.y, innovation.z))
    }

    /** 1σ tilt uncertainty (rad) for a rotation about the phone-frame unit axis [axis]. */
    fun tiltSdAbout(axis: Vec3): Double {
        val a = axis.normalized()
        var v = 0.0
        for (i in 0 until 3) for (j in 0 until 3) v += a[i] * p[i, j] * a[j]
        return sqrt(v.coerceAtLeast(0.0))
    }

    /** 1σ of the gyro bias projected on the vertical, i.e. of the yaw-rate bias (rad/s). */
    fun verticalBiasSd(): Double {
        val d = down()
        var v = 0.0
        for (i in 0 until 3) for (j in 0 until 3) v += d[i] * p[3 + i, 3 + j] * d[j]
        return sqrt(v.coerceAtLeast(0.0))
    }

    /** Horizontal tilt uncertainty: the larger of the two tilt sds perpendicular to d̂. */
    fun horizontalTiltSd(): Double {
        val d = down()
        val u = Vec3.anyPerpendicular(d)
        val v = d cross u
        return maxOf(tiltSdAbout(u), tiltSdAbout(v))
    }

    /** Lightweight copy of the nominal state for the live head prediction (no covariance). */
    fun nominalCopy(): Pair<Quaternion, Vec3> = Pair(q, bias)

    private fun nis(h: Matrix, r: Matrix, innovation: Vec3, scalar: Boolean = false): Double {
        val s = (h * p * h.transpose() + r).symmetrize()
        val sInv = s.inverseSpd() ?: return Double.POSITIVE_INFINITY
        return if (scalar) {
            innovation.x * innovation.x * sInv[0, 0]
        } else {
            val e = doubleArrayOf(innovation.x, innovation.y, innovation.z)
            var acc = 0.0
            for (i in 0 until 3) for (j in 0 until 3) acc += e[i] * sInv[i, j] * e[j]
            acc
        }
    }

    private fun applyUpdate(h: Matrix, r: Matrix, innovation: DoubleArray) {
        val pht = p * h.transpose()
        val s = (h * pht + r).symmetrize()
        val sInv = s.inverseSpd() ?: return
        val k = pht * sInv
        val dx = k * Matrix.column(*innovation)
        // Joseph form keeps P symmetric positive definite: P = (I − KH) P (I − KH)ᵀ + K R Kᵀ.
        val ikh = Matrix.identity(6) - k * h
        p = (ikh * p * ikh.transpose() + k * r * k.transpose()).symmetrize()
        q = (q * Quaternion.exp(Vec3(dx[0, 0], dx[1, 0], dx[2, 0]))).normalized()
        bias += Vec3(dx[3, 0], dx[4, 0], dx[5, 0])
    }

    private fun adaptNoiseScale(nisAtCurrentScale: Double) {
        if (!adaptiveAccelNoise || !nisAtCurrentScale.isFinite()) return
        // NIS of the unscaled model ≈ NIS × current scale (R dominates S for the accelerometer update).
        val raw = nisAtCurrentScale * accelNoiseScale
        meanNis = if (meanNis.isNaN()) raw else meanNis + NIS_SMOOTHING * (raw.coerceAtMost(NIS_CLIP) - meanNis)
        accelNoiseScale = (meanNis / ACCEL_DOF).coerceIn(1.0, MAX_NOISE_SCALE)
    }

    /** Yaw is unobservable without heading aiding; cap its variance at π² so P stays well conditioned. */
    private fun clampYawVariance() {
        val d = down()
        var v = 0.0
        for (i in 0 until 3) for (j in 0 until 3) v += d[i] * p[i, j] * d[j]
        if (v <= MAX_YAW_VAR) return
        val s = sqrt(MAX_YAW_VAR / v)
        // T = blockdiag(I − (1 − s) d̂d̂ᵀ, I) scales only the yaw component.
        val t = Matrix.identity(6)
        for (i in 0 until 3) for (j in 0 until 3) t[i, j] -= (1 - s) * d[i] * d[j]
        p = (t * p * t.transpose()).symmetrize()
    }

    enum class UpdateOutcome { ACCEPTED, REJECTED, SKIPPED }

    companion object {
        const val CHI2_3_999 = 16.27
        const val CHI2_1_999 = 10.83
        const val FORCE_ACCEPT_AFTER = 20
        private const val ACCEL_DOF = 3.0
        private const val NIS_SMOOTHING = 0.01 // ≈ 10 s at 10 Hz
        private const val NIS_CLIP = 50.0
        private const val MAX_NOISE_SCALE = 10.0
        private const val MAX_YAW_VAR = PI * PI
        private const val COVARIANCE_BATCH_S = 0.05
    }
}
