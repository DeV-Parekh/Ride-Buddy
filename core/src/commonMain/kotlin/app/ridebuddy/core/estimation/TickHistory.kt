package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Vec3

/**
 * One tick of the committed pipeline as needed for integrals over past intervals. Rates are treated as constant
 * inside the tick (tStart, tEnd].
 *
 * @property accelDv ∫ a_imu dt over the tick (m/s), NaN when the forward axis or IMU is unavailable.
 * @property yawDelta ∫ (ω − b)·d̂ dt over the tick (rad), NaN without gyro.
 * @property h mean horizontal specific force (phone frame), null without accel.
 * @property latDown a_lat·d̂ with a_lat = v·ψ̇ (phone frame), null without gyro.
 */
class TickRecord(
    val tStart: Long,
    val tEnd: Long,
    val accelDv: Double,
    val yawDelta: Double,
    val down: Vec3?,
    val omega: Vec3?,
    val h: Vec3?,
    val latDown: Vec3?,
)

/**
 * Short ring of recent ticks, used to evaluate integrals and means over arbitrary past intervals: ∫ a_imu dt for
 * lag-compensated GNSS speed updates, ∫ ψ̇ dt for the GNSS course-rate update, and interval means for the
 * forward-axis regression.
 */
class TickHistory(private val capacity: Int) {
    private val ring = arrayOfNulls<TickRecord>(capacity)
    private var count = 0
    private var next = 0

    fun add(r: TickRecord) {
        ring[next] = r
        next = (next + 1) % capacity
        if (count < capacity) count++
    }

    fun clear() {
        count = 0
        next = 0
    }

    val oldestNs: Long get() = if (count == 0) Long.MAX_VALUE else at(0).tStart
    val newestNs: Long get() = if (count == 0) Long.MIN_VALUE else at(count - 1).tEnd

    private fun at(k: Int): TickRecord = ring[(next - count + k + capacity) % capacity]!!

    /** ∫ a_imu dt over [fromNs, toNs]; null if the interval is not fully covered by valid ticks. */
    fun accelIntegral(fromNs: Long, toNs: Long): Double? = integrate(fromNs, toNs) { it.accelDv }

    /** ∫ ψ̇ dt over [fromNs, toNs]; null if not fully covered. */
    fun yawIntegral(fromNs: Long, toNs: Long): Double? = integrate(fromNs, toNs) { it.yawDelta }

    /** Duration-weighted mean of a vector channel over [fromNs, toNs]; null if any overlapping tick lacks it. */
    fun mean(fromNs: Long, toNs: Long, channel: (TickRecord) -> Vec3?): Vec3? {
        if (count == 0 || fromNs < oldestNs || toNs > newestNs || toNs <= fromNs) return null
        var sum = Vec3.ZERO
        var total = 0.0
        for (k in 0 until count) {
            val r = at(k)
            val w = overlapNs(r, fromNs, toNs)
            if (w <= 0) continue
            val v = channel(r) ?: return null
            sum += v * w
            total += w
        }
        if (total < (toNs - fromNs) - SLACK_NS) return null
        return sum / total
    }

    private inline fun integrate(fromNs: Long, toNs: Long, value: (TickRecord) -> Double): Double? {
        if (toNs <= fromNs) return 0.0
        if (count == 0 || fromNs < oldestNs || toNs > newestNs) return null
        var sum = 0.0
        var covered = 0.0
        for (k in 0 until count) {
            val r = at(k)
            val w = overlapNs(r, fromNs, toNs)
            if (w <= 0) continue
            val v = value(r)
            if (v.isNaN()) return null
            sum += v * w / (r.tEnd - r.tStart)
            covered += w
        }
        if (covered < (toNs - fromNs) - SLACK_NS) return null
        return sum
    }

    private fun overlapNs(r: TickRecord, fromNs: Long, toNs: Long): Double {
        if (r.tEnd <= fromNs || r.tStart >= toNs || r.tEnd <= r.tStart) return 0.0
        return (minOf(r.tEnd, toNs) - maxOf(r.tStart, fromNs)).toDouble()
    }

    companion object {
        private const val SLACK_NS = 2_000_000.0
    }
}
