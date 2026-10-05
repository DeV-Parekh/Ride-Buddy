package app.ridebuddy.core.sim

import app.ridebuddy.core.math.Vec3
import kotlin.test.Test

class TiltTrace {
    @Test
    fun trace() {
        val p = System.getenv("RB_TILT") ?: return
        val seed = (System.getenv("RB_SEED") ?: "1").toLong()
        val run = SimHarness.run(Scenarios.twisty(seed, 30), SimOptions(placement = SimPlacement.valueOf(p)), seed)
        val tr = run.truth
        val t = run.processor.pipelineForTest.trace
        var k = 0
        val win = (System.getenv("RB_WIN") ?: "100").toInt()
        while (k < t.size) {
            var tilt = 0.0; var aErr = 0.0; var n = 0; var na = 0; var lat = 0.0
            for (i in k until minOf(t.size, k + win)) {
                val ts = tr.sAt(t.tNs[i]); if (ts > tr.tS.last() || t.downX[i].isNaN()) continue
                val j = tr.indexAt(ts)
                val d = Vec3(t.downX[i], t.downY[i], t.downZ[i])
                tilt += Math.toDegrees(Math.acos((d dot tr.downPhone[j]).coerceIn(-1.0, 1.0))); n++
                lat += Math.abs(tr.latAccel[j])
                if (!t.aImu[i].isNaN()) { aErr += t.aImu[i] - tr.longAccel[j]; na++ }
            }
            if (n > 0) println("W t=%.0f tiltErrDeg=%.2f aImuErr=%s meanLat=%.2f".format(tr.sAt(t.tNs[k]), tilt / n, if (na > 0) "%.3f".format(aErr / na) else "-", lat / n))
            k += win
        }
    }
}
