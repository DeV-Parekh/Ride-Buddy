package app.ridebuddy.core.estimation

import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * A running maximum of a *sustained* value: at each tick the candidate is the minimum over the last [windowTicks]
 * ticks (so the value must hold for the whole window), and only windows where every tick was eligible count.
 * This is what keeps single-sample spikes out of max speed, max lean and peak accelerations.
 */
class SustainedMax(private val windowTicks: Int) {
    private val values = ArrayDeque<Double>()
    private val sds = ArrayDeque<Double>()
    var max = Double.NaN
        private set
    var sdAtMax = Double.NaN
        private set

    fun add(value: Double, sd: Double, eligible: Boolean) {
        if (!eligible || value.isNaN()) {
            values.clear()
            sds.clear()
            return
        }
        values.addLast(value)
        sds.addLast(sd)
        while (values.size > windowTicks) {
            values.removeFirst()
            sds.removeFirst()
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
            sdAt.let { sdAtMax = it }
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

    fun onTick(
        speed: Double, speedSd: Double, speedEligible: Boolean,
        lean: Double, leanSd: Double, leanEligible: Boolean,
        longAccel: Double, longSd: Double, latAccel: Double, latSd: Double, accelEligible: Boolean,
    ) {
        this.speed.add(speed, speedSd, speedEligible)
        leanRight.add(lean, leanSd, leanEligible && lean > 0)
        leanLeft.add(-lean, leanSd, leanEligible && lean < 0)
        braking.add(-longAccel, longSd, accelEligible && longAccel < 0)
        accel.add(longAccel, longSd, accelEligible && longAccel > 0)
        lat.add(abs(latAccel), latSd, accelEligible && !latAccel.isNaN())
    }

    companion object {
        private fun ticks(seconds: Double, hz: Double) = maxOf(1, (seconds * hz).roundToInt() + 1)
    }
}
