package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.Stats
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Fatigue
import kotlin.math.abs
import kotlin.math.ln
import kotlin.math.min

/**
 * Late-ride smoothness/consistency drift ("fatigue", CONTRACTS §5.3; research §6.4).
 *
 * Only evaluated with ≥ 3600 s of moving time. Per-event smoothness scores (corners and braking events) are split
 * into the first and last thirds of moving time and compared **within strata** (corner class × speed band for
 * corners, speed band for braking) so that "the ride ended in city traffic" does not read as fatigue. Speed is only
 * a stratifier, never a score input.
 *
 *  - δ_smooth = Σ_strata w·(median_last − median_first)/median_first, w = min(n_first, n_last).
 *    Its significance: one-sided Mann–Whitney U on the stratum-normalised scores (last < first).
 *  - δ_consistency compares the entry-speed CV within corner classes with ≥ 5 corners in each third (a rising CV is a
 *    decline). Its own significance: a one-sided Mann–Whitney U on the absolute deviations of ln(entry speed) from
 *    each class-third median (a scale test in the spirit of Brown–Forsythe: last-third deviations larger). A CV from
 *    3 corners has a ≈ 50 % relative standard error, so without its own test sampling noise alone could flag fatigue.
 *  - Each delta's confidence: medium when p < 0.05 with ≥ 8 observations per third; high when p < 0.01 with ≥ 20.
 *  - detected when a delta ≤ −10 % is itself significant at ≥ medium; `confidence` is then that delta's confidence.
 *    When nothing is detected, `confidence` says how well "steady" is supported: by the amount of data (≥ 8 events
 *    per third: medium, ≥ 20: high), and low when a smaller decline (< 10 %) is nevertheless significant.
 *  - onset: first lower-CUSUM alarm (k = 0.5σ, h = 4σ) on the standardised per-event series.
 *
 * The UI must word this as "smoothness dropped late in the ride", not as a medical statement.
 */
object FatigueAnalyzer {
    const val MIN_MOVING_S = 3600.0

    private data class Obs(val stratum: String, val movingOffsetS: Double, val offsetS: Double, val score: Double)

    fun analyze(corners: List<CornerStat>, braking: List<EventStat>, movingTimeS: Double): Fatigue {
        if (movingTimeS < MIN_MOVING_S) return notEvaluated()
        val obs = ArrayList<Obs>()
        for (c in corners) {
            if (c.lowSpeed || !c.score.isFinite()) continue
            obs.add(Obs("C${c.direction}${c.radiusBucket}S${speedBand(c.apexSpeedMps)}", c.movingOffsetS, c.offsetS, c.score))
        }
        for (b in braking) {
            if (!b.score.isFinite()) continue
            obs.add(Obs("B${speedBand(b.speedMps)}", b.movingOffsetS, b.offsetS, b.score))
        }
        val third = movingTimeS / 3
        val first = obs.filter { it.movingOffsetS < third }
        val last = obs.filter { it.movingOffsetS >= 2 * third }
        if (first.size < 8 || last.size < 8) return notEvaluated()

        // Stratified relative change of medians.
        var weighted = 0.0
        var weightSum = 0.0
        val firstNorm = ArrayList<Double>()
        val lastNorm = ArrayList<Double>()
        val strataMedians = HashMap<String, Double>()
        for (stratum in obs.map { it.stratum }.distinct().sorted()) {
            val f = first.filter { it.stratum == stratum }.map { it.score }
            val l = last.filter { it.stratum == stratum }.map { it.score }
            if (f.size < 2 || l.size < 2) continue
            val mf = Stats.median(f)
            if (mf <= 0) continue
            strataMedians[stratum] = mf
            val w = min(f.size, l.size).toDouble()
            weighted += w * (Stats.median(l) - mf) / mf
            weightSum += w
            f.forEach { firstNorm.add(it / mf) }
            l.forEach { lastNorm.add(it / mf) }
        }
        if (weightSum <= 0 || firstNorm.size < 8 || lastNorm.size < 8) return notEvaluated()
        val smoothDelta = weighted / weightSum
        val smoothP = Stats.mannWhitneyLessP(firstNorm, lastNorm)
        val smoothConfidence = significance(smoothP, min(firstNorm.size, lastNorm.size))
        val consistency = consistencyChange(corners, third)
        val smoothDeclined = smoothDelta <= -DECLINE && smoothConfidence >= Confidence.MEDIUM
        val consistencyDeclined = consistency != null && consistency.delta <= -DECLINE && consistency.confidence >= Confidence.MEDIUM
        val detected = smoothDeclined || consistencyDeclined
        val confidence = when {
            smoothDeclined && consistencyDeclined -> maxOf(smoothConfidence, consistency!!.confidence)
            smoothDeclined -> smoothConfidence
            consistencyDeclined -> consistency!!.confidence
            // Not detected: how well is "steady" supported? Not at all when some decline is significant (but < 10 %)
            // or large (but not significant).
            smoothConfidence >= Confidence.MEDIUM || (consistency?.confidence ?: Confidence.LOW) >= Confidence.MEDIUM ||
                smoothDelta <= -DECLINE || (consistency?.delta ?: 0.0) <= -DECLINE -> Confidence.LOW
            else -> dataConfidence(min(firstNorm.size, lastNorm.size))
        }
        val onset = if (detected) cusumOnset(obs, strataMedians, firstNorm) else null
        return Fatigue(
            evaluated = true,
            detected = detected,
            confidence = confidence,
            onsetOffsetS = onset,
            smoothnessDeltaPct = round1(smoothDelta * 100),
            consistencyDeltaPct = consistency?.let { round1(it.delta * 100) },
        )
    }

