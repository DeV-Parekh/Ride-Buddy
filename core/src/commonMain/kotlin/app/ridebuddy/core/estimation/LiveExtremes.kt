package app.ridebuddy.core.estimation

import app.ridebuddy.core.model.Confidence
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * A running maximum of a *sustained* value: at each tick the candidate is the minimum over the last [windowTicks]
 * ticks (so the value must hold for the whole window), and only windows where every tick was eligible count.
 * This is what keeps single-sample spikes out of max speed, max lean and peak accelerations.
 *
 * [capAtMax] is the strictest CONTRACTS §3.2 cap over the window that set the maximum, so a maximum recorded while
 * the IMU was unreliable stays LOW even after the IMU recovers.
 */
class SustainedMax(private val windowTicks: Int) {
    private val values = ArrayDeque<Double>()
    private val sds = ArrayDeque<Double>()
    private val caps = ArrayDeque<Confidence>()
    var max = Double.NaN
        private set
    var sdAtMax = Double.NaN
        private set
    var capAtMax = Confidence.HIGH
        private set

    /** Lower the confidence cap of the current maximum (e.g. the phone turned out to be in a bag all along). */
    fun capConfidence(c: Confidence) {
        capAtMax = capAtMax.cap(c)
    }

    /** Forget the maximum (the values it came from were wrong, e.g. a speed filter that restarted). */
    fun reset() {
        values.clear()
        sds.clear()
        caps.clear()
        max = Double.NaN
        sdAtMax = Double.NaN
        capAtMax = Confidence.HIGH
    }

    fun add(value: Double, sd: Double, eligible: Boolean, cap: Confidence = Confidence.HIGH) {
        if (!eligible || value.isNaN()) {
            values.clear()
            sds.clear()
            caps.clear()
            return
        }
        values.addLast(value)
        sds.addLast(sd)
        caps.addLast(cap)
        while (values.size > windowTicks) {
            values.removeFirst()
            sds.removeFirst()
            caps.removeFirst()
        }
        if (values.size < windowTicks) return
        var minV = Double.POSITIVE_INFINITY
        var sdAt = Double.NaN
        for (i in values.indices) if (values[i] < minV) {
            minV = values[i]
            sdAt = sds[i]
        }
        if (minV > 0 && (max.isNaN() || minV > max)) {
            max = minV
            sdAtMax = sdAt
            capAtMax = caps.min()
        }
    }
}

/** Live (causal) ride extremes: max speed (1 s), max lean L/R (0.5 s), peak accelerations (0.2 s). */
class LiveExtremes(tickHz: Double) {
    val speed = SustainedMax(ticks(1.0, tickHz))
    val leanRight = SustainedMax(ticks(0.5, tickHz))
    val leanLeft = SustainedMax(ticks(0.5, tickHz))
    val braking = SustainedMax(ticks(0.2, tickHz))
    val accel = SustainedMax(ticks(0.2, tickHz))
    val lat = SustainedMax(ticks(0.2, tickHz))

    /** [speedCap] applies to the speed maximum, [leanCap] to the lean maxima, [imuCap] to the accelerations. */
    fun onTick(
        speed: Double, speedSd: Double, speedEligible: Boolean,
        lean: Double, leanSd: Double, leanEligible: Boolean,
        longAccel: Double, longSd: Double, latAccel: Double, latSd: Double, accelEligible: Boolean,
        speedCap: Confidence = Confidence.HIGH, leanCap: Confidence = Confidence.HIGH, imuCap: Confidence = Confidence.HIGH,
    ) {
        this.speed.add(speed, speedSd, speedEligible, speedCap)
        leanRight.add(lean, leanSd, leanEligible && lean > 0, leanCap)
        leanLeft.add(-lean, leanSd, leanEligible && lean < 0, leanCap)
        braking.add(-longAccel, longSd, accelEligible && longAccel < 0, imuCap)
        accel.add(longAccel, longSd, accelEligible && longAccel > 0, imuCap)
        lat.add(abs(latAccel), latSd, accelEligible && !latAccel.isNaN(), imuCap)
    }

    companion object {
        private fun ticks(seconds: Double, hz: Double) = maxOf(1, (seconds * hz).roundToInt() + 1)
    }
}
