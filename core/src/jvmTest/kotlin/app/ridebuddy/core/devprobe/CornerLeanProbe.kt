package app.ridebuddy.core.devprobe

import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.TurnDirection
import app.ridebuddy.core.sim.SimEval
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRuns
import kotlin.math.abs
import kotlin.math.sqrt
import kotlin.test.Test

class CornerLeanProbe {
    @Test
    fun probe() {
        if (System.getenv("RB_DEV") == null) return
        for (pl in listOf(SimPlacement.MOUNTED, SimPlacement.THIGH, SimPlacement.JACKET)) for (seed in listOf(1L, 2L, 3L)) {
            val run = SimRuns.twisty(pl, seed)
            val truth = run.truth
            val series = run.processor.analysisSeries!!
            val att = series.leanMethod == LeanMethod.ATTITUDE
            fun tl(i: Int) = if (att) truth.leanChassis[i] else truth.leanEff[i]
            val m = SimEval(run).corners().matches
            val apexE = ArrayList<Double>(); val maxE = ArrayList<Double>(); val holdE = ArrayList<Double>()
            var apexOut = 0; var maxOut = 0; var radOut = 0; var radHigh = 0
            val spE = ArrayList<Double>(); val radE = ArrayList<Double>()
            for (c in m) {
                val sgn = if (c.detected.direction == TurnDirection.RIGHT) 1.0 else -1.0
                val a = c.detected.apex.leanRad
                if (a.value != null) {
                    val e = sgn * (a.value!! - tl(truth.indexAt(c.detected.apex.offsetS)))
                    apexE.add(e); if (abs(e) > 2 * (a.sd ?: 0.0)) apexOut++
                }
                val ml = c.detected.maxLeanRad
                if (ml.value != null) {
                    val i0 = truth.indexAt(c.truth.entryS); val i1 = truth.indexAt(c.truth.exitS)
                    val tm = (i0..i1).maxOf { sgn * tl(it) }
                    val e = ml.value!! - tm
                    maxE.add(e); if (abs(e) > 2 * (ml.sd ?: 0.0)) maxOut++
                }
                c.detected.apex.speedMps.value?.let { spE.add(it - truth.at(truth.speed, c.detected.apex.offsetS)) }
                c.detected.apex.radiusM.value?.let { radE.add((it - c.truth.radiusM) / c.truth.radiusM); if (abs(it - c.truth.radiusM) > 2 * (c.detected.apex.radiusM.sd ?: 0.0)) radOut++; if (c.detected.apex.radiusM.confidence == app.ridebuddy.core.model.Confidence.HIGH) radHigh++ }
                for (k in series.tNs.indices) {
                    val ts = truth.sAt(series.tNs[k])
                    if (ts < c.truth.holdStartS || ts > c.truth.holdEndS || series.lean[k].isNaN()) continue
                    holdE.add(sgn * (series.lean[k] - tl(truth.indexAt(ts))))
                }
            }
            fun d(x: Double) = "%.2f".format(x * 57.2958)
            fun rms(x: List<Double>) = sqrt(x.sumOf { it * it } / x.size)
            println("DEVPROBE $pl/$seed n=${m.size} apex bias=${d(apexE.average())} rms=${d(rms(apexE))} out2sd=$apexOut | max bias=${d(maxE.average())} rms=${d(rms(maxE))} out2sd=$maxOut | hold bias=${d(holdE.average())} rms=${d(rms(holdE))} | apexSpeed rms=${"%.3f".format(rms(spE))} radius relRms=${"%.3f".format(rms(radE))} relMax=${"%.3f".format(radE.maxOf { abs(it) })} radOut2sd=$radOut radHigh=$radHigh")
        }
    }
}
