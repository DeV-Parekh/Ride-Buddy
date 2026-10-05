package app.ridebuddy.core.analysis

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.math.Stats
import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.BrakingTiming
import app.ridebuddy.core.model.LeanUsage
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.model.StyleBasis
import app.ridebuddy.core.model.StyleScope
import app.ridebuddy.core.model.StyleTraits
import app.ridebuddy.core.model.Trait
import app.ridebuddy.core.model.TraitKey
import app.ridebuddy.core.model.VsBaseline
import kotlin.math.max

/**
 * Builds the per-ride RidingStyleProfile (CONTRACTS §5.3). Formulas (documented in core/README.md):
 *
 *  - brakingSmoothness: P50 onset and P50 release jerk of braking events → s(J/6)·s(J/6) geometric mean.
 *  - accelerationSmoothness: P50 onset jerk of acceleration events → s(J/5).
 *  - corneringSmoothness: P50 of per-corner RMS lean rate and RMS lateral jerk → geometric mean of s(L/0.35) and
 *    s(J/4). Low-speed corners (< 4 m/s) are excluded.
 *  - cornerConsistency: within classes of the same direction and radius bucket (n ≥ 3), the CV of entry speed and
 *    of apex lean; count-weighted median CV per input → geometric mean of s(CV/0.15).
 *  - overallSmoothness: basis-weighted mean of the three smoothness scores.
 */
object StyleProfileBuilder {
    data class Input(
        val rideId: String,
        val computedAt: String,
        val movingTimeS: Double,
        val distanceM: Double,
        val corners: List<CornerStat>,
        val braking: List<EventStat>,
        val acceleration: List<EventStat>,
        val leanUsage: LeanUsage,
        val hardBrakingCount: Int,
        val baseline: RidingStyleProfile?,
    )

    fun build(input: Input): RidingStyleProfile {
        val traits = traits(input)
        val fatigue = FatigueAnalyzer.analyze(input.corners, input.braking, input.movingTimeS)
        val timing = brakingTiming(input.corners)
        val vsBaseline = input.baseline?.let { base ->
            val deltas = LinkedHashMap<TraitKey, Double>()
            val mine = traits.byKey()
            val theirs = base.traits.byKey()
            for (k in TraitKey.entries) {
                val a = mine[k]?.score
                val b = theirs[k]?.score
                if (a != null && b != null) deltas[k] = (a - b).toDouble()
            }
            VsBaseline(base.scope, deltas)
        }
        val profile = RidingStyleProfile(
            scope = StyleScope.RIDE,
            rideId = input.rideId,
            computedAt = input.computedAt,
            coreVersion = CORE_VERSION,
            basis = StyleBasis(
                rideCount = 1,
                movingTimeS = input.movingTimeS,
                distanceM = input.distanceM,
                cornerCount = input.corners.size,
                brakingEventCount = input.braking.size,
                accelEventCount = input.acceleration.size,
            ),
            traits = traits,
            brakingTiming = timing,
            leanUsage = input.leanUsage,
            fatigue = fatigue,
            vsBaseline = vsBaseline,
            insights = emptyList(),
        )
        return profile.copy(insights = InsightGenerator.forRide(profile, input.hardBrakingCount))
    }