    private fun significance(p: Double, nMin: Int): Confidence = when {
        p < 0.01 && nMin >= 20 -> Confidence.HIGH
        p < 0.05 && nMin >= 8 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    private fun dataConfidence(nMin: Int): Confidence = when {
        nMin >= 20 -> Confidence.HIGH
        nMin >= 8 -> Confidence.MEDIUM
        else -> Confidence.LOW
    }

    private class ConsistencyChange(val delta: Double, val confidence: Confidence)

    private fun consistencyChange(corners: List<CornerStat>, third: Double): ConsistencyChange? {
        val usable = corners.filter { !it.lowSpeed && it.entrySpeedMps.isFinite() && it.entrySpeedMps > 0 }
        var weighted = 0.0
        var weightSum = 0.0
        val firstDev = ArrayList<Double>()
        val lastDev = ArrayList<Double>()
        for (cls in usable.map { it.cornerClass }.distinct().sortedBy { it.first.ordinal * 10 + it.second }) {
            val f = usable.filter { it.cornerClass == cls && it.movingOffsetS < third }.map { it.entrySpeedMps }
            val l = usable.filter { it.cornerClass == cls && it.movingOffsetS >= 2 * third }.map { it.entrySpeedMps }
            if (f.size < MIN_CLASS_PER_THIRD || l.size < MIN_CLASS_PER_THIRD) continue
            val cvF = Stats.cv(f)
            val cvL = Stats.cv(l)
            if (!cvF.isFinite() || !cvL.isFinite() || cvF <= 1e-6) continue
            val w = min(f.size, l.size).toDouble()
            weighted += w * -(cvL - cvF) / cvF
            weightSum += w
            firstDev.addAll(logDeviations(f))
            lastDev.addAll(logDeviations(l))
        }
        if (weightSum <= 0) return null
        // Last-third deviations stochastically larger = first-third deviations smaller.
        val p = Stats.mannWhitneyLessP(lastDev, firstDev)
        return ConsistencyChange(weighted / weightSum, significance(p, min(firstDev.size, lastDev.size)))
    }

    /** |ln x − median ln x|: a scale measure that is relative (CV-like), so classes can be pooled. */
    private fun logDeviations(x: List<Double>): List<Double> {
        val logs = x.map { ln(it) }
        val m = Stats.median(logs)
        return logs.map { abs(it - m) }
    }

    /** Lower CUSUM on standardised normalised scores; returns the offset where the alarming run began. */
    private fun cusumOnset(obs: List<Obs>, medians: Map<String, Double>, firstNorm: List<Double>): Double? {
        val mu = Stats.mean(firstNorm)
        val sd = Stats.std(firstNorm).takeIf { it.isFinite() && it > 1e-9 } ?: return null
        var s = 0.0
        var runStart: Obs? = null
        for (o in obs.sortedBy { it.offsetS }) {
            val m = medians[o.stratum] ?: continue
            val z = (o.score / m - mu) / sd
            val next = minOf(0.0, s + z + K)
            if (s == 0.0 && next < 0.0) runStart = o
            s = next
            if (s < -H) return runStart?.offsetS
        }
        return null
    }

    private fun notEvaluated() = Fatigue(false, false, null, null, null, null)

    private fun round1(x: Double) = kotlin.math.round(x * 10) / 10.0

    private const val K = 0.5
    private const val H = 4.0
    private const val DECLINE = 0.10
    private const val MIN_CLASS_PER_THIRD = 5
}
