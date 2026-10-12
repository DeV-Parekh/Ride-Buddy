package app.ridebuddy.core.model

import kotlinx.serialization.Serializable

/** Bike class for the combined bike + rider centre-of-mass height used by bike lean (docs/research/bike-lean.md §2.2). */
@Serializable
enum class LeanClass { SCOOTER, COMMUTER, STREET, RETRO, CRUISER, ADV }

/** How bike (chassis) lean was obtained: measured by a rigidly mounted phone, or estimated from effective lean. */
@Serializable
enum class BikeLeanMethod { MEASURED, ESTIMATED }

/**
 * The rider's bike as far as lean geometry goes (CONTRACTS §2, v1.8): stock or fitted tyre section widths (mm) and the
 * class. Every field may be unknown; core then uses a conservative default k with a wider sd.
 */
@Serializable
data class BikeGeometry(
    val tyreFrontWidthMm: Double? = null,
    val tyreRearWidthMm: Double? = null,
    val leanClass: LeanClass? = null,
)

/**
 * Bike lean of a ride (CONTRACTS §5.1, v1.8). [tyreK] and [tyreKSd] are the tyre factor used, so a result can be
 * reproduced, and re-derived when k is calibrated later. Effective lean stays in [LeanSummary] itself.
 */
@Serializable
data class BikeLeanSummary(
    val method: BikeLeanMethod,
    val maxLeftRad: MeasuredValue,
    val maxRightRad: MeasuredValue,
    val tyreK: Double,
    val tyreKSd: Double,
)
