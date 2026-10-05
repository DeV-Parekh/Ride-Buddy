package app.ridebuddy.core.rbr

import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorAccuracy
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

/**
 * The raw ride file format `.rbr` v1.0 (CONTRACTS §6): magic, version, a JSON header that describes every stream
 * and column, then append-only records (DATA columnar delta-varint, EVENTS JSON Lines, END). All integers are
 * little-endian.
 */
object RbrFormat {
    val MAGIC = byteArrayOf(0x89.toByte(), 'R'.code.toByte(), 'B'.code.toByte(), 'R'.code.toByte(), 0x0D, 0x0A, 0x1A, 0x0A)
    const val FORMAT_MAJOR = 1
    const val FORMAT_MINOR = 0
    const val FORMAT_VERSION = "1.0"
    const val MAX_HEADER_BYTES = 65536
    const val RECORD_HEADER_BYTES = 20

    const val RECORD_DATA = 0x01
    const val RECORD_EVENTS = 0x02
    const val RECORD_END = 0xFF

    const val CODEC_NONE = 0
    const val CODEC_DEFLATE = 1

    const val STREAM_ACCEL = 1
    const val STREAM_GYRO = 2
    const val STREAM_MAG = 3
    const val STREAM_GNSS = 4
    const val STREAM_BARO = 5
    const val STREAM_ATTITUDE = 6
    const val STREAM_EVENTS = 7
    const val STREAM_OBD = 8

    /** Writers flush a DATA record per stream at least every 5 s or at 4096 samples (CONTRACTS §6.3). */
    const val FLUSH_INTERVAL_NS = 5_000_000_000L
    const val FLUSH_MAX_SAMPLES = 4096

    /**
     * Reader limits on a record header, checked before anything is allocated (the CRC covers only the payload, so a
     * corrupt header must not be trusted): a payload never exceeds the server's 32 MiB segment limit (§6.5), a
     * record never holds more than 16× the writer's sample limit, and DEFLATE cannot expand more than ≈ 1032:1.
     */
    const val MAX_RECORD_RAW_BYTES = 32L * 1024 * 1024
    const val MAX_RECORD_COUNT = 16L * FLUSH_MAX_SAMPLES
    const val MAX_DEFLATE_RATIO = 1032L

    /**
     * EVENTS line for an OS sensor-accuracy change: `{"t":…,"type":"sensor_accuracy","sensor":"GYRO","accuracy":"UNRELIABLE"}`
     * (`sensor` and `accuracy` are the [SensorKind] and [SensorAccuracy] names).
     */
    const val EVENT_SENSOR_ACCURACY = "sensor_accuracy"

    /**
     * EVENTS line for a sample the processor dropped because of its *arrival* order:
     * `{"t":…,"type":"sample_rejected","stream":"GNSS","sampleT":…,"reason":"LATE"}` (`stream` a [SensorKind] name,
     * `sampleT` the sample's stored time in µs since `t0BootNs`, `reason` a [SampleStatus] name). A replay drops the
     * same stored sample instead of processing it (CONTRACTS §6.7: replay reproduces the device result).
     */
    const val EVENT_SAMPLE_REJECTED = "sample_rejected"

    /** EVENTS line with OBD diagnostic trouble codes: `{"t":…,"type":"obd_dtcs","codes":["P0123"]}`. */
    const val EVENT_OBD_DTCS = "obd_dtcs"

    /** EVENTS line written when the engine sent an SOS for this ride: `{"t":…,"type":"sos_sent"}`. */
    const val EVENT_SOS_SENT = "sos_sent"

    /** Drops that depend on arrival order and therefore must be logged for an exact replay. */
    fun mustLogRejection(status: SampleStatus): Boolean =
        status == SampleStatus.LATE || status == SampleStatus.IMPLAUSIBLE_TIME

    /** A decoded `sample_rejected` line. */
    class Rejection(val stream: SensorKind, val sampleTUs: Long, val status: SampleStatus)

    fun rejection(e: JsonObject): Rejection? {
        val stream = (e["stream"] as? JsonPrimitive)?.contentOrNull?.let { n -> SensorKind.entries.firstOrNull { it.name == n } }
        val t = (e["sampleT"] as? JsonPrimitive)?.longOrNull
        val status = (e["reason"] as? JsonPrimitive)?.contentOrNull?.let { n -> SampleStatus.entries.firstOrNull { it.name == n } }
        return if (stream != null && t != null && status != null) Rejection(stream, t, status) else null
    }

