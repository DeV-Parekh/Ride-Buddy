package app.ridebuddy.core.estimation

import app.ridebuddy.core.sensor.GnssFix
import kotlin.math.abs

/**
 * Input hygiene for GNSS fixes. The engine passes fixes unchanged (CONTRACTS §2), so a receiver or driver glitch can
 * deliver NaN, infinite or physically impossible fields. One such value must not poison a whole ride (a NaN altitude
 * once made the summary unserialisable), so every optional field that is not a plausible number becomes `null`
 * ("not reported"), exactly as if the receiver had not provided it. A fix without a usable position is dropped.
 *
 * The same rule runs on the device and in a replay of the `.rbr` file, so both stay identical.
 */
internal object GnssSanitizer {
    /** Altitudes outside this range (m) are receiver errors: the highest motorable road is below 6 km. */
    const val MIN_ALT_M = -1_000.0
    const val MAX_ALT_M = 10_000.0

    /** Doppler speeds above this (m/s) are dropped as receiver errors (audit H2). */
    const val MAX_PLAUSIBLE_SPEED_MPS = 70.0

    /** Returns the fix with implausible optional fields cleared, or null when its position is unusable. */
    fun sanitize(f: GnssFix): GnssFix? {
        if (!f.lat.isFinite() || !f.lon.isFinite() || abs(f.lat) > 90.0 || abs(f.lon) > 180.0) return null
        val clean = f.copy(
            altEllM = altitude(f.altEllM),
            altMslM = altitude(f.altMslM),
            hAccM = nonNegative(f.hAccM),
            vAccM = nonNegative(f.vAccM),
            // No motorcycle on a public road reaches 70 m/s (252 km/h); such a Doppler speed is a receiver error.
            speedMps = nonNegative(f.speedMps)?.takeIf { it <= MAX_PLAUSIBLE_SPEED_MPS },
            speedAccMps = nonNegative(f.speedAccMps),
            courseRad = f.courseRad?.takeIf { it.isFinite() },
            courseAccRad = nonNegative(f.courseAccRad),
            satellitesUsed = f.satellitesUsed?.takeIf { it >= 0 },
        )
        return if (clean == f) f else clean
    }

    private fun altitude(x: Double?): Double? = x?.takeIf { it.isFinite() && it in MIN_ALT_M..MAX_ALT_M }

    private fun nonNegative(x: Double?): Double? = x?.takeIf { it.isFinite() && it >= 0.0 }
}
