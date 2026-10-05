package app.ridebuddy.core.model

import kotlinx.serialization.Serializable

/** Phone placement, CONTRACTS §3.4. */
@Serializable
enum class Placement { MOUNTED, BODY, BAG, UNKNOWN }

/** Lean method, CONTRACTS §3.3. `FUSED` is reserved and never produced (patent review pending, research §8). */
@Serializable
enum class LeanMethod { KINEMATIC, ATTITUDE, FUSED }

@Serializable
enum class RecordingState { RECORDING, PAUSED }

@Serializable
enum class MotionState { MOVING, STOPPED }

@Serializable
enum class GnssStatus { NO_FIX, FIX, STALE }

@Serializable
enum class AltRef { MSL, ELLIPSOID }

@Serializable
enum class ElevationSource { BARO, GNSS, FUSED }

@Serializable
enum class TurnDirection { LEFT, RIGHT }

@Serializable
enum class CornerPhase { ENTRY, APEX, EXIT }

@Serializable
enum class BrakingPattern { NONE, BEFORE_TURN_IN, TRAIL_BRAKING, MID_CORNER }

@Serializable
enum class StyleScope { RIDE, ROLLING_30D, ALL_TIME }

@Serializable
enum class TraitBand {
    EXCELLENT, GOOD, FAIR, DEVELOPING;

    companion object {
        /** CONTRACTS §5.3: ≥ 80 EXCELLENT, 60–79 GOOD, 40–59 FAIR, < 40 DEVELOPING. */
        fun of(score: Int): TraitBand = when {
            score >= 80 -> EXCELLENT
            score >= 60 -> GOOD
            score >= 40 -> FAIR
            else -> DEVELOPING
        }
    }
}

/**
 * Closed set of `dataQuality.notes` keys owned by core (CONTRACTS §5.1, documented in core/README.md).
 */
@Serializable
enum class DataQualityNote {
    GNSS_GAP_TUNNEL,
    PLACEMENT_CHANGED,
    LOW_IMU_RATE,
    SERVICE_RESTART,
    NO_GYRO,
    NO_ACCEL,
    NO_GNSS,
    IMU_SATURATION,
    DISTANCE_SOURCE_DISAGREE,
    GNSS_SPEED_LAG_ESTIMATED,
    BARO_DYNAMIC_PRESSURE,
    LOW_SPEED_LEAN_SUPPRESSED,
    LATE_SAMPLES_DROPPED,
    GNSS_OUTLIERS_REJECTED,
    MOCK_LOCATION,
    BODY_MOTION_YAW_SUPPRESSED,
    IMPLAUSIBLE_TIMESTAMPS_DROPPED,
}
