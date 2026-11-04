package app.ridebuddy.core.sim

import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import kotlin.math.PI
import kotlin.math.sin

/**
 * Motion of the phone relative to the bike for a body placement (research note §11): a rotation q_rel(t)
 * (rider frame → bike frame) and a small translation r_rel(t) (bike frame, m). Thigh: roll/pitch sway ±2–4° at
 * 0.6–1.8 Hz, tiny yaw. Jacket: torso pitch, hang-off/counter-lean, head checks (±30° yaw in 0.6 s). Bag: pendulum
 * swing ±8–15°. Mounted: only the handlebar steering rotation (supplied by the caller).
 */
class RiderMotion(
    private val placement: SimPlacement,
    r: DeterministicRandom,
    private val enabled: Boolean,
    headChecks: Boolean,
    extraHeadChecks: List<Double>,
    /** MOUNTED: chassis/handlebar micro-rotation seen by a rigid mount (suspension pitch, steering corrections), rad/s RMS per axis. */
    mountMicroRotationRms: Double = 0.0,
    /** THIGH: scale of the sway amplitudes (field test 1's thigh swayed less than the default model). */
    thighSwayScale: Double = 1.0,
) {
    private class Osc(val amp: Double, val freq: Double, val phase: Double) {
        fun at(t: Double) = amp * sin(2 * PI * freq * t + phase)
        fun rate(t: Double) = amp * 2 * PI * freq * kotlin.math.cos(2 * PI * freq * t + phase)
        fun accel(t: Double) = -amp * (2 * PI * freq) * (2 * PI * freq) * sin(2 * PI * freq * t + phase)
    }

    private val deg = PI / 180
    private val roll: List<Osc>
    private val pitch: List<Osc>
    private val yaw: List<Osc>
    private val trans: List<List<Osc>> // per axis
    val leanCoupling: Double // rider roll relative to chassis: φ_rider = (1 + c)·φ_chassis
    val headCheckTimes: List<Double>
    private val headCheckAmp = 30 * deg
    private val headCheckDur = 0.6

    init {
        fun osc(ampLo: Double, ampHi: Double, fLo: Double, fHi: Double) =
            Osc(r.uniform(ampLo, ampHi), r.uniform(fLo, fHi), r.uniform(0.0, 2 * PI))
        when (placement) {
            SimPlacement.MOUNTED -> {
                if (mountMicroRotationRms > 0) {
                    // Rate RMS per axis = amp·2πf/√2 → amp = rms·√2/(2πf), at 1.5–3 Hz.
                    fun micro(): Osc {
                        val f = r.uniform(1.5, 3.0)
                        return Osc(mountMicroRotationRms * kotlin.math.sqrt(2.0) / (2 * PI * f), f, r.uniform(0.0, 2 * PI))
                    }
                    roll = listOf(micro()); pitch = listOf(micro())
                } else {
                    roll = emptyList(); pitch = emptyList()
                }
                yaw = emptyList()
                leanCoupling = 0.0
            }
            SimPlacement.THIGH -> {
                roll = listOf(osc(1.5 * deg * thighSwayScale, 3.0 * deg * thighSwayScale, 0.6, 1.8))
                pitch = listOf(osc(1.5 * deg * thighSwayScale, 3.0 * deg * thighSwayScale, 0.6, 1.8))
                yaw = listOf(osc(0.1 * deg, 0.3 * deg, 0.6, 1.8))
                leanCoupling = 0.0
            }
            SimPlacement.JACKET -> {
                roll = listOf(osc(1.0 * deg, 2.0 * deg, 0.3, 1.0))
                pitch = listOf(osc(2.0 * deg, 5.0 * deg, 0.15, 0.4), osc(0.5 * deg, 1.0 * deg, 1.0, 2.0))
                yaw = listOf(osc(0.2 * deg, 0.5 * deg, 0.3, 1.2))
                leanCoupling = r.uniform(-0.1, 0.2)
            }
            SimPlacement.BAG -> {
                roll = listOf(osc(8 * deg, 15 * deg, 0.6, 1.2))
                pitch = listOf(osc(3 * deg, 6 * deg, 0.6, 1.2))
                yaw = listOf(osc(1 * deg, 2 * deg, 0.3, 0.8))
                leanCoupling = 0.0
            }
        }
        val transAmp = when (placement) {
            SimPlacement.MOUNTED -> 0.15
            SimPlacement.THIGH -> 0.35
            SimPlacement.JACKET -> 0.45
            SimPlacement.BAG -> 0.6
        }
        trans = (0 until 3).map {
            (0 until 2).map { _ ->
                val f = r.uniform(0.7, 2.5)
                val accAmp = transAmp * r.uniform(0.5, 1.0) / 1.4
                Osc(accAmp / ((2 * PI * f) * (2 * PI * f)), f, r.uniform(0.0, 2 * PI))
            }
        }
        val times = ArrayList<Double>()
        if (placement == SimPlacement.JACKET && headChecks && enabled) {
            var t = r.uniform(20.0, 60.0)
            while (t < 1e6) {
                times.add(t)
                t += r.uniform(20.0, 60.0)
            }
        }
        headCheckTimes = (times + extraHeadChecks).sorted()
    }

    private fun sum(list: List<Osc>, t: Double) = if (enabled) list.sumOf { it.at(t) } else 0.0

    /** Extra head-check yaw (rad) at time t: a smooth out-and-back excursion of 0.6 s. */
    fun headCheck(t: Double): Double {
        // Latest head check starting at or before t (binary search).
        var lo = 0
        var hi = headCheckTimes.size - 1
        var idx = -1
        while (lo <= hi) {
            val mid = (lo + hi) / 2
            if (headCheckTimes[mid] <= t) {
                idx = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        if (idx < 0) return 0.0
        val tau = t - headCheckTimes[idx]
        if (tau >= headCheckDur) return 0.0
        val s = sin(PI * tau / headCheckDur)
        return headCheckAmp * s * s
    }

    /** Rider-frame → bike-frame rotation at time t (rider roll coupling uses the chassis lean). */
    fun rotation(t: Double, chassisLean: Double): Quaternion {
        val r = sum(roll, t) + leanCoupling * chassisLean
        val p = sum(pitch, t)
        val y = sum(yaw, t) + if (placement == SimPlacement.JACKET) headCheck(t) else 0.0
        return Quaternion.fromEuler(y, p, r)
    }

    /** Translation of the phone relative to its nominal mount point (bike frame): position, velocity, acceleration. */
    fun translation(t: Double): Triple<Vec3, Vec3, Vec3> {
        if (!enabled) return Triple(Vec3.ZERO, Vec3.ZERO, Vec3.ZERO)
        fun axis(i: Int, f: (Osc) -> Double) = trans[i].sumOf(f)
        return Triple(
            Vec3(axis(0) { it.at(t) }, axis(1) { it.at(t) }, axis(2) { it.at(t) }),
            Vec3(axis(0) { it.rate(t) }, axis(1) { it.rate(t) }, axis(2) { it.rate(t) }),
            Vec3(axis(0) { it.accel(t) }, axis(1) { it.accel(t) }, axis(2) { it.accel(t) }),
        )
    }

    companion object {
        /** Nominal phone position relative to the contact line (bike frame: x fwd, y right, z down), m. */
        fun leverArm(p: SimPlacement): Vec3 = when (p) {
            SimPlacement.MOUNTED -> Vec3(0.6, 0.0, -1.0)
            SimPlacement.THIGH -> Vec3(0.0, 0.2, -0.75)
            SimPlacement.JACKET -> Vec3(-0.1, 0.15, -1.15)
            SimPlacement.BAG -> Vec3(-0.3, 0.0, -1.25)
        }
    }
}
