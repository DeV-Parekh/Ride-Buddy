package app.ridebuddy.core.sim

import app.ridebuddy.core.model.BrakingPattern
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sign

/**
 * One piece of the ride program. Longitudinal acceleration a(τ) (m/s², along the path) and horizontal path
 * curvature κ(τ) (1/m, + right) are functions of the time τ since the phase start; the road grade changes linearly
 * from [gradeStart] to [gradeEnd] over the phase.
 */
class Phase(
    val durationS: Double,
    val accel: (Double) -> Double,
    val curvature: (Double) -> Double,
    val gradeStart: Double,
    val gradeEnd: Double,
) {
    fun grade(tau: Double) = gradeStart + (gradeEnd - gradeStart) * (tau / durationS).coerceIn(0.0, 1.0)
}

/**
 * Ground-truth corner annotation (times in seconds from the ride program start). On the constant-radius part
 * [holdStartS, holdEndS] the path radius is at its minimum everywhere, so any instant there is a valid apex
 * (CONTRACTS §5.2); [apexS] is its middle.
 */
data class TruthCorner(
    val entryS: Double,
    val apexS: Double,
    val exitS: Double,
    val sign: Int,
    val radiusM: Double,
    val expectedPattern: BrakingPattern?,
    val holdStartS: Double,
    val holdEndS: Double,
)

/** Ground-truth braking/acceleration manoeuvre with its exact jerk (linear ramps: jerk = A / ramp). */
data class TruthLongitudinal(val startS: Double, val endS: Double, val peakMps2: Double, val rampS: Double, val braking: Boolean) {
    val jerk get() = peakMps2 / rampS
}

enum class SimEventType { POTHOLE, SPEED_BREAKER, HEAD_CHECK, CRASH_LOWSIDE, CRASH_HIGHSIDE, CRASH_COLLISION, PHONE_DROP, PHONE_THROWN_ON_SEAT, PLACEMENT_CHANGE, GNSS_SPIKE }

data class SimEvent(val type: SimEventType, val atS: Double, val magnitude: Double = 0.0)

/** Built ride program. */
class Route(
    val phases: List<Phase>,
    val corners: List<TruthCorner>,
    val longitudinal: List<TruthLongitudinal>,
    val events: List<SimEvent>,
    val gnssOutages: List<Pair<Double, Double>>,
) {
    val durationS: Double = phases.sumOf { it.durationS }
    private val starts = DoubleArray(phases.size).also { var acc = 0.0; for (i in phases.indices) { it[i] = acc; acc += phases[i].durationS } }

    /** Index of the phase active at time t and the local time τ. */
    fun locate(t: Double): Pair<Int, Double> {
        if (phases.isEmpty()) return Pair(-1, 0.0)
        var lo = 0
        var hi = phases.size - 1
        while (lo < hi) {
            val mid = (lo + hi + 1) / 2
            if (starts[mid] <= t) lo = mid else hi = mid - 1
        }
        return Pair(lo, t - starts[lo])
    }

    fun accel(t: Double): Double {
        if (t < 0 || t >= durationS) return 0.0
        val (i, tau) = locate(t)
        return phases[i].accel(tau)
    }

    fun curvature(t: Double): Double {
        if (t < 0 || t >= durationS) return 0.0
        val (i, tau) = locate(t)
        return phases[i].curvature(tau)
    }

    fun grade(t: Double): Double {
        if (phases.isEmpty()) return 0.0
        if (t < 0) return phases.first().gradeStart
        if (t >= durationS) return phases.last().gradeEnd
        val (i, tau) = locate(t)
        return phases[i].grade(tau)
    }

    fun inOutage(t: Double) = gnssOutages.any { t >= it.first && t < it.second }
}

/**
 * Fluent builder for ride programs. It tracks the current speed so manoeuvres can be specified by target speeds;
 * every corner and braking/acceleration manoeuvre is annotated with its ground truth.
 */
class RouteBuilder(startSpeed: Double = 0.0) {
    var speed = startSpeed
        private set
    var timeS = 0.0
        private set
    private var grade = 0.0
    private val phases = ArrayList<Phase>()
    private val corners = ArrayList<TruthCorner>()
    private val longitudinal = ArrayList<TruthLongitudinal>()
    private val events = ArrayList<SimEvent>()
    private val outages = ArrayList<Pair<Double, Double>>()

    fun build() = Route(phases.toList(), corners.toList(), longitudinal.toList(), events.toList(), outages.toList())

