package app.ridebuddy.core.scratch

import app.ridebuddy.core.analysis.SameRoad
import app.ridebuddy.core.sim.*
import kotlin.test.Test

class NoMatchProbe {
    @Test
    fun probe() {
        if (System.getenv("RB_SCRATCH") == null) return
        val o = SimOptions(placement = SimPlacement.THIGH, initialHeadingRad = 0.9)
        val a = SimHarness.run(Scenarios.twisty(61, 8), o, 101L).result
        val b = SimHarness.run(Scenarios.twisty(61, 8), o, 102L).result
        println("IDS ${a.summary.rideId} ${b.summary.rideId} startedAt ${a.summary.startedAt} pts ${a.extras.route.size} ${b.extras.route.size}")
        val len = a.extras.route.zipWithNext { p, q -> app.ridebuddy.core.math.Wgs84.stepDistance(p.lat, p.lon, q.lat, q.lon) }.sum()
        println("LEN $len first ${a.extras.route.first()} ${b.extras.route.first()}")
        SameRoad.debug = { println("U $it") }
        val r = SameRoad.compare(SameRoad.rideOf(b.summary, b.corners), listOf(SameRoad.rideOf(a.summary, a.corners)))
        fun xy(l: app.ridebuddy.core.model.LatLon) = app.ridebuddy.core.math.Wgs84.stepNe(13.0827, 80.2707, l.lat, l.lon)
        val pa = a.extras.route.map(::xy); val pb = b.extras.route.map(::xy)
        for ((i, q) in pb.withIndex()) {
            var best = 1e9
            for (j in 0 until pa.size - 1) {
                val (ax, ay) = pa[j]; val (bx, by) = pa[j + 1]
                val dx = bx - ax; val dy = by - ay; val l2 = dx * dx + dy * dy
                val f = if (l2 > 0) (((q.first - ax) * dx + (q.second - ay) * dy) / l2).coerceIn(0.0, 1.0) else 0.0
                best = minOf(best, kotlin.math.hypot(q.first - ax - dx * f, q.second - ay - dy * f))
            }
            println("PT $i ${q} d=$best")
        }
        println("RES ${r.runs} compared=${r.comparedRideCount}")
    }
}
