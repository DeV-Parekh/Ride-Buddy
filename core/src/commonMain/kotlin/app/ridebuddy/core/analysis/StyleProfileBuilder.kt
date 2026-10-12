package app.ridebuddy.core.analysis

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.math.Stats
import app.ridebuddy.core.model.BrakingPattern
import app.ridebuddy.core.model.BrakingTiming
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Placement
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
 *
 * Confidence (CONTRACTS §3.2: the minimum of the score rule and every applicable cap): the basis-count rule, capped
 * by the data quality of the events behind the trait — the cap that at least 75 % of them reach (IMU unreliable or
 * below 50 Hz → LOW, placement unsettled → MEDIUM; [eventCap]) — by mock location (LOW), and by placement: a bag
 * swings like a pendulum, so lean-based traits are LOW and the others at most MEDIUM.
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
        val mockLocation: Boolean = false,
        /** Dominant placement of the ride; null when not known (no placement cap). */
        val dominantPlacement: Placement? = null,
        /** Both ride lean maxima are at least MEDIUM; lean-balance insights need it (audit H6). */
        val leanMaximaReliable: Boolean = true,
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
        return profile.copy(
            insights = InsightGenerator.forRide(
                profile, input.hardBrakingCount,
                cornerInsightsAllowed = input.dominantPlacement != Placement.BAG,
                leanBalanceAllowed = input.dominantPlacement != Placement.BAG && input.leanMaximaReliable,
            ),
        )
    }

    fun traits(input: Input): StyleTraits {
        fun capFor(caps: List<Confidence>, leanBased: Boolean): Confidence {
            var c = eventCap(caps).cap(placementCap(input.dominantPlacement, leanBased))
            if (input.mockLocation) c = Confidence.LOW
            return c
        }
        val braking = input.braking.filter { it.onsetJerk.isFinite() || it.releaseJerk.isFinite() }
        val brakingCap = capFor(input.braking.map { it.cap }, leanBased = false)
        val onsetP50 = Stats.median(braking.mapNotNull { it.onsetJerk.takeIf(Double::isFinite) })
        val releaseP50 = Stats.median(braking.mapNotNull { it.releaseJerk.takeIf(Double::isFinite) })
        val brakingTrait = Trait.of(
            if (braking.isEmpty()) null else Scoring.geometricMean(
                Scoring.map(onsetP50, Scoring.BRAKE_JERK_50), Scoring.map(releaseP50, Scoring.BRAKE_JERK_50),
            ).takeIf { it.isFinite() },
            input.braking.size,
            mapOf("onsetJerkP50Mps3" to round2(onsetP50), "releaseJerkP50Mps3" to round2(releaseP50)),
            brakingCap,
        )

        val accel = input.acceleration.mapNotNull { it.onsetJerk.takeIf(Double::isFinite) }
        val accelP50 = Stats.median(accel)
        val accelCap = capFor(input.acceleration.map { it.cap }, leanBased = false)
        val accelTrait = Trait.of(
            if (accel.isEmpty()) null else Scoring.map(accelP50, Scoring.ACCEL_JERK_50).takeIf { it.isFinite() },
            input.acceleration.size,
            mapOf("onsetJerkP50Mps3" to round2(accelP50)),
            accelCap,
        )

        val usable = input.corners.filter { !it.lowSpeed && it.leanRateRms.isFinite() && it.latJerkRms.isFinite() }
        val corneringCap = capFor(usable.map { it.cap }, leanBased = true)
        val leanRateP50 = Stats.median(usable.map { it.leanRateRms })
        val latJerkP50 = Stats.median(usable.map { it.latJerkRms })
        val corneringTrait = Trait.of(
            if (usable.isEmpty()) null else Scoring.cornerScore(leanRateP50, latJerkP50).takeIf { it.isFinite() },
            usable.size,
            mapOf("leanRateRmsP50Radps" to round3(leanRateP50), "latJerkRmsP50Mps3" to round2(latJerkP50)),
            corneringCap,
        )

        val consistency = consistency(input.corners) { capFor(it, leanBased = true) }

        val partsWithCaps = listOf(brakingTrait to brakingCap, accelTrait to accelCap, corneringTrait to corneringCap)
            .filter { it.first.score != null && it.first.basisCount > 0 }
        val parts = partsWithCaps.map { it.first }
        val basis = parts.sumOf { it.basisCount }
        val overall = if (parts.isEmpty()) null else parts.sumOf { it.score!!.toDouble() * it.basisCount } / basis
        val overallCap = partsWithCaps.minOfOrNull { it.second } ?: Confidence.HIGH
        val overallTrait = Trait.of(overall, input.braking.size + input.acceleration.size + usable.size, emptyMap(), overallCap)
        return StyleTraits(brakingTrait, accelTrait, corneringTrait, consistency, overallTrait)
    }

    private fun consistency(corners: List<CornerStat>, capFor: (List<Confidence>) -> Confidence): Trait {
        val usable = corners.filter { !it.lowSpeed && it.entrySpeedMps.isFinite() && it.apexLeanAbsRad.isFinite() }
        val speedCvs = ArrayList<Double>()
        val leanCvs = ArrayList<Double>()
        val weights = ArrayList<Double>()
        val caps = ArrayList<Confidence>()
        var basis = 0
        var largestClass = 0
        for (cls in usable.map { it.cornerClass }.distinct().sortedBy { it.first.ordinal * 10 + it.second }) {
            val members = usable.filter { it.cornerClass == cls }
            if (members.size < 3) continue
            val cvSpeed = Stats.cv(members.map { it.entrySpeedMps })
            val cvLean = Stats.cv(members.map { it.apexLeanAbsRad })
            if (!cvSpeed.isFinite() || !cvLean.isFinite()) continue
            speedCvs.add(cvSpeed)
            leanCvs.add(cvLean)
            weights.add(members.size.toDouble())
            members.forEach { caps.add(it.cap) }
            // A CV from n corners has n − 1 degrees of freedom (audit M8).
            basis += members.size - 1
            largestClass = maxOf(largestClass, members.size)
        }
        if (speedCvs.isEmpty()) return Trait.of(null, 0, emptyMap())
        val speedCv = Stats.weightedMedian(speedCvs, weights)
        val leanCv = Stats.weightedMedian(leanCvs, weights)
        return Trait.of(
            Scoring.consistencyScore(speedCv, leanCv), basis,
            mapOf("entrySpeedCvP50" to round3(speedCv), "apexLeanCvP50" to round3(leanCv)),
            // CVs of 3–7 corners scatter widely: HIGH needs at least one class of 8 or more (audit M8).
            if (largestClass >= 8) capFor(caps) else capFor(caps).cap(Confidence.MEDIUM),
        )
    }

    /** Share of a trait's events that must reach a confidence level for the trait to keep it. */
    const val TRUSTED_SHARE = 0.75

    /** The highest cap that at least [TRUSTED_SHARE] of the events reach (HIGH when there are none). */
    fun eventCap(caps: List<Confidence>): Confidence {
        if (caps.isEmpty()) return Confidence.HIGH
        val sorted = caps.sorted()
        return sorted[((1 - TRUSTED_SHARE) * sorted.size).toInt()]
    }

    /**
     * Placement cap: a bag swings like a pendulum, so its kinematic lean is wrong by 7–14° (README §5) — lean-based
     * traits are LOW; longitudinal ones at most MEDIUM. A placement never recognised is at most MEDIUM.
     */
    private fun placementCap(placement: Placement?, leanBased: Boolean): Confidence = when (placement) {
        Placement.BAG -> if (leanBased) Confidence.LOW else Confidence.MEDIUM
        Placement.UNKNOWN -> Confidence.MEDIUM
        else -> Confidence.HIGH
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
