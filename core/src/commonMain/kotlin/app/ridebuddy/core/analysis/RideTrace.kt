package app.ridebuddy.core.analysis

import app.ridebuddy.core.model.Confidence

import app.ridebuddy.core.model.Placement

/** Growable primitive column (amortised O(1) append). */
class FloatColumn(initial: Int = 1024) {
    private var data = FloatArray(initial)
    var size = 0
        private set

    fun add(v: Double) {
        if (size == data.size) data = data.copyOf(data.size * 2)
        data[size++] = v.toFloat()
    }

    operator fun get(i: Int): Double = data[i].toDouble()

    fun toDoubleArray(): DoubleArray = DoubleArray(size) { data[it].toDouble() }
}

class LongColumn(initial: Int = 1024) {
    private var data = LongArray(initial)
    var size = 0
        private set

    fun add(v: Long) {
        if (size == data.size) data = data.copyOf(data.size * 2)
        data[size++] = v
    }

    operator fun get(i: Int): Long = data[i]
}

class IntColumn(initial: Int = 1024) {
    private var data = IntArray(initial)
    var size = 0
        private set

    fun add(v: Int) {
        if (size == data.size) data = data.copyOf(data.size * 2)
        data[size++] = v
    }

    operator fun get(i: Int): Int = data[i]
}

/** Bit flags stored per tick. */
object TickFlags {
    const val MOVING = 1
    const val GNSS_FRESH = 2 // an accepted GNSS speed update within the last 1.5 s
    const val IMU_OK = 4 // accel and gyro samples present in this tick
    const val AXIS_VALID = 8 // forward axis valid → IMU-aided speed and longitudinal acceleration
    const val LOW_IMU_RATE = 16 // delivered IMU rate < 50 Hz
    const val GNSS_GAP = 32 // no GNSS fix for > 3 s
    const val MOCK = 64
    const val PLACEMENT_UNSETTLED = 128 // placement UNKNOWN or changed within the last 60 s
    const val STILL = 256 // IMU stillness evidence
    const val BODY_YAW = 512 // yaw-rate transient flagged as body motion (head check)
    const val MODE_IMU = 1024 // speed filter in IMU-aided mode during this tick
    const val MODE_RESET = 2048 // speed filter mode switched at this tick (RTS chain break)
    const val PAUSED_BEFORE = 4096 // a user pause or long gap precedes this tick (RTS chain break)
    const val SPEED_VALID = 8192 // the speed filter was initialised at this tick
    const val IMU_UNRELIABLE = 16384 // the OS reports the accelerometer or gyroscope accuracy as UNRELIABLE

    /**
     * The CONTRACTS §3.2 caps that apply to a tick with these [flags]: placement unsettled → MEDIUM; IMU rate below
     * 50 Hz or an UNRELIABLE IMU → LOW (for [imu]-derived metrics); a GNSS gap over 3 s → LOW (for [gnss]-dependent
     * metrics); mock location → LOW for everything.
     */
    fun cap(flags: Int, imu: Boolean = true, gnss: Boolean = true): Confidence {
        var c = Confidence.HIGH
        if (imu && flags and PLACEMENT_UNSETTLED != 0) c = c.cap(Confidence.MEDIUM)
        if (imu && flags and (LOW_IMU_RATE or IMU_UNRELIABLE) != 0) c = c.cap(Confidence.LOW)
        if (gnss && flags and GNSS_GAP != 0) c = c.cap(Confidence.LOW)
        if (flags and MOCK != 0) c = Confidence.LOW
        return c
    }
}

/**
 * Per-tick record of the committed pipeline (20 Hz by default). Together with the GNSS fix log it is the input of
 * the post-ride analysis, which re-runs the speed filter offline (final lag and axis estimates), smooths it with a
 * Rauch–Tung–Striebel pass and re-filters the dynamics with zero-phase filters.
 * Memory: ~90 bytes per tick (≈ 6.5 MB per riding hour at 20 Hz).
 */
class RideTrace {
    val tNs = LongColumn()
    val dtS = FloatColumn()
    val flags = IntColumn()
    val placement = IntColumn()

    /** Horizontal specific force h = f − (f·d̂)d̂ in the phone frame (for the offline speed pass); NaN when unknown. */
    val hX = FloatColumn(); val hY = FloatColumn(); val hZ = FloatColumn()

    /** Mean forward specific force a_imu over the tick (NaN when the axis is not valid). */
    val aImu = FloatColumn()

    /** Raw yaw rate ψ̇ = (ω̄ − b)·d̂ (rad/s), NaN without gyro. */
    val yawRaw = FloatColumn()

    /** 1σ of the yaw-rate bias plus estimated body-yaw noise (rad/s). */
    val yawSd = FloatColumn()

    /** Attitude roll of the vehicle frame (rad) and its sd; NaN when not available (not MOUNTED / no axes). */
    val leanAtt = FloatColumn()
    val leanAttSd = FloatColumn()

    /** Down unit vector in the phone frame (for the post-ride attitude-lean recomputation); NaN when unknown. */
    val downX = FloatColumn(); val downY = FloatColumn(); val downZ = FloatColumn()

    /** Horizontal tilt 1σ of the attitude filter (rad). */
    val tiltSd = FloatColumn()

    /** Forward-axis angular uncertainty (rad); NaN when invalid. */
    val axisSd = FloatColumn()

    /** Mean |horizontal angular rate| (rad/s) — for the lean transient and placement diagnostics. */
    val omegaHorizontal = FloatColumn()

    val size get() = tNs.size

    fun placementAt(i: Int): Placement = Placement.entries[placement[i]]
    fun has(i: Int, flag: Int) = flags[i] and flag != 0
}
