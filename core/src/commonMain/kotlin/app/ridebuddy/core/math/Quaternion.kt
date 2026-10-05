package app.ridebuddy.core.math

import kotlin.math.acos
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Unit quaternion, Hamilton convention (w + xi + yj + zk). A quaternion `q_ab` rotates vectors from
 * frame `b` into frame `a`: `v_a = q_ab.rotate(v_b)`. Composition: `q_ac = q_ab * q_bc`.
 */
data class Quaternion(val w: Double, val x: Double, val y: Double, val z: Double) {
    operator fun times(o: Quaternion) = Quaternion(
        w * o.w - x * o.x - y * o.y - z * o.z,
        w * o.x + x * o.w + y * o.z - z * o.y,
        w * o.y - x * o.z + y * o.w + z * o.x,
        w * o.z + x * o.y - y * o.x + z * o.w,
    )

    fun conjugate() = Quaternion(w, -x, -y, -z)

    fun normalized(): Quaternion {
        val n = sqrt(w * w + x * x + y * y + z * z)
        val s = if (w < 0) -1.0 / n else 1.0 / n // keep w >= 0 for a unique representation
        return Quaternion(w * s, x * s, y * s, z * s)
    }

    /** Rotate [v] by this quaternion: q v q*. */
    fun rotate(v: Vec3): Vec3 {
        // Efficient form: v' = v + 2w(u×v) + 2u×(u×v), u = (x, y, z).
        val u = Vec3(x, y, z)
        val t = (u cross v) * 2.0
        return v + t * w + (u cross t)
    }

    /** Rotate [v] by the inverse of this quaternion. */
    fun inverseRotate(v: Vec3): Vec3 = conjugate().rotate(v)

    fun toMatrix(): Mat3 {
        val xx = x * x; val yy = y * y; val zz = z * z
        val xy = x * y; val xz = x * z; val yz = y * z
        val wx = w * x; val wy = w * y; val wz = w * z
        return Mat3(
            1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
            2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
            2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
        )
    }

    /** Rotation angle in [0, π]. */
    fun angle(): Double = 2.0 * acos(kotlin.math.abs(w).coerceAtMost(1.0))

    /** Log map: rotation vector (axis × angle). */
    fun log(): Vec3 {
        val q = if (w < 0) Quaternion(-w, -x, -y, -z) else this
        val vn = sqrt(q.x * q.x + q.y * q.y + q.z * q.z)
        if (vn < 1e-12) return Vec3(2 * q.x, 2 * q.y, 2 * q.z)
        val angle = 2.0 * atan2(vn, q.w)
        val s = angle / vn
        return Vec3(q.x * s, q.y * s, q.z * s)
    }

    companion object {
        val IDENTITY = Quaternion(1.0, 0.0, 0.0, 0.0)

        /** Exp map of a rotation vector θ (rad): rotation by |θ| about θ/|θ|. */
        fun exp(theta: Vec3): Quaternion {
            val angle = theta.norm()
            if (angle < 1e-9) {
                // Second-order series keeps the result unit length to ~1e-18.
                return Quaternion(1.0 - angle * angle / 8.0, theta.x / 2, theta.y / 2, theta.z / 2).normalized()
            }
            val half = angle / 2
            val s = sin(half) / angle
            return Quaternion(cos(half), theta.x * s, theta.y * s, theta.z * s)
        }

        fun fromAxisAngle(axis: Vec3, angle: Double): Quaternion = exp(axis.normalized() * angle)

        /** Shortest rotation that maps unit vector [from] onto unit vector [to]. */
        fun fromTwoVectors(from: Vec3, to: Vec3): Quaternion {
            val a = from.normalized()
            val b = to.normalized()
            val d = a dot b
            if (d < -1.0 + 1e-12) {
                return fromAxisAngle(Vec3.anyPerpendicular(a), kotlin.math.PI)
            }
            val c = a cross b
            return Quaternion(1.0 + d, c.x, c.y, c.z).normalized()
        }

        /** Rotation from yaw ψ, pitch θ, roll φ (aerospace Z-Y-X order): q = Rz(ψ)·Ry(θ)·Rx(φ). */
        fun fromEuler(yaw: Double, pitch: Double, roll: Double): Quaternion =
            fromAxisAngle(Vec3.Z, yaw) * fromAxisAngle(Vec3.Y, pitch) * fromAxisAngle(Vec3.X, roll)
    }
}
