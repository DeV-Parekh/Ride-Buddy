package app.ridebuddy.core.devprobe

import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRuns
import kotlin.math.abs
import kotlin.math.sqrt
import kotlin.test.Test

class CornerLeanProbe2 {
    @Test
    fun probe() {
        if (System.getenv("RB_DEV") == null) return
        val agg = HashMap<String, ArrayList<Double>>()
        for (pl in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET)) for (seed in listOf(1L, 2L, 3L)) {
            val run = SimRuns.twisty(pl, seed)
            val truth = run.truth
            val s = run.processor.analysisSeries!!
            val att = s.leanMethod == LeanMethod.ATTITUDE
            fun tl(i: Int) = if (att) truth.leanChassis[i] else truth.leanEff[i]
            val startNs = s.tNs[0] - 50_000_000L
            fun idx(off: Double): Int { val t = startNs + (off * 1e9).toLong(); var b = 0; for (k in s.tNs.indices) if (abs(s.tNs[k] - t) < abs(s.tNs[b] - t)) b = k; return b }
            val m = SimEval(run).corners().matches
            val res = HashMap<String, ArrayList<Double>>()
            fun add(k: String, e: Double) { res.getOrPut(k) { ArrayList() }.add(e); agg.getOrPut("$pl/$k") { ArrayList() }.add(e) }
            val ys = app.ridebuddy.core.analysis.SignalPrep.zeroPhaseLowPass(app.ridebuddy.core.analysis.SignalPrep.fillShortGaps(s.yawRate, 60), 0.5, 20.0)
            val lf = app.ridebuddy.core.analysis.SignalPrep.zeroPhaseLowPass(app.ridebuddy.core.analysis.SignalPrep.fillShortGaps(s.lean, 60), 0.5, 20.0)
            val lf7 = app.ridebuddy.core.analysis.SignalPrep.zeroPhaseLowPass(app.ridebuddy.core.analysis.SignalPrep.fillShortGaps(s.lean, 60), 0.8, 20.0)
            for (c in m) {
                val sgn = if (c.detected.direction == TurnDirection.RIGHT) 1.0 else -1.0
                val e0 = idx(c.detected.entry.offsetS); val x0 = idx(c.detected.exit.offsetS); val ap = idx(c.detected.apex.offsetS)
                if (c.detected.apex.leanRad.value == null) continue
                val truthApex = sgn * tl(truth.indexAt(c.detected.apex.offsetS))
                val i0 = truth.indexAt(c.truth.entryS); val i1 = truth.indexAt(c.truth.exitS)
                val truthMax = (i0..i1).maxOf { sgn * tl(it) }
                val L = DoubleArray(x0 - e0 + 1) { sgn * s.lean[e0 + it] }
                fun mean(a: Int, b: Int) = (a..b).filter { !s.lean[it].isNaN() }.map { sgn * s.lean[it] }.average()
                add("apex1", sgn * c.detected.apex.leanRad.value!! - truthApex)
                add("apexA", mean(maxOf(e0, ap - 10), minOf(x0, ap + 10)) - truthApex)
                add("apexA5", mean(maxOf(e0, ap - 5), minOf(x0, ap + 5)) - truthApex)
                run {
                    val kap = DoubleArray(x0 - e0 + 1) { val i = e0 + it; if (ys[i].isNaN() || s.speed[i].isNaN()) 0.0 else abs(ys[i]) / maxOf(s.speed[i], 1.0) }
                    var am = 0; for (k in kap.indices) if (kap[k] > kap[am]) am = k
                    var lo = am; while (lo - 1 >= 0 && kap[lo - 1] >= 0.95 * kap[am]) lo--
                    var hi = am; while (hi + 1 < kap.size && kap[hi + 1] >= 0.95 * kap[am]) hi++
                    val apS = e0 + (lo + hi) / 2
                    val tApexS = (s.tNs[apS] - startNs) / 1e9
                    val tA = sgn * tl(truth.indexAt(tApexS))
                    add("apexS5", mean(maxOf(e0, apS - 5), minOf(x0, apS + 5)) - tA)
                    add("apexS10", mean(maxOf(e0, apS - 10), minOf(x0, apS + 10)) - tA)
                    add("apexSB", mean(e0 + lo, e0 + hi) - tA)
                    add("apexSonArc", if (tApexS in (c.truth.holdStartS - 0.5)..(c.truth.holdEndS + 0.5)) 0.0 else 1.0)
                    val vm = (e0 + lo..e0 + hi).map { s.speed[it] }.average(); val ym = (e0 + lo..e0 + hi).map { abs(s.yawRate[it]) }.average()
                    for (th in listOf(0.8, 0.9)) {
                        var lo2 = am; while (lo2 - 1 >= 0 && kap[lo2 - 1] >= th * kap[am]) lo2--
                        var hi2 = am; while (hi2 + 1 < kap.size && kap[hi2 + 1] >= th * kap[am]) hi2++
                        add("apexSB" + (th * 10).toInt(), mean(e0 + lo2, e0 + hi2) - tA)
                        val med = (e0 + lo2..e0 + hi2).map { sgn * s.lean[it] }.sorted().let { it[it.size / 2] }
                        add("apexSBmed" + (th * 10).toInt(), med - tA)
                        add("maxSB" + (th * 10).toInt(), mean(e0 + lo2, e0 + hi2) - truthMax)
                    }
                    add("maxF", (e0..x0).maxOf { sgn * lf[it] } - truthMax)
                    add("maxF8", (e0..x0).maxOf { sgn * lf7[it] } - truthMax)
                    add("radSB", (vm / ym - c.truth.radiusM) / c.truth.radiusM / 57.2958)
                    val vm5 = (maxOf(e0, apS - 5)..minOf(x0, apS + 5)).map { s.speed[it] }.average(); val ym5 = (maxOf(e0, apS - 5)..minOf(x0, apS + 5)).map { abs(s.yawRate[it]) }.average()
                    add("radS5", (vm5 / ym5 - c.truth.radiusM) / c.truth.radiusM / 57.2958)
                    add("rad1", ((c.detected.apex.radiusM.value ?: 0.0) - c.truth.radiusM) / c.truth.radiusM / 57.2958)
                }
                add("max1", c.detected.maxLeanRad.value!! - truthMax)
                // C: sliding min 0.5 s
                var best = -1e9
                for (k in 0..L.size - 11) { var mn = 1e9; for (j in k until k + 11) mn = minOf(mn, L[j]); best = maxOf(best, mn) }
                add("maxC", best - truthMax)
                for (w in listOf(15, 21, 31)) {
                    var bw = -1e9
                    for (k in 0..L.size - w) { var mn = 1e9; for (j in k until k + w) mn = minOf(mn, L[j]); bw = maxOf(bw, mn) }
                    if (L.size >= w) add("maxC$w", bw - truthMax)
                    // vs truth sustained over same window
                    val TL = (i0..i1).map { sgn * tl(it) }
                    var tw = -1e9
                    for (k in 0..TL.size - w) { var mn = 1e9; for (j in k until k + w) mn = minOf(mn, TL[j]); tw = maxOf(tw, mn) }
                    if (L.size >= w && TL.size >= w) add("maxCs$w", bw - tw)
                }
                // E: max of 1 s moving mean
                var bestE = -1e9
                for (k in 0..L.size - 21) bestE = maxOf(bestE, (k until k + 21).sumOf { L[it] } / 21)
                if (L.size >= 21) add("maxE", bestE - truthMax)
                // D: trimmed plateau mean
                val sorted = L.filter { it.isFinite() }.sorted()
                val p90 = sorted[(0.9 * (sorted.size - 1)).toInt()]
                val plate = sorted.filter { it >= 0.85 * p90 }
                add("maxD", plate.average() - truthMax)
                val plate2 = sorted.filter { it >= 0.9 * p90 }
                add("maxD9", plate2.average() - truthMax)
            }
            fun d(x: Double) = "%.2f".format(x * 57.2958)
            println("DEVPROBE2 $pl/$seed " + res.entries.sortedBy { it.key }.joinToString(" | ") { (k, v) -> "$k b=${d(v.average())} r=${d(sqrt(v.sumOf { it * it } / v.size))}" })
        }
        fun d(x: Double) = "%.2f".format(x * 57.2958)
        agg.entries.sortedBy { it.key }.forEach { (k, v) -> println("DEVPROBE2 AGG $k b=${d(v.average())} r=${d(sqrt(v.sumOf { it * it } / v.size))}") }
    }
}
