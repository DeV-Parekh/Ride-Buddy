package app.ridebuddy.core.sim

import app.ridebuddy.core.RideProcessor
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import kotlin.test.Test

class SpeedTrace {
    @Test
    fun trace() {
        val p = System.getenv("RB_TRACE") ?: return
        val seed = (System.getenv("RB_SEED") ?: "1").toLong()
        val from = (System.getenv("RB_FROM") ?: "320").toDouble()
        val to = (System.getenv("RB_TO") ?: "328").toDouble()
        val o = SimOptions(placement = SimPlacement.valueOf(p))
        val route = Scenarios.twisty(seed, 30)
        val sim = RideSimulator(route, o, seed)
        val proc = RideProcessor(app.ridebuddy.core.RideConfig("r", o.bootToUtcNs))
        var next = o.t0Ns
        app.ridebuddy.core.estimation.RidePipeline.DEBUG = System.getenv("RB_DEBUG") != null
        println("TRUE bias=${sim.params.gyroBias}")
        val truth = sim.run(object : SimSink {
            override fun onAccel(s: AccelSample) = proc.onAccel(s)
            override fun onGyro(s: GyroSample) = proc.onGyro(s)
            override fun onGnss(f: GnssFix) {
                val ts = (f.tNs - o.t0Ns) / 1e9
                if (ts in from..to) println("FIX t=%.2f v=%.3f".format(ts, f.speedMps))
                proc.onGnss(f)
            }
            override fun onClock(nowNs: Long) {
                if (nowNs < next) return
                next += 100_000_000L
                val ts = (nowNs - o.t0Ns) / 1e9
                if (ts < from || ts > to) return
                val pl = proc.pipelineForTest
                val c = pl.signals
                val lm = proc.liveMetrics()
                if (System.getenv("RB_BIAS") != null) { println("B t=%.2f bias=%s tiltSd=%.4f init=%s".format(ts, pl.eskf.bias, pl.eskf.horizontalTiltSd(), pl.eskf.initialised)); return }
                println("T now=%.2f commit=%.2f vC=%.3f live=%.3f mode=%s b=%.3f sdb=%.3f aImu=%.3f long=%.3f".format(ts, (c.tNs - o.t0Ns) / 1e9, c.speedMps, lm.speedMps.value, pl.speed.mode, pl.speed.second, pl.speed.secondSd, pl.trace.aImu[pl.trace.size - 1], c.longAccel))
            }
        })
    }
}