    private fun add(duration: Double, accel: (Double) -> Double, curvature: (Double) -> Double, gradeEnd: Double = grade): RouteBuilder {
        if (duration <= 0) return this
        phases.add(Phase(duration, accel, curvature, grade, gradeEnd))
        // Integrate the speed change exactly enough (piecewise-linear profiles) for the builder's bookkeeping.
        val steps = max(10, (duration * 200).toInt())
        val h = duration / steps
        var v = speed
        for (k in 0 until steps) v += accel((k + 0.5) * h) * h
        speed = max(0.0, v)
        timeS += duration
        grade = gradeEnd
        return this
    }

    /** Constant speed straight. */
    fun straight(durationS: Double) = add(durationS, { 0.0 }, { 0.0 })

    /** Ramp the road grade linearly over a straight of [durationS]. */
    fun gradeTo(newGrade: Double, durationS: Double) = add(durationS, { 0.0 }, { 0.0 }, newGrade)

    /**
     * Change speed with a jerk-limited trapezoid: ramps of [rampS] up to |a| = [accelMag], hold, ramp down.
     * Registers a truth braking/acceleration manoeuvre when the peak is ≥ 1 m/s².
     */
    fun speedTo(target: Double, accelMag: Double, rampS: Double = 0.5): RouteBuilder {
        val dv = target - speed
        if (abs(dv) < 1e-9) return this
        val (peak, hold) = trapezoidFor(dv, accelMag, rampS)
        val start = timeS
        val duration = 2 * rampS + hold
        add(duration, trapezoid(peak, rampS, hold), { 0.0 })
        if (abs(peak) >= 1.0) longitudinal.add(TruthLongitudinal(start, start + duration, abs(peak), rampS, peak < 0))
        if (target == 0.0) speed = 0.0
        return this
    }

    fun stop(durationS: Double): RouteBuilder {
        require(speed < 0.05) { "stop() requires the bike to be stationary (speed $speed)" }
        speed = 0.0
        return add(durationS, { 0.0 }, { 0.0 })
    }

    /**
     * Constant-speed corner with clothoid transitions of [transitionS] each side. [angleDeg] is the intended heading
     * change; the truth uses the simulated kinematics.
     */
    fun corner(radiusM: Double, angleDeg: Double, right: Boolean, transitionS: Double = 1.0, expected: BrakingPattern? = null): RouteBuilder {
        val v = speed
        require(v > 0.5) { "corner needs speed" }
        val kMax = (if (right) 1.0 else -1.0) / radiusM
        val angle = angleDeg * PI / 180
        var ramp = transitionS
        var hold = angle / (v / radiusM) - ramp
        if (hold < 0) {
            ramp = angle / (v / radiusM)
            hold = 0.0
        }
        val start = timeS
        corners.add(
            TruthCorner(
                start, start + ramp + hold / 2, start + 2 * ramp + hold, if (right) 1 else -1, radiusM, expected,
                start + ramp, start + ramp + hold,
            ),
        )
        return add(2 * ramp + hold, { 0.0 }, smoothTrapezoid(kMax, ramp, hold))
    }

    /**
     * Braking that starts on the straight and continues into the turn-in, released before the apex
     * (CONTRACTS §5.2 TRAIL_BRAKING). The corner is then held at the reduced speed.
     */
    fun trailBrakeCorner(radiusM: Double, angleDeg: Double, right: Boolean, apexSpeed: Double, decel: Double, overlapS: Double = 0.8, transitionS: Double = 1.2, rampS: Double = 0.4): RouteBuilder {
        val v0 = speed
        val (peak, bHold) = trapezoidFor(apexSpeed - v0, decel, rampS)
        val brakeDur = 2 * rampS + bHold
        val turnIn = brakeDur - overlapS
        require(turnIn > 0) { "braking too short for the overlap" }
        val kMax = (if (right) 1.0 else -1.0) / radiusM
        val angle = angleDeg * PI / 180
        val hold = (angle / (apexSpeed / radiusM) - transitionS).coerceAtLeast(0.5)
        val total = turnIn + 2 * transitionS + hold
        val start = timeS
        val brakeProfile = trapezoid(peak, rampS, bHold)
        val curve = smoothTrapezoid(kMax, transitionS, hold)
        corners.add(
            TruthCorner(
                start + turnIn, start + turnIn + transitionS + hold / 2, start + total, if (right) 1 else -1, radiusM,
                BrakingPattern.TRAIL_BRAKING, start + turnIn + transitionS, start + turnIn + transitionS + hold,
            ),
        )
        longitudinal.add(TruthLongitudinal(start, start + brakeDur, abs(peak), rampS, true))
        add(total, { tau -> if (tau < brakeDur) brakeProfile(tau) else 0.0 }, { tau -> if (tau < turnIn) 0.0 else curve(tau - turnIn) })
        speed = apexSpeed
        return this
    }

