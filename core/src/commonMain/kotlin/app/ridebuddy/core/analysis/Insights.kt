package app.ridebuddy.core.analysis

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Insight
import app.ridebuddy.core.model.InsightKey
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.model.TraitBand
import app.ridebuddy.core.model.TraitKey
import kotlin.math.round

/**
 * Turns a style profile into insights from the closed [InsightKey] set (CONTRACTS §5.3). Rules:
 *  - insights are about the rider's own riding and own history only — never a comparison with others;
 *  - no insight carries or mentions a speed value, and none praises going faster or leaning further;
 *  - an insight needs its underlying trait at ≥ medium confidence (EARLY_ESTIMATE covers the rest).
 */
object InsightGenerator {
    /**
     * [cornerInsightsAllowed]: braking-timing insights rest on corner detection, which a bag's swinging corrupts.
     * [leanBalanceAllowed]: lean-balance insights need both lean maxima at ≥ medium confidence (audit H6).
     */
    fun forRide(p: RidingStyleProfile, hardBrakingCount: Int, cornerInsightsAllowed: Boolean = true, leanBalanceAllowed: Boolean = true): List<Insight> {
        val out = ArrayList<Insight>()
        val t = p.traits
        val lowBasis = t.byKey().values.all { it.confidence == null || it.confidence == Confidence.LOW }
        if (lowBasis) out.add(Insight(InsightKey.EARLY_ESTIMATE, emptyMap(), Confidence.LOW))

        fun ok(c: Confidence?) = c != null && c >= Confidence.MEDIUM
        t.brakingSmoothness.let {
            if (ok(it.confidence) && it.band == TraitBand.EXCELLENT) out.add(Insight(InsightKey.SMOOTH_BRAKING, emptyMap(), it.confidence!!))
            if (ok(it.confidence) && it.band == TraitBand.DEVELOPING) out.add(Insight(InsightKey.ABRUPT_BRAKING_ONSET, emptyMap(), it.confidence!!))
        }
        t.accelerationSmoothness.let {
            if (ok(it.confidence) && it.band == TraitBand.EXCELLENT) out.add(Insight(InsightKey.SMOOTH_ACCELERATION, emptyMap(), it.confidence!!))
            if (ok(it.confidence) && it.band == TraitBand.DEVELOPING) out.add(Insight(InsightKey.ABRUPT_THROTTLE, emptyMap(), it.confidence!!))
        }
        t.corneringSmoothness.let {
            if (ok(it.confidence) && it.band == TraitBand.EXCELLENT) out.add(Insight(InsightKey.SMOOTH_CORNERING, emptyMap(), it.confidence!!))
        }
        t.cornerConsistency.let {
            if (ok(it.confidence) && it.band == TraitBand.EXCELLENT) out.add(Insight(InsightKey.CONSISTENT_CORNERS, emptyMap(), it.confidence!!))
            if (ok(it.confidence) && it.band == TraitBand.DEVELOPING) out.add(Insight(InsightKey.VARIABLE_CORNERS, emptyMap(), it.confidence!!))
        }
        val cornerCount = p.basis.cornerCount
        if (cornerCount >= 8 && cornerInsightsAllowed) {
            val c = if (cornerCount >= 20) Confidence.HIGH else Confidence.MEDIUM
            val bt = p.brakingTiming
            val braked = bt.beforeTurnInShare + bt.trailBrakingShare + bt.midCornerShare
            if (braked > 0 && bt.beforeTurnInShare / braked >= 0.5) {
                out.add(Insight(InsightKey.BRAKING_DONE_BEFORE_TURN_IN, mapOf("share" to round2(bt.beforeTurnInShare / braked)), c))
            }
            if (bt.trailBrakingShare >= 0.15) out.add(Insight(InsightKey.TRAIL_BRAKING_USED, mapOf("share" to bt.trailBrakingShare), c))
            if (bt.midCornerShare >= 0.2) out.add(Insight(InsightKey.MID_CORNER_BRAKING_FREQUENT, mapOf("share" to bt.midCornerShare), c))
            val balance = p.leanUsage.leftRightBalance
            if (leanBalanceAllowed && balance != null && balance >= 0.25) out.add(Insight(InsightKey.LEAN_BALANCE_LEFT_LESS, mapOf("balance" to balance), c))
            if (leanBalanceAllowed && balance != null && balance <= -0.25) out.add(Insight(InsightKey.LEAN_BALANCE_RIGHT_LESS, mapOf("balance" to balance), c))
        }
        val f = p.fatigue
        if (f.evaluated && f.detected && f.confidence != null) {
            out.add(Insight(InsightKey.FATIGUE_LATE_RIDE, f.onsetOffsetS?.let { mapOf("onsetOffsetS" to round(it)) } ?: emptyMap(), f.confidence))
        } else if (f.evaluated && !f.detected && ok(f.confidence)) {
            out.add(Insight(InsightKey.STEADY_THROUGHOUT, emptyMap(), f.confidence!!))
        }
        p.vsBaseline?.let { vs ->
            val traits = p.traits.byKey()
            val improved = vs.traitDeltas.filter { (k, d) -> d >= 5 && ok(traits[k]?.confidence) }
            val declined = vs.traitDeltas.filter { (k, d) -> d <= -5 && ok(traits[k]?.confidence) }
            if (improved.isNotEmpty()) out.add(Insight(InsightKey.IMPROVED_VS_BASELINE, traitParams(improved), Confidence.MEDIUM))
            if (declined.isNotEmpty()) out.add(Insight(InsightKey.DECLINED_VS_BASELINE, traitParams(declined), Confidence.MEDIUM))
        }
        if (hardBrakingCount > 0) {
            out.add(Insight(InsightKey.HARD_BRAKING_MOMENTS, mapOf("count" to hardBrakingCount.toDouble()), Confidence.MEDIUM))
        }
        return out
    }

