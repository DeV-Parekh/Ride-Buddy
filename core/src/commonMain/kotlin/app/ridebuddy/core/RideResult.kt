package app.ridebuddy.core

import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LatLon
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
