package app.ridebuddy.core.sim

import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.TurnDirection
import kotlin.math.abs
import kotlin.math.sqrt

/** Error statistics of an estimate against ground truth. */
data class ErrorStats(
    val count: Int,
    val bias: Double,
    val rms: Double,
    val maxAbs: Double,
    /** Fraction of samples with |error| ≤ 1·sd and ≤ 2·sd (sd calibration, research §12.2). */
    val within1Sd: Double,
    val within2Sd: Double,
    /**
     * Fraction of samples labelled HIGH whose |error| exceeds twice the HIGH sd threshold of the metric (with an
     * honest sd at the threshold, ≈ 5 % would). [highShare] is the fraction of samples labelled HIGH.
     */
    val highViolations: Double,
    val highShare: Double,
    val medianSd: Double,
    /** Fraction of samples with |error| above [tailThreshold] (set by the caller of [of]; NaN when not requested). */
    val tailShare: Double = Double.NaN,
) {
    override fun toString(): String =
        "n=$count bias=${f(bias)} rms=${f(rms)} max=${f(maxAbs)} in1sd=${f(within1Sd)} in2sd=${f(within2Sd)} high=${f(highShare)} highViol=${f(highViolations)} medSd=${f(medianSd)}"

    private fun f(x: Double) = ((x * 10000).toLong() / 10000.0).toString()

    companion object {
        fun of(errors: List<Double>, sds: List<Double>, high: List<Boolean>, highThreshold: Double, tailThreshold: Double = Double.NaN): ErrorStats {
            if (errors.isEmpty()) return ErrorStats(0, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN, Double.NaN)
            val n = errors.size
            var in1 = 0
            var in2 = 0
            var hi = 0
            var hiViol = 0
            for (i in errors.indices) {
                val e = abs(errors[i])
                val s = sds[i]
                if (s.isFinite() && e <= s) in1++
                if (s.isFinite() && e <= 2 * s) in2++
                if (high[i]) {
                    hi++
                    if (e > 2 * highThreshold) hiViol++
                }
            }
            return ErrorStats(
                n, errors.average(), sqrt(errors.sumOf { it * it } / n), errors.maxOf { abs(it) },
                in1.toDouble() / n, in2.toDouble() / n, if (hi == 0) 0.0 else hiViol.toDouble() / hi, hi.toDouble() / n,
                sds.filter { it.isFinite() }.sorted().let { if (it.isEmpty()) Double.NaN else it[it.size / 2] },
                if (tailThreshold.isNaN()) Double.NaN else errors.count { abs(it) > tailThreshold }.toDouble() / n,
            )
        }
    }
}

/** A detected corner matched to a truth corner. */
data class CornerMatch(val truth: TruthCorner, val detected: Corner) {
    val entryErrS get() = detected.entry.offsetS - truth.entryS
    val apexErrS get() = detected.apex.offsetS - truth.apexS
    val exitErrS get() = detected.exit.offsetS - truth.exitS

    /** Detected apex lies on the constant-radius section (± [slackS]), where every point has the minimum radius. */
    fun apexOnArc(slackS: Double = 0.5) = detected.apex.offsetS in (truth.holdStartS - slackS)..(truth.holdEndS + slackS)

    /** Braking pattern matches the program (S-bend second halves have no defined expectation). */
    val patternOk get() = truth.expectedPattern == null || truth.expectedPattern == detected.braking.pattern
}

/** Per-corner value errors collected by [SimEval.cornerValues] (lean in rad, speed in m/s, radius relative). */
class CornerValueErrors {
    val apexLean = ArrayList<Double>()
    val apexLeanSd = ArrayList<Double>()
    val maxLean = ArrayList<Double>()
    val maxLeanSd = ArrayList<Double>()
    val apexSpeed = ArrayList<Double>()
    val radiusRel = ArrayList<Double>()
    val radiusWithin2Sd = ArrayList<Boolean>()

    fun addAll(o: CornerValueErrors) {
        apexLean.addAll(o.apexLean); apexLeanSd.addAll(o.apexLeanSd); maxLean.addAll(o.maxLean)
        maxLeanSd.addAll(o.maxLeanSd); apexSpeed.addAll(o.apexSpeed); radiusRel.addAll(o.radiusRel)
        radiusWithin2Sd.addAll(o.radiusWithin2Sd)
    }

    /** Share of errors beyond twice their stated sd. */
    fun outside2Sd(errors: List<Double>, sds: List<Double>): Double =
        errors.indices.count { abs(errors[it]) > 2 * sds[it] }.toDouble() / errors.size
}

data class CornerEval(val matches: List<CornerMatch>, val missed: List<TruthCorner>, val extra: List<Corner>)

