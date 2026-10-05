package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.Stats
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Fatigue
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
 *  - Significance: one-sided Mann–Whitney U on the stratum-normalised scores (last < first).
 *    medium when p < 0.05 and ≥ 8 events per third; high when p < 0.01 and ≥ 20.
 *  - δ_consistency compares the entry-speed CV within corner classes (a rising CV is a decline).
 *  - detected when either delta ≤ −10 % with confidence ≥ medium.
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
        val p = Stats.mannWhitneyLessP(firstNorm, lastNorm)
        val nMin = min(firstNorm.size, lastNorm.size)
        val confidence = when {
            p < 0.01 && nMin >= 20 -> Confidence.HIGH
            p < 0.05 && nMin >= 8 -> Confidence.MEDIUM
            else -> Confidence.LOW
        }
        val consistencyDelta = consistencyDelta(corners, third)
        val declined = smoothDelta <= -0.10 || (consistencyDelta != null && consistencyDelta <= -0.10)
        val detected = declined && confidence >= Confidence.MEDIUM
        val onset = if (detected) cusumOnset(obs, strataMedians, firstNorm) else null
        return Fatigue(
            evaluated = true,
            detected = detected,
            confidence = confidence,
            onsetOffsetS = onset,
            smoothnessDeltaPct = round1(smoothDelta * 100),
            consistencyDeltaPct = consistencyDelta?.let { round1(it * 100) },
        )
    }

    private fun consistencyDelta(corners: List<CornerStat>, third: Double): Double? {
        val usable = corners.filter { !it.lowSpeed && it.entrySpeedMps.isFinite() }
        var weighted = 0.0
        var weightSum = 0.0
        for (cls in usable.map { it.cornerClass }.distinct()) {
            val f = usable.filter { it.cornerClass == cls && it.movingOffsetS < third }.map { it.entrySpeedMps }
            val l = usable.filter { it.cornerClass == cls && it.movingOffsetS >= 2 * third }.map { it.entrySpeedMps }
            if (f.size < 3 || l.size < 3) continue
            val cvF = Stats.cv(f)
            val cvL = Stats.cv(l)
            if (!cvF.isFinite() || !cvL.isFinite() || cvF <= 1e-6) continue
            val w = min(f.size, l.size).toDouble()
            weighted += w * -(cvL - cvF) / cvF
            weightSum += w
        }
        return if (weightSum > 0) weighted / weightSum else null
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
}
