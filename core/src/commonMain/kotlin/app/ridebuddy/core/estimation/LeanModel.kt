package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.G0
import app.ridebuddy.core.model.BikeGeometry
import app.ridebuddy.core.model.BikeLeanMethod
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ConfidenceRules
import app.ridebuddy.core.model.LeanClass
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.MeasuredValue
import kotlin.math.abs
import kotlin.math.atan
import kotlin.math.cos
import kotlin.math.sqrt

/**
 * Kinematic ("effective") lean φ_eff = atan(v·ψ̇ / g₀) and its uncertainty (CONTRACTS §3.3, research §5.2).
 *
 * In a steady turn the resultant of gravity and the centrifugal force passes through the tyre contact line, so
 * φ_eff is the inclination of the combined bike + rider centre of mass. It does not depend on phone orientation
 * and is unaffected by the rider hanging off. With zero-width tyres assumed, the chassis lean is typically
 * 10–20 % larger (tyre-width correction, research §5.3).
 */
object LeanModel {
    /**
     * Below this speed (≈ 11 km/h) lean is reported as null: riders dab or put a foot down, slip the clutch and balance
     * with large steering corrections, so the ground force no longer passes through the tyre contact line alone and the
     * relative GNSS speed error grows (docs/research/core.md §16). v0.3.2: 4 → 3 m/s.
     */
    const val MIN_SPEED_MPS = 3.0

    /** Between [MIN_SPEED_MPS] and this speed lean confidence is capped at LOW. v0.3.2: 6 → 4 m/s. */
    const val LOW_CONFIDENCE_SPEED_MPS = 4.0

    /**
     * Between [LOW_CONFIDENCE_SPEED_MPS] and this speed lean confidence is capped at MEDIUM: junction turns are short
     * and mostly transient, and the roll-acceleration term of the sd is an analytical bound the simulator does not
     * model (research §16).
     */
    const val MEDIUM_CONFIDENCE_SPEED_MPS = 6.0

    /** Confidence cap of an effective lean measured at [speedMps] (CONTRACTS §3.2/§3.3, v1.9.3). */
    fun speedCap(speedMps: Double): Confidence = when {
        speedMps.isNaN() || speedMps < LOW_CONFIDENCE_SPEED_MPS -> Confidence.LOW
        speedMps < MEDIUM_CONFIDENCE_SPEED_MPS -> Confidence.MEDIUM
        else -> Confidence.HIGH
    }

    private val MODEL_FLOOR_RAD = 0.5 * kotlin.math.PI / 180
    private const val MODEL_RELATIVE = 0.03
    private const val TRANSIENT_LAG_S = 0.15

    /**
     * Roll-inertia length L = h·cos²φ + k²/h (m) of bike + rider: during roll acceleration the steady-turn relation
     * becomes tan φ = (v·ψ̇ + L·φ̈)/g (research §16.2). h ≈ 0.62–0.70 m, roll radius of gyration about the CoM k ≈ 0.25–0.3 m.
     */
    const val ROLL_INERTIA_LENGTH_M = 0.75

    /**
     * Lateral offset of the line of support from steering at low speed: the front contact moves by trail·sin δ with
     * δ ≈ wheelbase/R, giving an angle ≈ trail·b/(R·h) ≈ 0.08 m / R (trail 0.09 m, CoM 0.6 m ahead of the rear axle,
     * h 0.68 m; research §16.2). Negligible above ≈ 10 m/s, ≈ 0.5° at R = 9 m.
     */
    const val STEER_GEOMETRY_M = 0.08

    fun leanRad(speedMps: Double, yawRateRadps: Double): Double = atan(speedMps * yawRateRadps / G0)

    /**
     * 1σ of φ_eff: propagation dφ = cos²φ·(ψ̇·dv + v·dψ̇)/g₀ (sensor terms) in quadrature with the steady-state
     * model error (0.5° + 3 % of |φ|), the transient lag of the equilibrium relation (0.15 s·|dφ/dt|), the roll
     * acceleration (L·|φ̈|/g₀, when [leanAccelRadps2] is known) and the low-speed steering geometry (0.08 m·|ψ̇|/v).
     */
    fun leanSd(
        speedMps: Double,
        yawRateRadps: Double,
        speedSd: Double,
        yawRateSd: Double,
        leanRateRadps: Double,
        leanAccelRadps2: Double = 0.0,
    ): Double {
        val phi = leanRad(speedMps, yawRateRadps)
        val c2 = cos(phi) * cos(phi)
        val sensor = c2 / G0 * sqrt(sq(yawRateRadps * speedSd) + sq(speedMps * yawRateSd))
        val model = MODEL_FLOOR_RAD + MODEL_RELATIVE * abs(phi)
        val transient = TRANSIENT_LAG_S * abs(leanRateRadps)
        val roll = if (leanAccelRadps2.isFinite()) ROLL_INERTIA_LENGTH_M * abs(leanAccelRadps2) * cos(phi) / G0 else 0.0
        val geometry = STEER_GEOMETRY_M * abs(yawRateRadps) / speedMps.coerceAtLeast(1.0)
        return sqrt(sensor * sensor + model * model + transient * transient + roll * roll + geometry * geometry)
    }

    /** Lateral (centripetal) acceleration sd: a_lat = v·ψ̇. */
    fun latAccelSd(speedMps: Double, yawRateRadps: Double, speedSd: Double, yawRateSd: Double): Double =
        sqrt(sq(yawRateRadps * speedSd) + sq(speedMps * yawRateSd))