    /** Constant-radius corner with a braking pulse that starts after entry (CONTRACTS §5.2 MID_CORNER). */
    fun midCornerBrakeCorner(radiusM: Double, angleDeg: Double, right: Boolean, speedDrop: Double, decel: Double, transitionS: Double = 1.0, rampS: Double = 0.4): RouteBuilder {
        val v0 = speed
        val kMax = (if (right) 1.0 else -1.0) / radiusM
        val angle = angleDeg * PI / 180
        val vMean = v0 - speedDrop / 2
        val hold = (angle / (vMean / radiusM) - transitionS).coerceAtLeast(2.5)
        val total = 2 * transitionS + hold
        val (peak, bHold) = trapezoidFor(-speedDrop, decel, rampS)
        val brakeStart = transitionS + 0.6
        val brakeDur = 2 * rampS + bHold
        val start = timeS
        val brake = trapezoid(peak, rampS, bHold)
        corners.add(
            TruthCorner(
                start, start + transitionS + hold / 2, start + total, if (right) 1 else -1, radiusM, BrakingPattern.MID_CORNER,
                start + transitionS, start + transitionS + hold,
            ),
        )
        longitudinal.add(TruthLongitudinal(start + brakeStart, start + brakeStart + brakeDur, abs(peak), rampS, true))
        add(total, { tau -> if (tau >= brakeStart && tau < brakeStart + brakeDur) brake(tau - brakeStart) else 0.0 }, smoothTrapezoid(kMax, transitionS, hold))
        return this
    }

    /** Lane change: heading excursion well below 20°, must not be counted as a corner. */
    fun laneChange(lateralM: Double = 3.5, durationS: Double = 3.0): RouteBuilder {
        val v = speed
        // κ(τ) = k·sin(x)·(1 − cos x)/2 with x = 2πτ/T: zero curvature *and* zero curvature rate at both ends (so the
        // roll rate is continuous), and ∫κ = 0, so the heading returns to its initial value. The lateral offset is
        // v²·k·T²·3/(8π), so k = 8π·offset/(3v²T²); the peak heading is ≈ 1.3·offset/(v·T) (≈ 6° at 15 m/s, 3.5 m, 3 s).
        val kPeak = lateralM * 8 * PI / (3 * v * v * durationS * durationS)
        return add(durationS, { 0.0 }, { tau ->
            val x = 2 * PI * tau / durationS
            kPeak * kotlin.math.sin(x) * (1 - kotlin.math.cos(x)) / 2
        })
    }

    fun event(type: SimEventType, magnitude: Double = 0.0, offsetS: Double = 0.0): RouteBuilder {
        events.add(SimEvent(type, timeS + offsetS, magnitude))
        return this
    }

    fun gnssOutage(durationS: Double): RouteBuilder {
        outages.add(Pair(timeS, timeS + durationS))
        return this
    }

    companion object {
        /** Peak and hold for a trapezoid of ramps [rampS] reaching Δv with |a| ≤ accelMag. */
        fun trapezoidFor(dv: Double, accelMag: Double, rampS: Double): Pair<Double, Double> {
            val a = sign(dv) * accelMag
            val hold = abs(dv) / accelMag - rampS
            return if (hold >= 0) Pair(a, hold) else Pair(dv / rampS, 0.0)
        }

        /**
         * Trapezoid with raised-cosine ramps: the value *and* its slope are continuous. Used for path curvature, so
         * the lean rate is continuous and the roll acceleration finite, as on a real motorcycle.
         */
        fun smoothTrapezoid(peak: Double, ramp: Double, hold: Double): (Double) -> Double = { tau ->
            fun up(s: Double) = 0.5 - 0.5 * kotlin.math.cos(PI * s)
            when {
                tau < 0 -> 0.0
                tau < ramp -> peak * up(tau / ramp)
                tau < ramp + hold -> peak
                tau < 2 * ramp + hold -> peak * up((2 * ramp + hold - tau) / ramp)
                else -> 0.0
            }
        }

        fun trapezoid(peak: Double, ramp: Double, hold: Double): (Double) -> Double = { tau ->
            when {
                tau < 0 -> 0.0
                tau < ramp -> peak * tau / ramp
                tau < ramp + hold -> peak
                tau < 2 * ramp + hold -> peak * (2 * ramp + hold - tau) / ramp
                else -> 0.0
            }
        }
    }
}
