package app.ridebuddy.core

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LatLon
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import kotlinx.serialization.Serializable

/**
 * Result of [RideProcessor.finish] (CONTRACTS §2). [summary], [corners] and [style] are the contract payloads;
 * [extras] holds additional on-device analysis that is not part of any wire contract (histograms, event lists,
 * the simplified route for `submit_ride.routeGeoJson`).
 */
data class RideResult(
    val summary: RideSummary,
    val corners: List<Corner>,
    val style: RidingStyleProfile,
    val extras: RideExtras,
)

/** Non-contract analysis outputs, for on-device screens and diagnostics. */
@Serializable
data class RideExtras(
    /** Moving time (s) per 5° bin of effective lean, index 0 = [0°, 5°), last bin open-ended. */
    val leanHistogramLeftS: List<Double>,
    val leanHistogramRightS: List<Double>,
    val leanHistogramBinDeg: Double,
    val brakingEvents: List<EventInfo>,
    val accelerationEvents: List<EventInfo>,
    /** Simplified route (Douglas–Peucker 5 m, ≤ 2000 points) as used for the encoded polyline. */
    val route: List<LatLon>,
    /** GNSS Doppler lag adopted for this ride (s), 0 when none was estimated. */
    val gnssSpeedLagS: Double,
    val crashRejections: Int,
    /**
     * v1.9 (CONTRACTS §5.5): a compact trace per corner for replay and the g-g view (feature A4). On-device only: it is
     * not part of the `submit_ride` payload. Empty for results from older cores.
     */
    val cornerTraces: List<CornerTrace> = emptyList(),
    /** v1.9: the trace budget was reached; traces exist for the corners listed in [cornerTraces] only. */
    val cornerTracesTruncated: Boolean = false,
    /** v1.9: optional analyses that failed and were left out of this result (closed set, core README §3.7). */
    val analysisNotes: List<AnalysisNote> = emptyList(),
) {
    /** GeoJSON LineString for `submit_ride(p_payload).routeGeoJson` (CONTRACTS §10); null with < 2 points. */
    fun routeGeoJson(): String? {
        if (route.size < 2) return null
        val coords = route.joinToString(",") { "[${it.lon},${it.lat}]" }
        return """{"type":"LineString","coordinates":[$coords]}"""
    }
}

@Serializable
data class EventInfo(
    val startOffsetS: Double,
    val endOffsetS: Double,
    val peakMps2: Double,
    val onsetJerkMps3: Double?,
    val releaseJerkMps3: Double?,
    val inCorner: Boolean,
)

/** v1.9: an optional post-ride analysis failed; the rest of the result is complete (core README §3.7). */
@Serializable
enum class AnalysisNote { LIGHT_FAILED, CLIMBS_FAILED, CORNER_TRACES_FAILED }

/** A braking event's span (ride offsets, s) that overlaps a corner trace. */
@Serializable
data class TraceSpan(val startOffsetS: Double, val endOffsetS: Double)

/** Typical (median) 1σ of each trace channel over the trace. */
@Serializable
data class TraceSd(
    val speedMps: Double?,
    val leanRad: Double?,
    val bikeLeanRad: Double?,
    val longAccelMps2: Double?,
    val latAccelMps2: Double?,
)

/**
 * One corner's trace (v1.9, CONTRACTS §5.5): uniform samples from [startOffsetS] every [sampleIntervalS] (0.1 s, or
 * 0.2 s for a long corner), from 3 s before entry to 3 s after exit. Channels are parallel arrays (null = not
 * estimable at that sample, e.g. lean below 4 m/s): speed, effective lean (bike + rider, signed + right), bike lean
 * (MEASURED or ESTIMATED as `summary.lean.bike.method`), longitudinal and lateral acceleration (vehicle frame, §1.4
 * signs). [confidence] has one character per sample: `h`, `m`, `l` (the lowest confidence of the sample's channels) or
 * `-` (no data). Combined acceleration √(a_long² + a_lat²) is what the rider used, never a share of grip: the tyre-road
 * friction is unknown.
 */
@Serializable
data class CornerTrace(
    val cornerIndex: Int,
    val startOffsetS: Double,
    val sampleIntervalS: Double,
    val speedMps: List<Double?>,
    val leanRad: List<Double?>,
    val bikeLeanRad: List<Double?>,
    val longAccelMps2: List<Double?>,
    val latAccelMps2: List<Double?>,
    val confidence: String,
    val braking: List<TraceSpan>,
    val sd: TraceSd,
    /** Largest combined acceleration sustained for 0.3 s between entry and exit. */
    val peakCombinedAccelMps2: MeasuredValue,
    val peakCombinedOffsetS: Double?,
    val confidenceOverall: Confidence?,
)
