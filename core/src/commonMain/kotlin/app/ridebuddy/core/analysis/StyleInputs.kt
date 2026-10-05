package app.ridebuddy.core.analysis

import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.TurnDirection

/** Per-corner values the style profile and fatigue analysis need (all dynamics, speed only as a stratifier). */
data class CornerStat(
    val offsetS: Double,
    /** Moving time elapsed at the apex (s), used to split the ride into thirds. */
    val movingOffsetS: Double,
    val direction: TurnDirection,
    val radiusM: Double,
    val entrySpeedMps: Double,
    val apexSpeedMps: Double,
    val apexLeanAbsRad: Double,
    val leanRateRms: Double,
    val latJerkRms: Double,
    /** Corner smoothness score (0..100) or NaN for low-speed corners. */
    val score: Double,
    val lowSpeed: Boolean,
    val pattern: BrakingPattern,
    /** The strictest CONTRACTS §3.2 cap over the corner's ticks (IMU unreliable or slow, placement unsettled, mock…). */
    val cap: Confidence = Confidence.HIGH,
) {
    /** Radius bucket of CONTRACTS §5.3: < 30 m, 30–80 m, 80–200 m, > 200 m. */
    val radiusBucket: Int
        get() = when {
            radiusM < 30 -> 0
            radiusM < 80 -> 1
            radiusM < 200 -> 2
            else -> 3
        }

    val cornerClass: Pair<TurnDirection, Int> get() = Pair(direction, radiusBucket)
}

/** Per-event values for braking/acceleration smoothness and fatigue. */
data class EventStat(
    val offsetS: Double,
    val movingOffsetS: Double,
    val speedMps: Double,
    val onsetJerk: Double,
    val releaseJerk: Double,
    val score: Double,
    /** The strictest CONTRACTS §3.2 cap over the event's ticks. */
    val cap: Confidence = Confidence.HIGH,
)

/** Speed band used only to stratify fatigue comparisons (city vs highway), never as a score input. */
fun speedBand(speedMps: Double): Int = when {
    speedMps < 30 / 3.6 -> 0
    speedMps < 60 / 3.6 -> 1
    else -> 2
}
