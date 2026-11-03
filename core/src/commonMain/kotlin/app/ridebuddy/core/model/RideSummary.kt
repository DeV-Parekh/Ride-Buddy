package app.ridebuddy.core.model

import kotlinx.serialization.Serializable

/** RideSummary schemaVersion 1, CONTRACTS §5.1. */
@Serializable
data class RideSummary(
    val schemaVersion: Int = 1,
    val rideId: String,
    val startedAt: String,
    val endedAt: String,
    val timezone: String,
    val groupRideId: String?,
    val bikeId: String?,
    val device: DeviceInfo,
    val placement: PlacementSummary,
    val durations: Durations,
    val distanceM: MeasuredValue,
    val speed: SpeedSummary,
    val elevation: ElevationSummary,
    val lean: LeanSummary,
    val accel: AccelSummary,
    val corners: CornerCounts,
    val styleProfileRef: StyleProfileRef,
    val route: RouteSummary?,
    val dataQuality: DataQuality,
    val events: RideEvents,
    val obd: ObdSummary?,
    val rawSegments: RawSegments,
    /** v1.9: day / civil twilight / night riding; null without a GNSS time and position (or from older cores). */
    val light: LightSummary? = null,
    /** v1.9: sustained climbs and descents; null without an elevation profile (or from older cores). */
    val climbs: ClimbSummary? = null,
)

@Serializable
data class DeviceInfo(
    val manufacturer: String,
    val model: String,
    val osName: String,
    val osVersion: String,
    val appVersion: String,
    val engineVersion: String,
    val coreVersion: String,
)

@Serializable
data class PlacementSummary(val dominant: Placement, val sharesByPlacement: Map<Placement, Double>, val changes: Int)

@Serializable
data class Durations(val elapsedS: Double, val movingTimeS: Double, val stoppedTimeS: Double, val userPausedS: Double)

@Serializable
data class SpeedSummary(val maxMps: MeasuredValue, val avgMps: MeasuredValue, val movingAvgMps: MeasuredValue)

@Serializable
data class ElevationSummary(
    val gainM: MeasuredValue,
    val lossM: MeasuredValue,
    val minAltM: Double?,
    val maxAltM: Double?,
    val altRef: AltRef,
    val source: ElevationSource,
)

@Serializable
data class LeanSummary(
    val method: LeanMethod,
    val maxLeftRad: MeasuredValue,
    val maxRightRad: MeasuredValue,
    val p95LeftRad: Double?,
    val p95RightRad: Double?,
    /** v1.8: bike (chassis) lean maxima; null for results from older cores. */
    val bike: BikeLeanSummary? = null,
)

@Serializable
data class AccelSummary(
    val maxBrakingMps2: MeasuredValue,
    val maxAccelMps2: MeasuredValue,
    val maxLatAccelMps2: MeasuredValue,
    val brakingEventCount: Int,
    val hardBrakingEventCount: Int,
)

@Serializable
data class CornerCounts(val count: Int, val leftCount: Int, val rightCount: Int)

@Serializable
data class StyleProfileRef(val scope: StyleScope, val rideId: String)

@Serializable
data class RouteSummary(
    val polyline: String,
    val pointCount: Int,
    val bbox: BoundingBox,
    val start: LatLon,
    val end: LatLon,
)

@Serializable
data class BoundingBox(val minLat: Double, val minLon: Double, val maxLat: Double, val maxLon: Double)

@Serializable
data class LatLon(val lat: Double, val lon: Double)

@Serializable
data class DataQuality(
    val overallConfidence: Confidence,
    val accelRateHz: Double,
    val gyroRateHz: Double,
    val baroAvailable: Boolean,
    val gnssGapS: Double,
    val gnssGapCount: Int,
    val imuGapS: Double,
    val serviceRestarts: Int,
    val mockLocation: Boolean,
    val notes: List<DataQualityNote>,
)

@Serializable
data class RideEvents(val crashCandidates: Int, val sosSent: Boolean)

@Serializable
data class ObdSummary(
    val signalsRecorded: List<app.ridebuddy.core.sensor.ObdSignal>,
    val coolantMaxC: Double?,
    val batteryMinV: Double?,
    val dtcsSeen: List<String>,
)

@Serializable
data class RawSegments(val count: Int, val formatVersion: String)
