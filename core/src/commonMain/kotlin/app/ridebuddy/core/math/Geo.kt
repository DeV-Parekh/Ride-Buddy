package app.ridebuddy.core.math

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToLong
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * WGS84 ellipsoid helpers. Step distances use the local radii of curvature (CONTRACTS §1.4):
 * M = a(1−e²)/(1−e²sin²φ)^{3/2} (meridian), N = a/√(1−e²sin²φ) (prime vertical).
 * For steps below ~1 km the relative error is of order (L/R)² < 1e-6, so Vincenty is unnecessary.
 */
object Wgs84 {
    const val A = 6378137.0
    const val F = 1.0 / 298.257223563
    val E2 = F * (2 - F)

    fun meridianRadius(latRad: Double): Double {
        val s = sin(latRad)
        val w = 1 - E2 * s * s
        return A * (1 - E2) / (w * sqrt(w))
    }

    fun primeVerticalRadius(latRad: Double): Double {
        val s = sin(latRad)
        return A / sqrt(1 - E2 * s * s)
    }

    /** North/East offset (m) of point 2 relative to point 1, evaluated at the mid-latitude. */
    fun stepNe(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Pair<Double, Double> {
        val midLat = ((lat1 + lat2) / 2).degToRad()
        var dLon = lon2 - lon1
        if (dLon > 180) dLon -= 360
        if (dLon < -180) dLon += 360
        val dn = meridianRadius(midLat) * (lat2 - lat1).degToRad()
        val de = primeVerticalRadius(midLat) * cos(midLat) * dLon.degToRad()
        return Pair(dn, de)
    }

    fun stepDistance(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val (dn, de) = stepNe(lat1, lon1, lat2, lon2)
        return sqrt(dn * dn + de * de)
    }

    /** Inverse of [stepNe] for small offsets: the lat/lon reached by moving (dn, de) metres. */
    fun offset(lat: Double, lon: Double, dnM: Double, deM: Double): Pair<Double, Double> {
        val latRad = lat.degToRad()
        val dLat = dnM / meridianRadius(latRad)
        val midLat = latRad + dLat / 2
        val dLon = deM / (primeVerticalRadius(midLat) * cos(midLat))
        return Pair(lat + dLat.radToDeg(), lon + dLon.radToDeg())
    }
}

/** A local tangent plane (north/east metres) anchored at a fixed origin, for geometry on short spans. */
class LocalTangentPlane(val originLat: Double, val originLon: Double) {
    private val m = Wgs84.meridianRadius(originLat.degToRad())
    private val nCos = Wgs84.primeVerticalRadius(originLat.degToRad()) * cos(originLat.degToRad())

    fun toNe(lat: Double, lon: Double): Pair<Double, Double> {
        var dLon = lon - originLon
        if (dLon > 180) dLon -= 360
        if (dLon < -180) dLon += 360
        return Pair(m * (lat - originLat).degToRad(), nCos * dLon.degToRad())
    }
}

/** Google encoded polyline (precision 5), https://developers.google.com/maps/documentation/utilities/polylinealgorithm */
object PolylineEncoder {
    fun encode(points: List<Pair<Double, Double>>, precision: Int = 5): String {
        val factor = pow10(precision)
        val sb = StringBuilder()
        var prevLat = 0L
        var prevLon = 0L
        for ((lat, lon) in points) {
            val qLat = (lat * factor).roundHalfAwayFromZero()
            val qLon = (lon * factor).roundHalfAwayFromZero()
            encodeValue(qLat - prevLat, sb)
            encodeValue(qLon - prevLon, sb)
            prevLat = qLat
            prevLon = qLon
        }
        return sb.toString()
    }

    fun decode(encoded: String, precision: Int = 5): List<Pair<Double, Double>> {
        val factor = pow10(precision)
        val out = ArrayList<Pair<Double, Double>>()
        var index = 0
        var lat = 0L
        var lon = 0L
        while (index < encoded.length) {
            val (dLat, i1) = decodeValue(encoded, index)
            val (dLon, i2) = decodeValue(encoded, i1)
            index = i2
            lat += dLat
            lon += dLon
            out.add(Pair(lat / factor, lon / factor))
        }
        return out
    }

    private fun encodeValue(v: Long, sb: StringBuilder) {
        var s = v shl 1
        if (v < 0) s = s.inv()
        while (s >= 0x20) {
            sb.append(((0x20L or (s and 0x1f)) + 63).toInt().toChar())
            s = s shr 5
        }
        sb.append((s + 63).toInt().toChar())
    }

    private fun decodeValue(s: String, start: Int): Pair<Long, Int> {
        var result = 0L
        var shift = 0
        var i = start
        while (true) {
            val b = s[i++].code - 63
            result = result or ((b and 0x1f).toLong() shl shift)
            shift += 5
            if (b < 0x20) break
        }
        val v = if (result and 1L != 0L) (result shr 1).inv() else result shr 1
        return Pair(v, i)
    }

    private fun pow10(p: Int): Double {
        var f = 1.0
        repeat(p) { f *= 10.0 }
        return f
    }

    private fun Double.roundHalfAwayFromZero(): Long = if (this >= 0) (this + 0.5).toLong() else -((-this + 0.5).toLong())
}

/** Bearing (rad, clockwise from north, [0, 2π)) of a north/east displacement. */
fun bearingOf(dn: Double, de: Double): Double = wrapTwoPi(kotlin.math.atan2(de, dn))

internal fun Double.roundTo(decimals: Int): Double {
    var f = 1.0
    repeat(decimals) { f *= 10.0 }
    return (this * f).roundToLong() / f
}

internal fun approxEqual(a: Double, b: Double, tol: Double) = abs(a - b) <= tol

internal val DEG = PI / 180.0
