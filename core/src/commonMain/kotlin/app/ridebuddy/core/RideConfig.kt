package app.ridebuddy.core

import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.core.model.Placement

/** Version of the core maths. Scores and thresholds are versioned with it (CONTRACTS §5.3). */
const val CORE_VERSION = "0.3.0"

/**
 * Per-ride configuration supplied by the engine.
 *
 * @property bootToUtcOffsetNs initial estimate of `utcNs − tNs` (CONTRACTS §1.2: the engine derives it at start from
 *   `System.currentTimeMillis()` and `elapsedRealtimeNanos()`); refined from GNSS fixes.
 * @property baseline the rider's ROLLING_30D profile, if any, for the per-ride `vsBaseline` (CONTRACTS §5.3).
 * @property declaredPlacement optional user declaration ("phone is mounted / in pocket"); a strong prior.
 * @property accelMaxRangeMps2 `Sensor.getMaximumRange()` of the accelerometer, to detect saturation.
 * @property mountIsHandlebar true when a MOUNTED phone sits on the handlebar (rotates with steering).
 * @property liveTickHz rate of the internal feature pipeline (and of the live corner/braking state machines).
 * @property gnssSpeedLagPriorS the Doppler speed lag estimated on an earlier ride of this phone
 *   (`RideExtras.gnssSpeedLagS`); the lag is a chipset property, so it speeds up convergence. Null when unknown.
 */
data class RideConfig(
    val rideId: String,
    val bootToUtcOffsetNs: Long,
    val timezone: String = "Asia/Kolkata",
    val device: DeviceInfo = DeviceInfo("unknown", "unknown", "android", "unknown", "unknown", "unknown", CORE_VERSION),
    val groupRideId: String? = null,
    val bikeId: String? = null,
    val declaredPlacement: Placement? = null,
    val accelMaxRangeMps2: Double? = null,
    val mountIsHandlebar: Boolean = true,
    val liveTickHz: Double = 20.0,
    /** Maximum lateness of GNSS fixes relative to IMU samples (CONTRACTS §2: up to 2 s; 0.5 s margin). */
    val gnssMaxLatenessS: Double = 2.5,
    val baseline: app.ridebuddy.core.model.RidingStyleProfile? = null,
    val gnssSpeedLagPriorS: Double? = null,
    /** v1.8: tyre widths and class of the bike, for bike (chassis) lean; null when unknown. */
    val bike: app.ridebuddy.core.model.BikeGeometry? = null,
) {
    init {
        require(rideId.isNotBlank()) { "rideId required" }
        require(liveTickHz in 10.0..50.0) { "liveTickHz must be within 10..50 Hz" }
        require(gnssMaxLatenessS in 0.0..10.0)
        require(gnssSpeedLagPriorS == null || gnssSpeedLagPriorS in 0.0..1.5) { "gnssSpeedLagPriorS must be within 0..1.5 s" }
    }
}