/**
 * Compares a simulated run with its ground truth. Offline values come from the post-ride analysis series; live
 * values from the polled [app.ridebuddy.core.model.LiveMetrics].
 */
class SimEval(private val run: SimRun) {
    private val truth = run.truth
    private val series = run.processor.analysisSeries ?: error("finish() not called")

    /** Truth lean the estimate is meant to measure: chassis roll for ATTITUDE, effective lean otherwise. */
    private fun truthLean(i: Int, method: LeanMethod) =
        if (method == LeanMethod.ATTITUDE) truth.leanChassis[i] else truth.leanEff[i]

    /** True where the truth is a steady corner: |φ| ≥ [minLean] and the lean changes by < 0.6° over ±0.5 s. */
    private fun steady(ts: Double, minLean: Double): Boolean {
        val i = truth.indexAt(ts)
        if (abs(truth.leanEff[i]) < minLean || truth.speed[i] < 6.0) return false
        val a = truth.at(truth.leanEff, ts - 0.5)
        val b = truth.at(truth.leanEff, ts + 0.5)
        return abs(a - truth.leanEff[i]) < 0.01 && abs(b - truth.leanEff[i]) < 0.01
    }

    /** Offline lean error in steady corners. */
    fun steadyLeanOffline(minLean: Double = 0.15, fromS: Double = 0.0): ErrorStats {
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (k in series.tNs.indices) {
            val ts = truth.sAt(series.tNs[k])
            if (ts < fromS || !steady(ts, minLean) || series.lean[k].isNaN()) continue
            e.add(series.lean[k] - truthLean(truth.indexAt(ts), series.leanMethod))
            sd.add(series.leanSd[k])
            hi.add(series.leanConfidence[k] == Confidence.HIGH)
        }
        return ErrorStats.of(e, sd, hi, LEAN_HIGH)
    }

    /**
     * Offline lean error over every moving tick at ≥ 6 m/s (after [fromS]): straights, roll-in and roll-out included,
     * not only the steady parts of corners.
     */
    fun movingLeanOffline(fromS: Double = 0.0): ErrorStats {
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (k in series.tNs.indices) {
            val ts = truth.sAt(series.tNs[k])
            if (ts < fromS || ts > truth.tS.last() || series.lean[k].isNaN() || !series.moving[k]) continue
            val i = truth.indexAt(ts)
            if (truth.speed[i] < 6.0) continue
            e.add(series.lean[k] - truthLean(i, series.leanMethod))
            sd.add(series.leanSd[k])
            hi.add(series.leanConfidence[k] == Confidence.HIGH)
        }
        return ErrorStats.of(e, sd, hi, LEAN_HIGH)
    }

    /**
     * Per-corner errors of the reported corner values against the truth (matched corners only). Lean errors are signed
     * so that positive means "more lean than the truth" on either side.
     */
    fun cornerValues(): CornerValueErrors {
        val out = CornerValueErrors()
        for (m in corners().matches) {
            val c = m.detected
            val side = if (c.direction == TurnDirection.RIGHT) 1.0 else -1.0
            val i0 = truth.indexAt(m.truth.entryS)
            val i1 = truth.indexAt(m.truth.exitS)
            c.apex.leanRad.value?.let {
                out.apexLean.add(side * (it - truthLean(truth.indexAt(c.apex.offsetS), series.leanMethod)))
                out.apexLeanSd.add(c.apex.leanRad.sd ?: 0.0)
            }
            c.maxLeanRad.value?.let {
                out.maxLean.add(it - (i0..i1).maxOf { k -> side * truthLean(k, series.leanMethod) })
                out.maxLeanSd.add(c.maxLeanRad.sd ?: 0.0)
            }
            c.apex.speedMps.value?.let { out.apexSpeed.add(it - truth.at(truth.speed, c.apex.offsetS)) }
            c.apex.radiusM.value?.let {
                out.radiusRel.add((it - m.truth.radiusM) / m.truth.radiusM)
                out.radiusWithin2Sd.add(abs(it - m.truth.radiusM) <= 2 * (c.apex.radiusM.sd ?: 0.0))
            }
        }
        return out
    }

    /** Live lean error in steady corners (only samples after [fromS] seconds). */
    fun steadyLeanLive(minLean: Double = 0.15, fromS: Double = 0.0): ErrorStats {
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (lm in run.live) {
            val ts = truth.sAt(lm.tNs)
            val v = lm.leanRad.value ?: continue
            if (ts < fromS || !steady(ts, minLean)) continue
            e.add(v - truthLean(truth.indexAt(ts), lm.leanMethod))
            sd.add(lm.leanRad.sd ?: Double.NaN)
            hi.add(lm.leanRad.confidence == Confidence.HIGH)
        }
        return ErrorStats.of(e, sd, hi, LEAN_HIGH)
    }