    fun traits(input: Input): StyleTraits {
        val braking = input.braking.filter { it.onsetJerk.isFinite() || it.releaseJerk.isFinite() }
        val onsetP50 = Stats.median(braking.mapNotNull { it.onsetJerk.takeIf(Double::isFinite) })
        val releaseP50 = Stats.median(braking.mapNotNull { it.releaseJerk.takeIf(Double::isFinite) })
        val brakingTrait = Trait.of(
            if (braking.isEmpty()) null else Scoring.geometricMean(
                Scoring.map(onsetP50, Scoring.BRAKE_JERK_50), Scoring.map(releaseP50, Scoring.BRAKE_JERK_50),
            ).takeIf { it.isFinite() },
            input.braking.size,
            mapOf("onsetJerkP50Mps3" to round2(onsetP50), "releaseJerkP50Mps3" to round2(releaseP50)),
        )

        val accel = input.acceleration.mapNotNull { it.onsetJerk.takeIf(Double::isFinite) }
        val accelP50 = Stats.median(accel)
        val accelTrait = Trait.of(
            if (accel.isEmpty()) null else Scoring.map(accelP50, Scoring.ACCEL_JERK_50).takeIf { it.isFinite() },
            input.acceleration.size,
            mapOf("onsetJerkP50Mps3" to round2(accelP50)),
        )

        val usable = input.corners.filter { !it.lowSpeed && it.leanRateRms.isFinite() && it.latJerkRms.isFinite() }
        val leanRateP50 = Stats.median(usable.map { it.leanRateRms })
        val latJerkP50 = Stats.median(usable.map { it.latJerkRms })
        val corneringTrait = Trait.of(
            if (usable.isEmpty()) null else Scoring.cornerScore(leanRateP50, latJerkP50).takeIf { it.isFinite() },
            usable.size,
            mapOf("leanRateRmsP50Radps" to round3(leanRateP50), "latJerkRmsP50Mps3" to round2(latJerkP50)),
        )

        val consistency = consistency(input.corners)

        val parts = listOf(brakingTrait, accelTrait, corneringTrait).filter { it.score != null && it.basisCount > 0 }
        val basis = parts.sumOf { it.basisCount }
        val overall = if (parts.isEmpty()) null else parts.sumOf { it.score!!.toDouble() * it.basisCount } / basis
        val overallTrait = Trait.of(overall, input.braking.size + input.acceleration.size + usable.size, emptyMap())
        return StyleTraits(brakingTrait, accelTrait, corneringTrait, consistency, overallTrait)
    }

    private fun consistency(corners: List<CornerStat>): Trait {
        val usable = corners.filter { !it.lowSpeed && it.entrySpeedMps.isFinite() && it.apexLeanAbsRad.isFinite() }
        val speedCvs = ArrayList<Double>()
        val leanCvs = ArrayList<Double>()
        val weights = ArrayList<Double>()
        var basis = 0
        for (cls in usable.map { it.cornerClass }.distinct().sortedBy { it.first.ordinal * 10 + it.second }) {
            val members = usable.filter { it.cornerClass == cls }
            if (members.size < 3) continue
            val cvSpeed = Stats.cv(members.map { it.entrySpeedMps })
            val cvLean = Stats.cv(members.map { it.apexLeanAbsRad })
            if (!cvSpeed.isFinite() || !cvLean.isFinite()) continue
            speedCvs.add(cvSpeed)
            leanCvs.add(cvLean)
            weights.add(members.size.toDouble())
            basis += members.size
        }
        if (speedCvs.isEmpty()) return Trait.of(null, 0, emptyMap())
        val speedCv = Stats.weightedMedian(speedCvs, weights)
        val leanCv = Stats.weightedMedian(leanCvs, weights)
        return Trait.of(
            Scoring.consistencyScore(speedCv, leanCv), basis,
            mapOf("entrySpeedCvP50" to round3(speedCv), "apexLeanCvP50" to round3(leanCv)),
        )
    }

    fun brakingTiming(corners: List<CornerStat>): BrakingTiming {
        if (corners.isEmpty()) return BrakingTiming(0.0, 0.0, 0.0, 0.0)
        val n = corners.size.toDouble()
        fun share(p: BrakingPattern) = round3(corners.count { it.pattern == p } / n)
        return BrakingTiming(
            share(BrakingPattern.NONE), share(BrakingPattern.BEFORE_TURN_IN),
            share(BrakingPattern.TRAIL_BRAKING), share(BrakingPattern.MID_CORNER),
        )
    }

    /** CONTRACTS §5.3: leftRightBalance = (maxRight − maxLeft) / max(maxLeft, maxRight). */
    fun leanUsage(absLeans: List<Double>, maxLeft: Double?, maxRight: Double?): LeanUsage {
        val p50 = if (absLeans.isEmpty()) null else round3(Stats.percentile(absLeans, 50.0))
        val p95 = if (absLeans.isEmpty()) null else round3(Stats.percentile(absLeans, 95.0))
        val balance = if (maxLeft != null && maxRight != null && max(maxLeft, maxRight) > 0) {
            round3((maxRight - maxLeft) / max(maxLeft, maxRight))
        } else {
            null
        }
        return LeanUsage(p50, p95, maxLeft?.let(::round3), maxRight?.let(::round3), balance)
    }

    internal fun round2(x: Double) = if (x.isFinite()) kotlin.math.round(x * 100) / 100.0 else x
    internal fun round3(x: Double) = if (x.isFinite()) kotlin.math.round(x * 1000) / 1000.0 else x
}