    /**
     * Estimated chassis lean from the effective lean with tyre factor k = r_t/(h − r_t) (research §5.3):
     * φ_chassis = φ_eff + asin(k·sin φ_eff). Diagnostic only; not a contract output.
     */
    fun chassisFromEffective(phiEff: Double, k: Double): Double = phiEff + kotlin.math.asin(k * kotlin.math.sin(phiEff))

    // ------------------------------------------------------------------ bike (chassis) lean, CONTRACTS §3.3 v1.8

    /** Combined bike + rider CoM height above ground (m) by class, rider ≈ 75 kg (docs/research/bike-lean.md §2.2). */
    private fun comHeight(c: LeanClass?): Double = when (c) {
        LeanClass.SCOOTER -> 0.62
        LeanClass.COMMUTER -> 0.68
        LeanClass.STREET -> 0.66
        LeanClass.RETRO -> 0.65
        LeanClass.CRUISER -> 0.62
        LeanClass.ADV -> 0.70
        null -> 0.66
    }

    /** k with unknown tyres, and its sd (bike-lean.md §9). */
    const val DEFAULT_TYRE_K = 0.10
    const val DEFAULT_TYRE_K_SD = 0.04
    const val KNOWN_TYRE_K_SD = 0.03

    /**
     * Tyre factor k = r_eff / (h − r_eff) and its sd. r_eff = 0.55·(0.45·W_front + 0.55·W_rear): a crown radius of
     * 0.55 × section width, weighted by the static load on each wheel (bike-lean.md §1.4, §2.1).
     */
    fun tyreK(bike: BikeGeometry?): Pair<Double, Double> {
        val wf = bike?.tyreFrontWidthMm?.takeIf { it in 40.0..250.0 }
        val wr = bike?.tyreRearWidthMm?.takeIf { it in 40.0..350.0 }
        if (wf == null || wr == null) return Pair(DEFAULT_TYRE_K, DEFAULT_TYRE_K_SD)
        val r = 0.55 * (0.45 * wf + 0.55 * wr) / 1000.0
        val h = comHeight(bike.leanClass)
        return Pair(r / (h - r), KNOWN_TYRE_K_SD)
    }

    /** Below this speed the posture term of the bike-lean sd is tripled (counter-weighting, research §16.3). */
    const val LOW_SPEED_POSTURE_MPS = 5.0

    /** The wheels' gyroscopic moment needs ≈ 2 % more lean than the steady-turn relation (bike-lean.md §1.5). */
    const val GYRO_FACTOR = 1.02

    /** Bike lean estimated from effective lean: φ_c = φ_g + asin(k·sin φ_g), φ_g = atan(1.02·tan φ_eff). */
    fun bikeFromEffective(phiEff: Double, k: Double): Double {
        val phiG = kotlin.math.atan(GYRO_FACTOR * kotlin.math.tan(phiEff))
        return chassisFromEffective(phiG, k)
    }

    /**
     * 1σ of the estimated bike lean: the effective-lean sd through the derivative of the transform, the tyre factor
     * (σ_k·sin φ / √(1 − k²sin²φ)) and the rider's unobservable posture (max(0.5°, 6 % of φ), doubled below 8 m/s where
     * riders counter-weight; tripled below 5 m/s, where slow-turn technique teaches "lean the bike, keep the body
     * upright", research §16.3), in quadrature (bike-lean.md §9.3).
     */
    fun bikeLeanSd(phiEff: Double, sdEff: Double, k: Double, sigmaK: Double, speedMps: Double): Double {
        val s = kotlin.math.sin(abs(phiEff))
        val root = sqrt((1 - k * k * s * s).coerceAtLeast(1e-6))
        val deriv = GYRO_FACTOR * (1 + k * kotlin.math.cos(phiEff) / root)
        val kTerm = sigmaK * s / root
        var posture = maxOf(0.5 * kotlin.math.PI / 180, 0.06 * abs(phiEff))
        if (speedMps < LOW_SPEED_POSTURE_MPS) posture *= 3 else if (speedMps < 8.0) posture *= 2
        return sqrt(sq(deriv * sdEff) + sq(kTerm) + sq(posture))
    }

    /**
     * Bike lean for an effective-lean value: the same value when [method] is ATTITUDE (a rigid mount measures the
     * chassis), otherwise the estimate, never above MEDIUM because posture is unobservable from a pocket.
     */
    fun bikeLeanMv(eff: MeasuredValue, method: LeanMethod, k: Double, sigmaK: Double, speedMps: Double, signed: Boolean = true): MeasuredValue {
        val v = eff.value ?: return MeasuredValue.UNAVAILABLE
        val c = eff.confidence ?: return MeasuredValue.UNAVAILABLE
        if (method == LeanMethod.ATTITUDE) return eff
        val phi = if (signed) v else abs(v)
        val est = bikeFromEffective(phi, k)
        val sd = bikeLeanSd(phi, eff.sd ?: 0.05, k, sigmaK, speedMps)
        val conf = ConfidenceRules.lean(sd).cap(c).cap(Confidence.MEDIUM)
        return MeasuredValue.of(kotlin.math.round(est * 10000) / 10000, conf, kotlin.math.round(sd * 10000) / 10000)
    }

    fun bikeLeanMethod(method: LeanMethod): BikeLeanMethod = if (method == LeanMethod.ATTITUDE) BikeLeanMethod.MEASURED else BikeLeanMethod.ESTIMATED

    private fun sq(x: Double) = x * x
}