    /** The codes of an `obd_dtcs` line (empty when malformed). */
    fun dtcCodes(e: JsonObject): List<String> =
        (e["codes"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: emptyList()

    /** The extra fields of a `sensor_accuracy` event line for [e]. */
    fun accuracyFields(e: SensorAccuracyEvent): Map<String, JsonElement> =
        mapOf("sensor" to JsonPrimitive(e.sensor.name), "accuracy" to JsonPrimitive(e.accuracy.name))

    /** Decodes a `sensor_accuracy` event line at boot time [tNs]; null when its fields are missing or unknown. */
    fun accuracyEvent(tNs: Long, e: JsonObject): SensorAccuracyEvent? {
        val sensor = (e["sensor"] as? JsonPrimitive)?.contentOrNull?.let { n -> SensorKind.entries.firstOrNull { it.name == n } }
        val accuracy = (e["accuracy"] as? JsonPrimitive)?.contentOrNull?.let { n -> SensorAccuracy.entries.firstOrNull { it.name == n } }
        return if (sensor != null && accuracy != null) SensorAccuracyEvent(tNs, sensor, accuracy) else null
    }

    private fun col(name: String, scale: Double, unit: String, nullable: Boolean = false) = RbrColumn(name, scale, unit, nullable)
    private val time = col("t", 1.0, "us")

    /** The v1 stream table (CONTRACTS §6.4). Writers MUST use it exactly; readers decode from the file header. */
    val STREAMS_V1: List<RbrStream> = listOf(
        RbrStream(STREAM_ACCEL, "accel", listOf(time, col("x", 0.001, "m/s2"), col("y", 0.001, "m/s2"), col("z", 0.001, "m/s2"))),
        RbrStream(STREAM_GYRO, "gyro", listOf(time, col("x", 0.0001, "rad/s"), col("y", 0.0001, "rad/s"), col("z", 0.0001, "rad/s"))),
        RbrStream(STREAM_MAG, "mag", listOf(time, col("x", 0.01, "uT"), col("y", 0.01, "uT"), col("z", 0.01, "uT"))),
        RbrStream(
            STREAM_GNSS, "gnss",
            listOf(
                time, col("utcMs", 1.0, "ms"), col("lat", 1e-7, "deg"), col("lon", 1e-7, "deg"),
                col("altEllM", 0.001, "m", true), col("altMslM", 0.001, "m", true), col("hAccM", 0.001, "m", true),
                col("vAccM", 0.001, "m", true), col("speedMps", 0.001, "m/s", true), col("speedAccMps", 0.001, "m/s", true),
                col("courseRad", 0.0001, "rad", true), col("courseAccRad", 0.0001, "rad", true),
                col("satellitesUsed", 1.0, "count", true), col("flags", 1.0, "bits"),
            ),
        ),
        RbrStream(STREAM_BARO, "baro", listOf(time, col("pressurePa", 0.1, "Pa"))),
        RbrStream(STREAM_ATTITUDE, "attitude", listOf(time, col("qw", 1e-6, "1"), col("qx", 1e-6, "1"), col("qy", 1e-6, "1"), col("qz", 1e-6, "1"))),
        RbrStream(STREAM_OBD, "obd", listOf(time, col("signal", 1.0, "id"), col("value", 0.001, "signal unit"))),
    )

    fun streamV1(id: Int): RbrStream = STREAMS_V1.first { it.id == id }
}

/** One column of a DATA stream: physical value = q × [scale] in [unit]. */
@Serializable
data class RbrColumn(val name: String, val scale: Double, val unit: String, val nullable: Boolean = false)

@Serializable
data class RbrStream(val id: Int, val name: String, val columns: List<RbrColumn>)

@Serializable
data class RbrDevice(
    val manufacturer: String,
    val model: String,
    val osName: String,
    val osVersion: String,
    val sdkInt: Int? = null,
)

@Serializable
data class RbrApp(val appVersion: String, val engineVersion: String, val coreVersion: String)

/** Sensor metadata as reported by Android (`Sensor.*`), for saturation checks and diagnostics. */
@Serializable
data class RbrSensor(
    val streamId: Int,
    val androidType: Int? = null,
    val name: String? = null,
    val vendor: String? = null,
    val version: Int? = null,
    val resolution: Double? = null,
    val maxRange: Double? = null,
    val minDelayUs: Int? = null,
    val requestedRateHz: Double? = null,
    val fifoMaxEventCount: Int? = null,
)

/** Segment header JSON (CONTRACTS §6.2). No user identifier is stored: ownership comes from the R2 key. */
@Serializable
data class RbrHeader(
    val format: String = "rbr",
    val formatVersion: String = RbrFormat.FORMAT_VERSION,
    val rideId: String,
    val segmentIndex: Int,
    val createdAtUtcMs: Long,
    val t0BootNs: Long,
    val bootToUtcOffsetNs: Long,
    val timezone: String,
    val device: RbrDevice,
    val app: RbrApp,
    val sensors: List<RbrSensor> = emptyList(),
    val streams: List<RbrStream> = RbrFormat.STREAMS_V1,
    val placementAtStart: String = "UNKNOWN",
    val featureFlags: Map<String, Boolean> = emptyMap(),
    val gnssProvider: String = "gps",
)

/** END record payload (CONTRACTS §6.3). */
@Serializable
data class RbrEnd(
    val endedAtUtcMs: Long,
    val endReason: String,
    val isLastSegment: Boolean,
    val sampleCounts: Map<String, Long>,
    val recordCount: Long,
    val lastTNs: Long,
)

/** END reasons (CONTRACTS §6.3). */
object RbrEndReason {
    const val USER_STOP = "USER_STOP"
    const val SEGMENT_ROLLOVER = "SEGMENT_ROLLOVER"
    const val LOW_STORAGE = "LOW_STORAGE"
    const val ERROR = "ERROR"
    const val SERVICE_RESTART = "SERVICE_RESTART"
}

/** Raised for a file that cannot be read at all (bad magic, unsupported major version, corrupt header). */
class RbrFormatException(message: String) : Exception(message)