    /** Offline speed error over the whole ride (after [fromS]). */
    fun speedOffline(fromS: Double = 0.0, movingOnly: Boolean = false): ErrorStats {
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (k in series.tNs.indices) {
            val ts = truth.sAt(series.tNs[k])
            if (ts < fromS || ts > truth.tS.last() || series.speed[k].isNaN()) continue
            if (movingOnly && !series.moving[k]) continue
            e.add(series.speed[k] - truth.at(truth.speed, ts))
            sd.add(series.speedSd[k])
            hi.add(series.speedConfidence[k] == Confidence.HIGH)
        }
        return ErrorStats.of(e, sd, hi, SPEED_HIGH)
    }

    fun speedLive(fromS: Double = 0.0): ErrorStats {
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (lm in run.live) {
            val ts = truth.sAt(lm.tNs)
            val v = lm.speedMps.value ?: continue
            if (ts < fromS || ts > truth.tS.last()) continue
            e.add(v - truth.at(truth.speed, ts))
            sd.add(lm.speedMps.sd ?: Double.NaN)
            hi.add(lm.speedMps.confidence == Confidence.HIGH)
        }
        return ErrorStats.of(e, sd, hi, SPEED_HIGH)
    }

    /** Offline longitudinal acceleration error while moving. */
    fun longAccelOffline(fromS: Double = 0.0): ErrorStats {
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (k in series.tNs.indices) {
            val ts = truth.sAt(series.tNs[k])
            if (ts < fromS || ts > truth.tS.last() || series.longAccel[k].isNaN() || !series.moving[k]) continue
            e.add(series.longAccel[k] - truth.at(truth.longAccel, ts))
            sd.add(series.longAccelSd[k])
            hi.add(false)
        }
        return ErrorStats.of(e, sd, hi, 0.3)
    }

    /** Attitude-filter tilt error (rad): angle between the estimated and the true down vector in the phone frame. */
    fun tiltError(fromS: Double = 0.0, tailThresholdRad: Double = 6.0 * kotlin.math.PI / 180): ErrorStats {
        val trace = run.processor.pipelineForTest.trace
        val e = ArrayList<Double>(); val sd = ArrayList<Double>(); val hi = ArrayList<Boolean>()
        for (k in 0 until trace.size) {
            val ts = truth.sAt(trace.tNs[k])
            if (ts < fromS || ts > truth.tS.last() || trace.downX[k].isNaN() || trace.tiltSd[k].isNaN()) continue
            val d = app.ridebuddy.core.math.Vec3(trace.downX[k], trace.downY[k], trace.downZ[k])
            e.add(kotlin.math.acos((d dot truth.downPhone[truth.indexAt(ts)]).coerceIn(-1.0, 1.0)))
            sd.add(trace.tiltSd[k])
            hi.add(false)
        }
        return ErrorStats.of(e, sd, hi, 0.0, tailThresholdRad)
    }

    fun distanceRelError(): Double {
        val d = run.result.summary.distanceM.value ?: return Double.NaN
        return (d - truth.totalDistance) / truth.totalDistance
    }

    /** Matches detected corners to truth corners: same direction and overlapping [entry − 1 s, exit + 1 s]. */
    fun corners(): CornerEval {
        val detected = run.result.corners.toMutableList()
        val matches = ArrayList<CornerMatch>()
        val missed = ArrayList<TruthCorner>()
        for (tc in truth.route.corners) {
            val dir = if (tc.sign > 0) TurnDirection.RIGHT else TurnDirection.LEFT
            val best = detected.filter {
                it.direction == dir && it.entry.offsetS <= tc.exitS + 1.0 && it.exit.offsetS >= tc.entryS - 1.0
            }.minByOrNull { abs(it.apex.offsetS - tc.apexS) }
            if (best == null) missed.add(tc) else {
                matches.add(CornerMatch(tc, best))
                detected.remove(best)
            }
        }
        return CornerEval(matches, missed, detected)
    }

    companion object {
        const val LEAN_HIGH = 0.035
        const val SPEED_HIGH = 0.3
        fun deg(rad: Double) = rad * 180 / kotlin.math.PI
        fun rms(x: List<Double>) = if (x.isEmpty()) Double.NaN else sqrt(x.sumOf { it * it } / x.size)
        fun maxAbs(x: List<Double>) = x.maxOfOrNull { abs(it) } ?: Double.NaN
    }
}
