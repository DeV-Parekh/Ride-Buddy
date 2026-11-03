package app.ridebuddy.core.model

import kotlinx.serialization.Serializable

// v1.9 (CONTRACTS §5.1, §5.5): day/twilight/night riding (A8) and climbs (A7) in RideSummary; corner traces (A4) in
// RideExtras (local only). All additive and nullable: results from older cores lack them.

/** Sun state by unrefracted solar elevation: DAY > −0.833°, CIVIL_TWILIGHT −6°…−0.833°, NIGHT < −6°. */
@Serializable
enum class SunState { DAY, CIVIL_TWILIGHT, NIGHT }

/** Moving time and distance ridden in one sun state. */
@Serializable
data class LightBucket(val movingTimeS: MeasuredValue, val distanceM: MeasuredValue)

/** The ride entered [state] at [offsetS] (seconds since `startedAt`). */
@Serializable
data class LightTransition(val offsetS: Double, val state: SunState)

/**
 * `RideSummary.light` (v1.9): riding by daylight, civil twilight and night from the NOAA solar elevation at each
 * instant's UTC time and GNSS position. It says nothing about visibility, street lighting or headlight use.
 */
@Serializable
data class LightSummary(
    val method: String = "NOAA_SOLAR_ELEVATION",
    val confidence: Confidence,
    val day: LightBucket,
    val civilTwilight: LightBucket,
    val night: LightBucket,
    /** Moving time with no GNSS position within 30 min (not classified). */
    val unknownMovingTimeS: Double,
    val startState: SunState?,
    /** State changes in time order (at most 12). */
    val transitions: List<LightTransition>,
)

@Serializable
enum class GradeKind { CLIMB, DESCENT }

/** A climb's start or end: ride offset, position (null without a fix nearby) and altitude in `elevation.altRef`. */
@Serializable
data class GradePoint(val offsetS: Double, val lat: Double?, val lon: Double?, val altM: Double)

/** One sustained climb or descent (v1.9). Height change and grades are signed (− for descents). */
@Serializable
data class GradeSegment(
    val kind: GradeKind,
    val start: GradePoint,
    val end: GradePoint,
    val lengthM: MeasuredValue,
    val heightChangeM: MeasuredValue,
    val meanGradeRatio: MeasuredValue,
    /** Steepest mean grade over any [maxGradeWindowM] of the segment (the whole segment when shorter). */
    val maxGradeRatio: MeasuredValue,
    val maxGradeWindowM: Double,
    val maxGradeStartOffsetS: Double?,
    val confidence: Confidence,
)

/**
 * `RideSummary.climbs` (v1.9): sustained climbs and descents on the ride's elevation profile (the same profile as
 * `elevation.gainM`). [source] is `BARO`/`FUSED` with a usable barometer, else `GNSS` with stricter thresholds.
 */
@Serializable
data class ClimbSummary(
    val source: ElevationSource,
    val minHeightChangeM: Double,
    val minLengthM: Double,
    val segments: List<GradeSegment>,
    /** More segments qualified than the cap of 20; the largest by |height change| are kept (in time order). */
    val truncated: Boolean,
)
