package app.ridebuddy.core.analysis

import app.ridebuddy.core.CORE_VERSION
import app.ridebuddy.core.model.BrakingTiming
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Fatigue
import app.ridebuddy.core.model.Insight
import app.ridebuddy.core.model.InsightKey
import app.ridebuddy.core.model.LeanUsage
import app.ridebuddy.core.model.Progress
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.model.StyleBasis
import app.ridebuddy.core.model.StyleScope
import app.ridebuddy.core.model.StyleTraits
import app.ridebuddy.core.model.Trait
import app.ridebuddy.core.model.TraitKey

/**
 * Rolling style profiles from the rider's own history (CONTRACTS §5.3, `StyleAggregator`): ROLLING_30D and
 * ALL_TIME. Trait scores are basis-weighted means of the per-ride scores (a ride with 40 corners counts more than
 * one with 3); confidence follows the summed basis. ROLLING profiles carry `progress`: the trait deltas against the
 * previous 30-day window. Everything is the rider vs their own past — there is no cross-rider comparison here.
 */
object StyleAggregator {
    data class RideEntry(val endedAtUtcMs: Long, val profile: RidingStyleProfile)

    private const val DAY_MS = 86_400_000L

    fun rolling30d(history: List<RideEntry>, nowUtcMs: Long, computedAt: String): RidingStyleProfile? {
        val current = history.filter { it.endedAtUtcMs in (nowUtcMs - 30 * DAY_MS)..nowUtcMs }
        val previous = history.filter { it.endedAtUtcMs in (nowUtcMs - 60 * DAY_MS) until (nowUtcMs - 30 * DAY_MS) }
        return aggregate(current.map { it.profile }, StyleScope.ROLLING_30D, computedAt, previous.map { it.profile })
    }

    fun allTime(history: List<RideEntry>, nowUtcMs: Long, computedAt: String): RidingStyleProfile? {
        val upTo = history.filter { it.endedAtUtcMs <= nowUtcMs }
        val previous = upTo.filter { it.endedAtUtcMs < nowUtcMs - 30 * DAY_MS }
        return aggregate(upTo.map { it.profile }, StyleScope.ALL_TIME, computedAt, previous.map { it.profile })
    }

    fun aggregate(
        rides: List<RidingStyleProfile>,
        scope: StyleScope,
        computedAt: String,
        previousWindow: List<RidingStyleProfile> = emptyList(),
    ): RidingStyleProfile? {
        val perRide = rides.filter { it.scope == StyleScope.RIDE }
        if (perRide.isEmpty()) return null
        val traits = combineTraits(perRide)
        val basis = StyleBasis(
            rideCount = perRide.size,
            movingTimeS = perRide.sumOf { it.basis.movingTimeS },
            distanceM = perRide.sumOf { it.basis.distanceM },
            cornerCount = perRide.sumOf { it.basis.cornerCount },
            brakingEventCount = perRide.sumOf { it.basis.brakingEventCount },
            accelEventCount = perRide.sumOf { it.basis.accelEventCount },
        )
        val progress = previousWindow.filter { it.scope == StyleScope.RIDE }.takeIf { it.isNotEmpty() }?.let { prev ->
            val before = combineTraits(prev).byKey()
            val deltas = LinkedHashMap<TraitKey, Double>()
            for ((k, t) in traits.byKey()) {
                val a = t.score
                val b = before[k]?.score
                if (a != null && b != null) deltas[k] = (a - b).toDouble()
            }
            Progress(prev.size, deltas)
        }
        val fatigueRides = perRide.filter { it.fatigue.evaluated }
        val fatigue = Fatigue(
            evaluated = fatigueRides.isNotEmpty(),
            detected = fatigueRides.count { it.fatigue.detected } * 2 > fatigueRides.size && fatigueRides.size >= 2,
            confidence = if (fatigueRides.size >= 3) Confidence.MEDIUM else if (fatigueRides.isNotEmpty()) Confidence.LOW else null,
            onsetOffsetS = null,
            smoothnessDeltaPct = fatigueRides.mapNotNull { it.fatigue.smoothnessDeltaPct }.takeIf { it.isNotEmpty() }?.average(),
            consistencyDeltaPct = fatigueRides.mapNotNull { it.fatigue.consistencyDeltaPct }.takeIf { it.isNotEmpty() }?.average(),
        )
        val insights = ArrayList<Insight>()
        progress?.traitDeltas?.let { d ->
            val improved = d.filter { it.value >= 5 }
            val declined = d.filter { it.value <= -5 }
            if (improved.isNotEmpty()) insights.add(Insight(InsightKey.IMPROVED_VS_BASELINE, improved.mapKeys { it.key.name }, Confidence.MEDIUM))
            if (declined.isNotEmpty()) insights.add(Insight(InsightKey.DECLINED_VS_BASELINE, declined.mapKeys { it.key.name }, Confidence.MEDIUM))
        }
        if (traits.byKey().values.all { it.confidence == null || it.confidence == Confidence.LOW }) {
            insights.add(0, Insight(InsightKey.EARLY_ESTIMATE, emptyMap(), Confidence.LOW))
        }
        return RidingStyleProfile(
            scope = scope,
            rideId = null,
            computedAt = computedAt,
            coreVersion = CORE_VERSION,
            basis = basis,
            traits = traits,
            brakingTiming = combineTiming(perRide),
            leanUsage = combineLean(perRide),
            fatigue = fatigue,
            vsBaseline = null,
            progress = progress,
            insights = insights,
        )
    }

