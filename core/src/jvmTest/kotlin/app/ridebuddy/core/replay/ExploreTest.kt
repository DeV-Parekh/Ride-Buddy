package app.ridebuddy.core.replay

import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlin.math.abs
import kotlin.test.Test

class ExploreTest {
    @Test
    fun explore() {
        if (System.getenv("RB_EXPLORE") == null) return
        val placement = SimPlacement.valueOf(System.getenv("RB_PLACEMENT") ?: "THIGH")
        val seed = (System.getenv("RB_SEED") ?: "1").toLong()
        val scenario = System.getenv("RB_SCENARIO") ?: "turn"
        val route = when (scenario) {
            "turn" -> Scenarios.steadyTurn(15.0, 40.0, 60.0)
            else -> Scenarios.twisty(seed, 30)
        }
        app.ridebuddy.core.estimation.RidePipeline.DEBUG = System.getenv("RB_DEBUG") != null
        val t0 = System.nanoTime()
        val run = SimHarness.run(route, SimOptions(placement = placement), seed, livePollHz = 10.0)
        println("runtime ${(System.nanoTime() - t0) / 1e6} ms")
        val s = run.result.summary
        println(RideJson.encodeToString(RideSummary.serializer(), s))
        println("truth distance ${run.truth.totalDistance}")
        // Lean in steady part of the turn vs truth.
        val tr = run.truth
        var n = 0
        var se = 0.0
        val live = run.live
        for (lm in live) {
            val ts = tr.sAt(lm.tNs)
            val i = tr.indexAt(ts)
            val l = lm.leanRad.value ?: continue
            if (abs(tr.leanEff[i]) < 0.3) continue
            val truthLean = if (lm.leanMethod.name == "ATTITUDE") tr.leanChassis[i] else tr.leanEff[i]
            se += (l - truthLean) * (l - truthLean)
            n++
        }
        println("live lean RMS err (deg) over $n samples: ${Math.toDegrees(Math.sqrt(se / maxOf(1, n)))}")
        var sv = 0.0
        var nv = 0
        for (lm in live) {
            val i = tr.indexAt(tr.sAt(lm.tNs))
            val v = lm.speedMps.value ?: continue
            sv += (v - tr.speed[i]) * (v - tr.speed[i]); nv++
        }
        println("live speed RMS err ${Math.sqrt(sv / maxOf(1, nv))} over $nv")
        for ((k, lm) in live.withIndex()) {
            val ts = tr.sAt(lm.tNs)
            val i = tr.indexAt(ts)
            val v = lm.speedMps.value ?: continue
            if (k % 10 == 0 && ts > 40 && ts < 110) println("t=%.2f v=%.2f truth=%.2f sd=%s lean=%s truthEff=%.3f yaw=%s flags".format(ts, v, tr.speed[i], lm.speedMps.sd, lm.leanRad.value, tr.leanEff[i], lm.yawRateRadps))
        }
        println("corners detected ${run.result.corners.size} truth ${tr.route.corners.size}")
        if (System.getenv("RB_CORNERS") != null) {
            val off = { ns: Long -> tr.sAt(ns) }
            val start = run.result.summary.startedAt
            for (c in tr.route.corners) println("TRUTH entry=%.2f apex=%.2f exit=%.2f sign=%d R=%.0f pat=%s".format(c.entryS, c.apexS, c.exitS, c.sign, c.radiusM, c.expectedPattern))
            val firstTickS = tr.sAt(run.processor.config.let { 0L } + tr.t0Ns)
            for (c in run.result.corners) println("DET entry=%.2f apex=%.2f exit=%.2f dir=%s R=%s pat=%s lean=%s".format(c.entry.offsetS, c.apex.offsetS, c.exit.offsetS, c.direction, c.apex.radiusM.value, c.braking.pattern, c.maxLeanRad.value))
        }
        println("placement ${s.placement}")
        println("LAG est=${run.result.extras.gnssSpeedLagS} true=${run.truth.params.gnssLagS} speedSigma=${run.truth.params.gnssSpeedSigma}")
        val dbg = System.getenv("RB_KAPPA")?.toDouble()
        if (dbg != null) {
            val se = run.processor.analysisSeries!!
            for (i in se.tNs.indices) {
                val ts = tr.sAt(se.tNs[i])
                if (ts < dbg - 6 || ts > dbg + 6) continue
                val j = tr.indexAt(ts)
                println("K t=%.2f v=%.2f vt=%.2f yaw=%.4f yawT=%.4f k=%.5f kT=%.5f lean=%.3f leanT=%.3f".format(ts, se.speed[i], tr.speed[j], se.yawRate[i], tr.yawRate[j], Math.abs(se.yawRate[i]) / Math.max(se.speed[i], 1.0), Math.abs(tr.yawRate[j]) / Math.max(tr.speed[j], 1.0), se.lean[i], tr.leanChassis[j]))
            }
        }
    }
}
