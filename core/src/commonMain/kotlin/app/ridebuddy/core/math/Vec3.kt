package app.ridebuddy.core.math

import kotlin.math.abs
import kotlin.math.sqrt

/** Immutable 3-vector. Frame and unit are given by the variable that holds it. */
data class Vec3(val x: Double, val y: Double, val z: Double) {
    operator fun plus(o: Vec3) = Vec3(x + o.x, y + o.y, z + o.z)
    operator fun minus(o: Vec3) = Vec3(x - o.x, y - o.y, z - o.z)
    operator fun times(s: Double) = Vec3(x * s, y * s, z * s)
    operator fun div(s: Double) = Vec3(x / s, y / s, z / s)
    operator fun unaryMinus() = Vec3(-x, -y, -z)
    operator fun get(i: Int): Double = when (i) {
        0 -> x
        1 -> y
        2 -> z
        else -> throw IndexOutOfBoundsException("Vec3 index $i")
    }

    infix fun dot(o: Vec3) = x * o.x + y * o.y + z * o.z
    infix fun cross(o: Vec3) = Vec3(y * o.z - z * o.y, z * o.x - x * o.z, x * o.y - y * o.x)
    fun norm() = sqrt(x * x + y * y + z * z)
    fun normSq() = x * x + y * y + z * z

    fun normalized(): Vec3 {
        val n = norm()
        require(n > 0.0) { "cannot normalise a zero vector" }
        return this / n
    }

    /** Component of this vector perpendicular to the unit vector [u]. */
    fun rejectFrom(u: Vec3): Vec3 = this - u * (this dot u)

    fun isFinite() = x.isFinite() && y.isFinite() && z.isFinite()
    fun maxAbs() = maxOf(abs(x), abs(y), abs(z))

    companion object {
        val ZERO = Vec3(0.0, 0.0, 0.0)
        val X = Vec3(1.0, 0.0, 0.0)
        val Y = Vec3(0.0, 1.0, 0.0)
        val Z = Vec3(0.0, 0.0, 1.0)

        /** Any unit vector perpendicular to the unit vector [u]. */
        fun anyPerpendicular(u: Vec3): Vec3 {
            val helper = if (abs(u.x) < 0.9) X else Y
            return (helper cross u).normalized()
        }
    }
}

operator fun Double.times(v: Vec3) = v * this
