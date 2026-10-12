package app.ridebuddy.core.model

import app.ridebuddy.core.sensor.ObdSignal
import kotlinx.serialization.Serializable

/** Live snapshot, CONTRACTS §4. Field names are the wire names. */
@Serializable
data class LiveMetrics(
    val schemaVersion: Int = 1,
    val rideId: String,
    val tNs: Long,
    val utcMs: Long?,
    val state: RecordingState,
    val motion: MotionState,
    val elapsedS: Double,
    val movingTimeS: Double,
    val stoppedTimeS: Double,
    val placement: Placement,
    val placementConfidence: Confidence,
    val gnss: GnssInfo,
    val position: Position?,
    val courseRad: Double?,
    val speedMps: MeasuredValue,
    val maxSpeedMps: MeasuredValue,
    val avgSpeedMps: MeasuredValue,
    val movingAvgSpeedMps: MeasuredValue,
    val distanceM: MeasuredValue,
    val elevationGainM: MeasuredValue,
    val elevationLossM: MeasuredValue,
    val elevationSource: ElevationSource,
    val leanRad: MeasuredValue,
    val leanMethod: LeanMethod,
    val maxLeanLeftRad: MeasuredValue,
    val maxLeanRightRad: MeasuredValue,
    val longAccelMps2: MeasuredValue,
    val latAccelMps2: MeasuredValue,
    val yawRateRadps: Double?,
    val longJerkMps3: Double?,
    val maxBrakingMps2: MeasuredValue,
    val maxAccelMps2: MeasuredValue,
    val maxLatAccelMps2: MeasuredValue,
    val corner: LiveCorner?,
    val cornerCount: Int,
    val braking: LiveBraking,
    val crashCandidate: Boolean,
    val dataQuality: LiveDataQuality,
    val obd: ObdLive?,
    /** v1.8: bike (chassis) lean, measured (rigid mount) or estimated from effective lean; null when unavailable. */
    val bikeLeanRad: MeasuredValue? = null,
    val bikeLeanMethod: BikeLeanMethod? = null,
    val maxBikeLeanLeftRad: MeasuredValue? = null,
    val maxBikeLeanRightRad: MeasuredValue? = null,
)

@Serializable
data class GnssInfo(val status: GnssStatus, val hAccM: Double?, val satellitesUsed: Int?, val fixAgeS: Double?)

@Serializable
data class Position(val lat: Double, val lon: Double, val altM: Double?, val altRef: AltRef, val hAccM: Double?)

@Serializable
data class LiveCorner(val index: Int, val direction: TurnDirection, val phase: CornerPhase)

@Serializable
data class LiveBraking(val active: Boolean, val inCorner: Boolean)

@Serializable
data class LiveDataQuality(
    val accelRateHz: Double,
    val gyroRateHz: Double,
    val baroAvailable: Boolean,
    val gnssGapS: Double,
    val imuGapS: Double,
    val mockLocation: Boolean,
)

@Serializable
data class ObdLive(
    val connected: Boolean,
    val supportedSignals: List<ObdSignal>,
    val engineRpm: Double? = null,
    val coolantTempC: Double? = null,
    val intakeAirTempC: Double? = null,
    val throttlePct: Double? = null,
    val engineLoadPct: Double? = null,
    val mapPa: Double? = null,
    val mafKgps: Double? = null,
    val o2Voltage1V: Double? = null,
    val stftPct: Double? = null,
    val ltftPct: Double? = null,
    val batteryV: Double? = null,
    val vehicleSpeedMps: Double? = null,
    val milOn: Boolean? = null,
    val dtcCount: Int? = null,
)
