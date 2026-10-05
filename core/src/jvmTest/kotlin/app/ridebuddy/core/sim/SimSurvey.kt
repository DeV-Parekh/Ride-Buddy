package app.ridebuddy.core.sim

import kotlin.test.Test

/**
 * Accuracy survey across scenarios, placements and seeds (a development tool, not an assertion suite).
 * Run with: RB_SURVEY=turn,twisty RB_SEEDS=5 ./gradlew jvmTest --tests '*SimSurvey*' -i
 */
class SimSurvey {
    @Test
    fun survey() {
        val which = System.getenv("RB_SURVEY") ?: return
        val seeds = (System.getenv("RB_SEEDS") ?: "3").toInt()
        val placements = (System.getenv("RB_PLACEMENTS") ?: "MOUNTED,THIGH,JACKET,BAG").split(",").map { SimPlacement.valueOf(it) }
        for (scenario in which.split(",")) for (p in placements) for (seed in 1..seeds.toLong()) {
            val route = when (scenario) {
                "turn" -> Scenarios.steadyTurn(15.0, 40.0, 60.0)
                "turnLeft" -> Scenarios.steadyTurn(12.0, 30.0, 40.0, right = false)
                else -> Scenarios.twisty(seed, 30)
            }
            val t0 = System.nanoTime()
            val run = SimHarness.run(route, SimOptions(placement = p), seed, livePollHz = 10.0)
            val ms = (System.nanoTime() - t0) / 1_000_000
            val ev = SimEval(run)
            val s = run.result.summary
            if (System.getenv("RB_BRIEF") != null) {
                val c = ev.corners()
                println("== $scenario $p seed=$seed ${s.placement.dominant} lean=${ev.steadyLeanOffline(fromS = 60.0)}")
                println("   speedOff=${ev.speedOffline()}")
                println("   speedLive=${ev.speedLive()}")
                println("   dist=${ev.distanceRelError()} corners ${c.matches.size}/${c.missed.size}/${c.extra.size} apexOnArc=${c.matches.count { it.apexOnArc() }} pat=${c.matches.count { it.patternOk }} bad=${c.matches.filter { !it.patternOk }.map { "${it.truth.expectedPattern}->${it.detected.braking.pattern}" }} entryRms=${SimEval.rms(c.matches.map { it.entryErrS })} exitRms=${SimEval.rms(c.matches.map { it.exitErrS })}")
                continue
            }
            println("== $scenario $p seed=$seed (${ms} ms, ride ${route.durationS.toInt()} s) placement=${s.placement} lean=${s.lean.method} notes=${s.dataQuality.notes}")
            val cd = run.processor.pipelineForTest.changeDetector
            println("  placementChanges rotation=${cd.rotationChanges} orientation=${cd.orientationChanges}")
            println("  leanOff  ${ev.steadyLeanOffline(fromS = 60.0)}")
            println("  leanLive ${ev.steadyLeanLive(fromS = 60.0)}")
            println("  speedOff ${ev.speedOffline()}")
            println("  speedLiv ${ev.speedLive()}")
            println("  longAcc  ${ev.longAccelOffline()}")
            println("  tilt     ${ev.tiltError(fromS = 20.0)}")
            println("  dist rel err ${ev.distanceRelError()}  lag est=${run.result.extras.gnssSpeedLagS} true=${run.truth.params.gnssLagS}")
            val c = ev.corners()
            val pat = c.matches.count { it.patternOk }
            println(
                "  corners matched=${c.matches.size} missed=${c.missed.size} extra=${c.extra.size} " +
                    "entryRms=${SimEval.rms(c.matches.map { it.entryErrS })} apexRms=${SimEval.rms(c.matches.map { it.apexErrS })} " +
                    "exitRms=${SimEval.rms(c.matches.map { it.exitErrS })} apexOnArc=${c.matches.count { it.apexOnArc() }} patternOk=$pat/${c.matches.size} " +
                    "bad=${c.matches.filter { !it.patternOk }.map { "${it.truth.expectedPattern}->${it.detected.braking.pattern}" }}",
            )
            if (System.getenv("RB_LEANERR") != null) {
                val tr = run.truth
                for (lm in run.live) {
                    val ts = tr.sAt(lm.tNs)
                    val l = lm.leanRad.value ?: continue
                    if (ts > tr.tS.last()) continue
                    val i = tr.indexAt(ts)
                    if (kotlin.math.abs(l - tr.leanEff[i]) > 0.25 && ts > 60) println("    LEANERR t=%.2f live=%.3f truth=%.3f v=%.1f yaw=%s yawT=%.3f conf=%s".format(ts, l, tr.leanEff[i], tr.speed[i], lm.yawRateRadps, tr.yawRate[i], lm.leanRad.confidence))
                }
            }
            if (System.getenv("RB_SPEEDERR") != null) {
                val tr = run.truth
                for (lm in run.live) {
                    val ts = tr.sAt(lm.tNs)
                    val v = lm.speedMps.value ?: continue
                    if (ts > tr.tS.last()) continue
                    val i = tr.indexAt(ts)
                    val e = v - tr.speed[i]
                    if (kotlin.math.abs(e) > 0.3 && lm.speedMps.confidence == app.ridebuddy.core.model.Confidence.HIGH) println("    SPEEDERR t=%.2f live=%.2f truth=%.2f a=%.2f sd=%s %s".format(ts, v, tr.speed[i], tr.longAccel[i], lm.speedMps.sd, lm.speedMps.confidence))
                }
            }
            if (System.getenv("RB_CORNERS") != null) {
                for (m in c.matches) println("    ${m.truth.expectedPattern} -> ${m.detected.braking.pattern} entry=${"%.2f".format(m.entryErrS)} apex=${"%.2f".format(m.apexErrS)} exit=${"%.2f".format(m.exitErrS)} R=${m.truth.radiusM}/${m.detected.apex.radiusM.value}")
                for (m in c.missed) println("    MISSED $m")
                for (m in c.extra) println("    EXTRA ${m.entry.offsetS}..${m.exit.offsetS} ${m.direction} ${m.headingChangeRad}")
            }
        }
    }
}