    private fun combineTraits(rides: List<RidingStyleProfile>): StyleTraits {
        fun combine(select: (StyleTraits) -> Trait): Trait {
            val items = rides.map { select(it.traits) }.filter { it.score != null && it.basisCount > 0 }
            val basis = items.sumOf { it.basisCount }
            if (basis == 0) return Trait.of(null, rides.sumOf { select(it.traits).basisCount }, emptyMap())
            val score = items.sumOf { it.score!!.toDouble() * it.basisCount } / basis
            return Trait.of(score, basis, emptyMap())
        }
        return StyleTraits(
            combine { it.brakingSmoothness }, combine { it.accelerationSmoothness }, combine { it.corneringSmoothness },
            combine { it.cornerConsistency }, combine { it.overallSmoothness },
        )
    }

    private fun combineTiming(rides: List<RidingStyleProfile>): BrakingTiming {
        val w = rides.map { it.basis.cornerCount.toDouble() }
        val total = w.sum()
        if (total <= 0) return BrakingTiming(0.0, 0.0, 0.0, 0.0)
        fun avg(f: (BrakingTiming) -> Double) = rides.indices.sumOf { f(rides[it].brakingTiming) * w[it] } / total
        return BrakingTiming(avg { it.noBrakingShare }, avg { it.beforeTurnInShare }, avg { it.trailBrakingShare }, avg { it.midCornerShare })
    }

    private fun combineLean(rides: List<RidingStyleProfile>): LeanUsage {
        val weights = rides.map { it.basis.movingTimeS }
        fun wavg(f: (LeanUsage) -> Double?): Double? {
            var s = 0.0
            var ws = 0.0
            rides.forEachIndexed { i, r -> f(r.leanUsage)?.let { s += it * weights[i]; ws += weights[i] } }
            return if (ws > 0) s / ws else null
        }
        val maxLeft = rides.mapNotNull { it.leanUsage.maxLeftRad }.maxOrNull()
        val maxRight = rides.mapNotNull { it.leanUsage.maxRightRad }.maxOrNull()
        val balance = if (maxLeft != null && maxRight != null && maxOf(maxLeft, maxRight) > 0) {
            (maxRight - maxLeft) / maxOf(maxLeft, maxRight)
        } else {
            null
        }
        return LeanUsage(wavg { it.p50Rad }, wavg { it.p95Rad }, maxLeft, maxRight, balance)
    }
}
