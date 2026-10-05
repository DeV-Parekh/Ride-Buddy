package app.ridebuddy.core.sensor

import app.ridebuddy.core.math.Vec3

/*
 * Core input types, CONTRACTS §2. All values are SI (m/s², rad/s, Pa, m, m/s, rad) in the Android sensor
 * frame (x right of screen, y top of screen, z out of screen). `tNs` is CLOCK_BOOTTIME nanoseconds.
 */

/** Specific force including gravity (m/s², phone frame). At rest face-up: z ≈ +9.81. */
data class AccelSample(val tNs: Long, val x: Double, val y: Double, val z: Double) {
    fun vec() = Vec3(x, y, z)
}

/** Angular rate (rad/s, phone frame, right-hand rule). */
data class GyroSample(val tNs: Long, val x: Double, val y: Double, val z: Double) {
    fun vec() = Vec3(x, y, z)
}

/** Magnetic field (µT, phone frame). Recorded only; core does not use it (research note §9). */
data class MagSample(val tNs: Long, val xUt: Double, val yUt: Double, val zUt: Double)

/** Static pressure (Pa). */
data class BaroSample(val tNs: Long, val pressurePa: Double)

/** `TYPE_GAME_ROTATION_VECTOR` (phone → earth-ish, yaw unreferenced). Diagnostic only. */
data class AttitudeSample(val tNs: Long, val qw: Double, val qx: Double, val qy: Double, val qz: Double)

/**
 * One GNSS fix (LocationManager.GPS_PROVIDER). Android accuracies are 68th-percentile values:
 * `speedAccMps`, `vAccM`, `courseAccRad` ≈ 1σ; `hAccM` is a 2-D radius, so σ per axis ≈ hAccM / 1.51.
 */
data class GnssFix(
    val tNs: Long,
    val utcMs: Long,
    val lat: Double,
    val lon: Double,
    val altEllM: Double? = null,
    val altMslM: Double? = null,
    val hAccM: Double? = null,
    val vAccM: Double? = null,
    val speedMps: Double? = null,
    val speedAccMps: Double? = null,
    val courseRad: Double? = null,
    val courseAccRad: Double? = null,
    val satellitesUsed: Int? = null,
    val isMock: Boolean = false,
)

/** OBD-II signal ids and units, CONTRACTS §6.4. */
enum class ObdSignal(val id: Int, val unit: String) {
    ENGINE_RPM(1, "rpm"),
    COOLANT_TEMP(2, "C"),
    INTAKE_AIR_TEMP(3, "C"),
    THROTTLE_POS(4, "%"),
    ENGINE_LOAD(5, "%"),
    MAP(6, "Pa"),
    MAF(7, "kg/s"),
    O2_B1S1_VOLTAGE(8, "V"),
    STFT_B1(9, "%"),
    LTFT_B1(10, "%"),
    CONTROL_MODULE_VOLTAGE(11, "V"),
    VEHICLE_SPEED(12, "m/s"),
    MIL_ON(13, "0/1"),
    DTC_COUNT(14, "count"),
    TIMING_ADVANCE(15, "rad"),
    RUNTIME_SINCE_START(16, "s"),
    ;

    companion object {
        fun fromId(id: Int): ObdSignal? = entries.firstOrNull { it.id == id }
    }
}

data class ObdSample(val tNs: Long, val signal: ObdSignal, val value: Double)

enum class SensorKind { ACCEL, GYRO, MAG, BARO, ATTITUDE, GNSS, OBD }

enum class SensorAccuracy { UNRELIABLE, LOW, MEDIUM, HIGH }

/**
 * What core did with a sample passed to a `RideProcessor.on…` method. Everything but [ACCEPTED] was dropped.
 * [LATE] and [IMPLAUSIBLE_TIME] depend on the order the samples *arrived* in, which a replay of the `.rbr` file does not
 * know: the engine logs them as `sample_rejected` events so the replay drops the same samples
 * ([app.ridebuddy.core.rbr.RbrFormat.mustLogRejection]).
 */
enum class SampleStatus {
    ACCEPTED,
    /** Same stream and `tNs` as a sample already received. */
    DUPLICATE,
    /** Older than samples already processed (beyond the stream's lateness bound). */
    LATE,
    /** Implausibly far ahead of every other stream (a clock mix-up); see `StreamMerger`. */
    IMPLAUSIBLE_TIME,
    /** Unusable values (a GNSS fix without a valid position). */
    INVALID,
}

data class SensorAccuracyEvent(val tNs: Long, val sensor: SensorKind, val accuracy: SensorAccuracy)
