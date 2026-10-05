package app.ridebuddy.core.sim

import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin

/**
 * A crash: the rider (and the phone with them) leaves the bike. Lowside: sliding immediately, impact after 0.3 s.
 * Highside: 0.4 s of free fall, then impact. Collision: frontal impact and a stop within 0.4 s. In all cases the
 * phone tumbles (4–8 rad/s, decaying over ~1.5 s), the speed decays with μg (μ 0.6–0.8) and the phone ends at rest.
 */
class CrashState private constructor(
    val type: SimEventType,
    val startS: Double,
    private val v0: Double,
    private var q: Quaternion,
    private val tumble: Vec3,
    private val impactAt: Double,
    private val impactDir: Vec3,
    private val impactMag: Double,
    private val mu: Double,
) {
    fun inFreeFall(t: Double) = type == SimEventType.CRASH_HIGHSIDE && t < startS + 0.4

    fun decel(t: Double): Double = when {
        type == SimEventType.CRASH_COLLISION && t < startS + 0.4 -> v0 / 0.4
        inFreeFall(t) -> 0.0
        else -> mu * G0
    }

    /** Integrate the phone attitude; returns (q_ep, ω in phone frame). */
    fun step(t: Double, dt: Double): Pair<Quaternion, Vec3> {
        val tau = t - startS
        val w = if (tau < 0) Vec3.ZERO else tumble * exp(-tau / 0.6) * if (tau < 2.5) 1.0 else 0.0
        q = (q * Quaternion.exp(w * dt)).normalized()
        return Pair(q, w)
    }

    /** Impact spike in the phone frame (half-sine, 30 ms). */
    fun impact(t: Double): Vec3 {
        val tau = t - impactAt
        return if (tau in 0.0..0.03) impactDir * (impactMag * sin(PI * tau / 0.03)) else Vec3.ZERO
    }

    companion object {
        fun start(type: SimEventType, t: Double, v: Double, attitude: Quaternion, r: DeterministicRandom): CrashState {
            val impactAt = when (type) {
                SimEventType.CRASH_LOWSIDE -> t + 0.3
                SimEventType.CRASH_HIGHSIDE -> t + 0.4
                else -> t
            }
            return CrashState(
                type, t, v, attitude, r.unitVector() * r.uniform(4.0, 8.0), impactAt, r.unitVector(),
                r.uniform(8.0, 20.0) * G0, r.uniform(0.6, 0.8),
            )
        }
    }
}

/**
 * The phone leaves the rider while the bike is parked: dropped (0.35 s free fall, 5–15 g impact, tumble) or thrown
 * on the seat (3–6 g, brief rotation). It rests for [restS] seconds, then the rider picks it up.
 */
class OffBodyState private constructor(
    private val type: SimEventType,
    private val startS: Double,
    private var q: Quaternion,
    private val spin: Vec3,
    private val impactAt: Double,
    private val impactDir: Vec3,
    private val impactMag: Double,
    private val restS: Double,
) {
    private var returned = false

    fun inFreeFall(t: Double) = type == SimEventType.PHONE_DROP && t >= startS && t < startS + 0.35

    fun step(t: Double, dt: Double): Pair<Quaternion, Vec3> {
        val tau = t - startS
        val spinFor = if (type == SimEventType.PHONE_DROP) 0.75 else 0.3
        val w = if (tau in 0.0..spinFor) spin else Vec3.ZERO
        q = (q * Quaternion.exp(w * dt)).normalized()
        return Pair(q, w)
    }

    fun impact(t: Double): Vec3 {
        val tau = t - impactAt
        return if (tau in 0.0..0.025) impactDir * (impactMag * sin(PI * tau / 0.025)) else Vec3.ZERO
    }

    fun readyToReturn(t: Double): Boolean {
        if (!returned && t >= startS + restS) {
            returned = true
            return true
        }
        return false
    }

    fun finished(t: Double) = returned && t > startS + restS

    companion object {
        fun start(type: SimEventType, t: Double, attitude: Quaternion, r: DeterministicRandom, restS: Double): OffBodyState {
            val drop = type == SimEventType.PHONE_DROP
            return OffBodyState(
                type, t, attitude,
                r.unitVector() * if (drop) 6.0 else 3.0,
                if (drop) t + 0.35 else t,
                r.unitVector(),
                if (drop) r.uniform(5.0, 15.0) * G0 else r.uniform(3.0, 6.0) * G0,
                restS,
            )
        }
    }
}

/**
 * The rider moves the phone to a new pocket orientation (and optionally a new placement): the mount rotation is
 * interpolated (slerp) over 1.5 s, so the gyro sees the real rotation.
 */
class PlacementChange(startS: Double, startAttitude: Quaternion, r: DeterministicRandom, val newPlacement: SimPlacement?) {
    private val t0 = startS
    private val duration = 1.5
    private var from: Quaternion? = null
    private val startAtt = startAttitude
    val target: Quaternion = r.rotation()
    private var last: Quaternion? = null

    /** Returns (q_mount now, ω of the mount change in the phone frame) or null when finished. */
    fun step(t: Double, dt: Double, qEbRel: Quaternion): Pair<Quaternion, Vec3>? {
        val f = from ?: (qEbRel.conjugate() * startAtt).normalized().also { from = it }
        val s = ((t - t0) / duration).coerceIn(0.0, 1.0)
        if (s >= 1.0) return null
        val smooth = 0.5 - 0.5 * kotlin.math.cos(PI * s)
        val now = slerp(f, target, smooth)
        val prev = last ?: now
        last = now
        val w = if (dt > 0) (prev.conjugate() * now).log() / dt else Vec3.ZERO
        return Pair(now, w)
    }

    private fun slerp(a: Quaternion, b0: Quaternion, s: Double): Quaternion {
        var b = b0
        var d = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z
        if (d < 0) {
            b = Quaternion(-b.w, -b.x, -b.y, -b.z)
            d = -d
        }
        val rel = (a.conjugate() * b).log()
        return (a * Quaternion.exp(rel * s)).normalized()
    }
}

/** Pending deliveries ordered by arrival time (stable for equal times). */
class DeliveryQueue {
    private val times = ArrayList<Long>()
    private val items = ArrayList<Any>()

    fun add(arrivalNs: Long, item: Any) {
        var i = times.size
        while (i > 0 && times[i - 1] > arrivalNs) i--
        times.add(i, arrivalNs)
        items.add(i, item)
    }

    fun drainUpTo(nowNs: Long, deliver: (Any) -> Unit) {
        var k = 0
        while (k < times.size && times[k] <= nowNs) k++
        if (k == 0) return
        val batch = ArrayList(items.subList(0, k))
        items.subList(0, k).clear()
        times.subList(0, k).clear()
        for (it in batch) deliver(it)
    }
}
