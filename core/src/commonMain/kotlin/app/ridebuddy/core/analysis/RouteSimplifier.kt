package app.ridebuddy.core.analysis

import app.ridebuddy.core.math.LocalTangentPlane
import kotlin.math.sqrt

/**
 * Douglas–Peucker polyline simplification (Douglas & Peucker 1973) on a local tangent plane, iterative (no
 * recursion depth issues on long rides). CONTRACTS §5.1: 5 m tolerance, at most 2000 points; the tolerance grows
 * by 1.5× until the point budget is met.
 */
object RouteSimplifier {
    fun simplify(points: List<Pair<Double, Double>>, toleranceM: Double = 5.0, maxPoints: Int = 2000): List<Pair<Double, Double>> {
        if (points.size <= 2) return points
        val plane = LocalTangentPlane(points[0].first, points[0].second)
        val xy = points.map { plane.toNe(it.first, it.second) }
        var tol = toleranceM
        while (true) {
            val keep = douglasPeucker(xy, tol)
            val result = points.filterIndexed { i, _ -> keep[i] }
            if (result.size <= maxPoints) return result
            tol *= 1.5
        }
    }

    private fun douglasPeucker(p: List<Pair<Double, Double>>, tol: Double): BooleanArray {
        val keep = BooleanArray(p.size)
        keep[0] = true
        keep[p.size - 1] = true
        val stack = ArrayDeque<Pair<Int, Int>>()
        stack.addLast(Pair(0, p.size - 1))
        while (stack.isNotEmpty()) {
            val (a, b) = stack.removeLast()
            if (b <= a + 1) continue
            var maxD = -1.0
            var idx = -1
            for (i in a + 1 until b) {
                val d = segmentDistance(p[i], p[a], p[b])
                if (d > maxD) {
                    maxD = d
                    idx = i
                }
            }
            if (maxD > tol) {
                keep[idx] = true
                stack.addLast(Pair(a, idx))
                stack.addLast(Pair(idx, b))
            }
        }
        return keep
    }

    private fun segmentDistance(q: Pair<Double, Double>, a: Pair<Double, Double>, b: Pair<Double, Double>): Double {
        val dx = b.first - a.first
        val dy = b.second - a.second
        val len2 = dx * dx + dy * dy
        val t = if (len2 == 0.0) 0.0 else (((q.first - a.first) * dx + (q.second - a.second) * dy) / len2).coerceIn(0.0, 1.0)
        val px = a.first + t * dx - q.first
        val py = a.second + t * dy - q.second
        return sqrt(px * px + py * py)
    }
}
