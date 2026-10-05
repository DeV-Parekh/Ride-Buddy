package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.G0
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
    /** Below this speed the steady-turn assumption fails; lean is reported as null. */
    const val MIN_SPEED_MPS = 4.0

    /** Between [MIN_SPEED_MPS] and this speed lean confidence is capped at LOW. */
    const val LOW_CONFIDENCE_SPEED_MPS = 6.0

    private val MODEL_FLOOR_RAD = 0.5 * kotlin.math.PI / 180
    private const val MODEL_RELATIVE = 0.03
    private const val TRANSIENT_LAG_S = 0.15

    fun leanRad(speedMps: Double, yawRateRadps: Double): Double = atan(speedMps * yawRateRadps / G0)

    /**
     * 1σ of φ_eff: propagation dφ = cos²φ·(ψ̇·dv + v·dψ̇)/g₀ (sensor terms) in quadrature with the steady-state
     * model error (0.5° + 3 % of |φ|) and the transient lag of the equilibrium relation (0.15 s·|dφ/dt|).
     */
    fun leanSd(speedMps: Double, yawRateRadps: Double, speedSd: Double, yawRateSd: Double, leanRateRadps: Double): Double {
        val phi = leanRad(speedMps, yawRateRadps)
        val c2 = cos(phi) * cos(phi)
        val sensor = c2 / G0 * sqrt(sq(yawRateRadps * speedSd) + sq(speedMps * yawRateSd))
        val model = MODEL_FLOOR_RAD + MODEL_RELATIVE * abs(phi)
        val transient = TRANSIENT_LAG_S * abs(leanRateRadps)
        return sqrt(sensor * sensor + model * model + transient * transient)
    }

    /** Lateral (centripetal) acceleration sd: a_lat = v·ψ̇. */
    fun latAccelSd(speedMps: Double, yawRateRadps: Double, speedSd: Double, yawRateSd: Double): Double =
        sqrt(sq(yawRateRadps * speedSd) + sq(speedMps * yawRateSd))

    /**
     * Estimated chassis lean from the effective lean with tyre factor k = r_t/(h − r_t) (research §5.3):
     * φ_chassis = φ_eff + asin(k·sin φ_eff). Diagnostic only; not a contract output.
     */
    fun chassisFromEffective(phiEff: Double, k: Double): Double = phiEff + kotlin.math.asin(k * kotlin.math.sin(phiEff))

    private fun sq(x: Double) = x * x
}
