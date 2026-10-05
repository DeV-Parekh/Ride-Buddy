package app.ridebuddy.core.model

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable

/** RidingStyleProfile schemaVersion 1, CONTRACTS §5.3. */
@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class RidingStyleProfile(
    val schemaVersion: Int = 1,
    val scope: StyleScope,
    val rideId: String?,
    val computedAt: String,
    val coreVersion: String,
    val basis: StyleBasis,
    val traits: StyleTraits,
    val brakingTiming: BrakingTiming,
    val leanUsage: LeanUsage,
    val fatigue: Fatigue,
    /** Present only for scope RIDE when a baseline exists (omitted from JSON otherwise, CONTRACTS §5.3). */
    @EncodeDefault(EncodeDefault.Mode.NEVER) val vsBaseline: VsBaseline? = null,
    /** Present only for ROLLING scopes when a previous window exists (omitted from JSON otherwise). */
    @EncodeDefault(EncodeDefault.Mode.NEVER) val progress: Progress? = null,
    val insights: List<Insight>,
)

@Serializable
data class StyleBasis(
    val rideCount: Int,
    val movingTimeS: Double,
    val distanceM: Double,
    val cornerCount: Int,
    val brakingEventCount: Int,
    val accelEventCount: Int,
)

@Serializable
data class StyleTraits(
    val brakingSmoothness: Trait,
    val accelerationSmoothness: Trait,
    val corneringSmoothness: Trait,
    val cornerConsistency: Trait,
    val overallSmoothness: Trait,
) {
    fun byKey(): Map<TraitKey, Trait> = mapOf(
        TraitKey.brakingSmoothness to brakingSmoothness,
        TraitKey.accelerationSmoothness to accelerationSmoothness,
        TraitKey.corneringSmoothness to corneringSmoothness,
        TraitKey.cornerConsistency to cornerConsistency,
        TraitKey.overallSmoothness to overallSmoothness,
    )
}

@Suppress("EnumEntryName")
@Serializable
enum class TraitKey { brakingSmoothness, accelerationSmoothness, corneringSmoothness, cornerConsistency, overallSmoothness }

@Serializable
data class Trait(
    val score: Int?,
    val band: TraitBand?,
    val confidence: Confidence?,
    val basisCount: Int,
    val inputs: Map<String, Double>,
) {
    companion object {
        /**
         * A trait whose confidence is the CONTRACTS §3.2 score rule for [basisCount], capped by [cap] (the data-quality
         * caps that apply to the events behind it).
         */
        fun of(score: Double?, basisCount: Int, inputs: Map<String, Double>, cap: Confidence = Confidence.HIGH): Trait {
            if (score == null || !score.isFinite()) return Trait(null, null, null, basisCount, inputs.filterFinite())
            val s = kotlin.math.round(score.coerceIn(0.0, 100.0)).toInt()
            return Trait(s, TraitBand.of(s), ConfidenceRules.score(basisCount).cap(cap), basisCount, inputs.filterFinite())
        }

        private fun Map<String, Double>.filterFinite() = filterValues { it.isFinite() }
    }
}

@Serializable
data class BrakingTiming(
    val noBrakingShare: Double,
    val beforeTurnInShare: Double,
    val trailBrakingShare: Double,
    val midCornerShare: Double,
)

@Serializable
data class LeanUsage(
    val p50Rad: Double?,
    val p95Rad: Double?,
    val maxLeftRad: Double?,
    val maxRightRad: Double?,
    val leftRightBalance: Double?,
)

@Serializable
data class Fatigue(
    val evaluated: Boolean,
    val detected: Boolean,
    val confidence: Confidence?,
    val onsetOffsetS: Double?,
    val smoothnessDeltaPct: Double?,
    val consistencyDeltaPct: Double?,
)

@Serializable
data class VsBaseline(val baselineScope: StyleScope, val traitDeltas: Map<TraitKey, Double>)

@Serializable
data class Progress(val previousWindowRideCount: Int, val traitDeltas: Map<TraitKey, Double>)

/** An insight: a key from core's closed set ([InsightKey]) plus numeric params. The app localises the text. */
@Serializable
data class Insight(val key: InsightKey, val params: Map<String, Double>, val confidence: Confidence)

/**
 * Closed set of insight keys (CONTRACTS §5.3). None of them references a speed value, and none compares the
 * rider with anyone else: every insight is about the rider's own riding or their own history.
 */
@Serializable
enum class InsightKey {
    EARLY_ESTIMATE,
    SMOOTH_BRAKING,
    ABRUPT_BRAKING_ONSET,
    SMOOTH_ACCELERATION,
    ABRUPT_THROTTLE,
    SMOOTH_CORNERING,
    CONSISTENT_CORNERS,
    VARIABLE_CORNERS,
    BRAKING_DONE_BEFORE_TURN_IN,
    TRAIL_BRAKING_USED,
    MID_CORNER_BRAKING_FREQUENT,
    LEAN_BALANCE_LEFT_LESS,
    LEAN_BALANCE_RIGHT_LESS,
    FATIGUE_LATE_RIDE,
    STEADY_THROUGHOUT,
    IMPROVED_VS_BASELINE,
    DECLINED_VS_BASELINE,
    HARD_BRAKING_MOMENTS,
}
