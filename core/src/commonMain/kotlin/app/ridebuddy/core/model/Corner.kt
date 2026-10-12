package app.ridebuddy.core.model

import kotlinx.serialization.Serializable

/** Corner schemaVersion 1, CONTRACTS §5.2. */
@Serializable
data class Corner(
    val index: Int,
    val direction: TurnDirection,
    val headingChangeRad: Double,
    val durationS: Double,
    val lengthM: Double,
    val entry: CornerPoint,
    val apex: CornerApex,
    val exit: CornerPoint,
    val maxLeanRad: MeasuredValue,
    val minSpeedMps: MeasuredValue,
    val braking: CornerBraking,
    val exitAccelMps2: MeasuredValue,
    val smoothness: CornerSmoothness,
    val confidence: Confidence,
    /** v1.8: bike (chassis) lean at the corner's max lean; null for results from older cores. */
    val maxBikeLeanRad: MeasuredValue? = null,
)

@Serializable
data class CornerPoint(
    val offsetS: Double,
    val lat: Double?,
    val lon: Double?,
    val speedMps: MeasuredValue,
    val leanRad: MeasuredValue,
)

@Serializable
data class CornerApex(
    val offsetS: Double,
    val lat: Double?,
    val lon: Double?,
    val speedMps: MeasuredValue,
    val leanRad: MeasuredValue,
    val radiusM: MeasuredValue,
)

@Serializable
data class CornerBraking(
    val pattern: BrakingPattern,
    val brakedInCorner: Boolean,
    val maxDecelMps2: MeasuredValue,
    val decelAtEntryMps2: Double?,
    val brakeReleaseOffsetS: Double?,
)

@Serializable
data class CornerSmoothness(
    val score: Int?,
    val leanRateRmsRadps: Double?,
    val latJerkRmsMps3: Double?,
    val longJerkRmsMps3: Double?,
)