    private fun traitParams(m: Map<TraitKey, Double>) = m.entries.associate { it.key.name to it.value }

    private fun round2(x: Double) = round(x * 100) / 100
}

/**
 * Default English text for insights (the app localises from the key; this is the reference wording). The tone is
 * personal and supportive: it describes the rider's own riding, never ranks, and never refers to speed.
 */
object InsightText {
    fun english(i: Insight): String = when (i.key) {
        InsightKey.EARLY_ESTIMATE -> "Early estimate: a few more rides will make your style profile more reliable."
        InsightKey.SMOOTH_BRAKING -> "Your braking was smooth: you squeezed the brakes on and eased them off progressively."
        InsightKey.ABRUPT_BRAKING_ONSET -> "Your braking often started abruptly. Try a progressive squeeze for a calmer, more stable stop."
        InsightKey.SMOOTH_ACCELERATION -> "Your throttle was smooth and progressive when pulling away."
        InsightKey.ABRUPT_THROTTLE -> "Throttle openings were often sudden. Rolling it on more gradually keeps the bike settled."
        InsightKey.SMOOTH_CORNERING -> "Your cornering was smooth: steady lean and gentle changes of direction."
        InsightKey.CONSISTENT_CORNERS -> "You rode similar corners in a very consistent way."
        InsightKey.VARIABLE_CORNERS -> "Similar corners were ridden quite differently. A consistent entry makes corners more predictable."
        InsightKey.BRAKING_DONE_BEFORE_TURN_IN -> "Most of your corner braking was finished before turning in."
        InsightKey.TRAIL_BRAKING_USED -> "You often carried light braking into the turn-in."
        InsightKey.MID_CORNER_BRAKING_FREQUENT -> "You braked in the middle of several corners. Setting up earlier keeps the bike more stable."
        InsightKey.LEAN_BALANCE_LEFT_LESS -> "You leaned less in left-hand corners than in right-hand ones."
        InsightKey.LEAN_BALANCE_RIGHT_LESS -> "You leaned less in right-hand corners than in left-hand ones."
        InsightKey.FATIGUE_LATE_RIDE -> "Your smoothness dropped late in the ride. Consider a break on long rides."
        InsightKey.STEADY_THROUGHOUT -> "Your riding stayed steady from start to finish."
        InsightKey.IMPROVED_VS_BASELINE -> "Smoother than your recent rides in: ${i.params.keys.joinToString { traitName(it) }}."
        InsightKey.DECLINED_VS_BASELINE -> "Less smooth than your recent rides in: ${i.params.keys.joinToString { traitName(it) }}."
        InsightKey.HARD_BRAKING_MOMENTS -> "There ${if (i.params["count"] == 1.0) "was 1 hard braking moment" else "were ${i.params["count"]?.toInt()} hard braking moments"}. Leaving more space ahead reduces the need for them."
    }

    private fun traitName(key: String) = when (key) {
        "brakingSmoothness" -> "braking"
        "accelerationSmoothness" -> "acceleration"
        "corneringSmoothness" -> "cornering"
        "cornerConsistency" -> "corner consistency"
        "overallSmoothness" -> "overall smoothness"
        else -> key
    }
}
