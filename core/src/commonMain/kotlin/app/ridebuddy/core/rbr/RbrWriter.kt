package app.ridebuddy.core.rbr

import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.AttitudeSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import app.ridebuddy.core.sensor.MagSample
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.core.sensor.ObdSignal
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorAccuracyEvent
import app.ridebuddy.core.sensor.SensorKind
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.round

/**
 * Writes one `.rbr` v1.0 segment (CONTRACTS §6) to [sink], which receives the bytes in order (the engine appends them
 * to the segment file and `fsync`s after each flush cycle).
 *
 * Every `add…` call returns the sample **exactly as stored** (values rounded to the column scale, time to whole
 * microseconds since `t0BootNs`), or null when it cannot be stored (non-finite required value). The engine passes
 * that returned sample to [app.ridebuddy.core.RideProcessor], so the device and a later replay of the file process
 * bit-identical inputs and produce the same RideResult (ARCHITECTURE §7).
 *
 * A DATA record per stream is flushed at 4096 samples or once its oldest buffered sample is 5 s old; call [flushDue]
 * regularly (e.g. every second) so a stream that stops delivering is not held back, and [close] at the end.
 */
class RbrWriter(val header: RbrHeader, private val sink: (ByteArray) -> Unit) {
    private val streams = header.streams.associateBy { it.id }
    private val buffers = HashMap<Int, StreamBuffer>()
    private val events = ArrayList<String>()
    private var eventsFirstNs = Long.MIN_VALUE
    private var closed = false

    var recordCount = 0L
        private set
    private val sampleCounts = LinkedHashMap<Int, Long>()
    private var lastTNs = Long.MIN_VALUE
    private var previousLastTNs = Long.MIN_VALUE

    /** Samples that could not be stored (non-finite required values). */
    var rejectedSamples = 0L
        private set

    init {
        val json = RideJson.encodeToString(RbrHeader.serializer(), header).encodeToByteArray()
        require(json.size <= RbrFormat.MAX_HEADER_BYTES) { "header too large: ${json.size} bytes" }
        val b = ByteBuilder(json.size + 32)
        b.bytes(RbrFormat.MAGIC)
        b.u16(RbrFormat.FORMAT_MAJOR)
        b.u16(RbrFormat.FORMAT_MINOR)
        b.u32(json.size.toLong())
        b.bytes(json)
        val head = b.toByteArray()
        b.u32(Crc32.of(head))
        sink(b.toByteArray())
    }

    fun addAccel(s: AccelSample): AccelSample? = add(RbrFormat.STREAM_ACCEL, s.tNs, doubleArrayOf(s.x, s.y, s.z))?.let {
        AccelSample(it.tNs, it.v[0], it.v[1], it.v[2])
    }

    fun addGyro(s: GyroSample): GyroSample? = add(RbrFormat.STREAM_GYRO, s.tNs, doubleArrayOf(s.x, s.y, s.z))?.let {
        GyroSample(it.tNs, it.v[0], it.v[1], it.v[2])
    }

    fun addMag(s: MagSample): MagSample? = add(RbrFormat.STREAM_MAG, s.tNs, doubleArrayOf(s.xUt, s.yUt, s.zUt))?.let {
        MagSample(it.tNs, it.v[0], it.v[1], it.v[2])
    }

    fun addBaro(s: BaroSample): BaroSample? = add(RbrFormat.STREAM_BARO, s.tNs, doubleArrayOf(s.pressurePa))?.let {
        BaroSample(it.tNs, it.v[0])
    }

    fun addAttitude(s: AttitudeSample): AttitudeSample? =
        add(RbrFormat.STREAM_ATTITUDE, s.tNs, doubleArrayOf(s.qw, s.qx, s.qy, s.qz))?.let {
            AttitudeSample(it.tNs, it.v[0], it.v[1], it.v[2], it.v[3])
        }

    fun addObd(s: ObdSample): ObdSample? = add(RbrFormat.STREAM_OBD, s.tNs, doubleArrayOf(s.signal.id.toDouble(), s.value))?.let {
        ObdSample(it.tNs, ObdSignal.fromId(it.v[0].toInt()) ?: s.signal, it.v[1])
    }

    fun addGnss(f: GnssFix): GnssFix? {
        val values = doubleArrayOf(
            f.utcMs.toDouble(), f.lat, f.lon, f.altEllM.orNaN(), f.altMslM.orNaN(), f.hAccM.orNaN(), f.vAccM.orNaN(),
            f.speedMps.orNaN(), f.speedAccMps.orNaN(), f.courseRad.orNaN(), f.courseAccRad.orNaN(),
            f.satellitesUsed?.toDouble().orNaN(), if (f.isMock) 1.0 else 0.0,
        )
        val q = add(RbrFormat.STREAM_GNSS, f.tNs, values) ?: return null
        fun opt(i: Int) = q.v[i].takeIf { !it.isNaN() }
        return GnssFix(
            tNs = q.tNs, utcMs = q.v[0].toLong(), lat = q.v[1], lon = q.v[2], altEllM = opt(3), altMslM = opt(4),
            hAccM = opt(5), vAccM = opt(6), speedMps = opt(7), speedAccMps = opt(8), courseRad = opt(9), courseAccRad = opt(10),
            satellitesUsed = opt(11)?.toInt(), isMock = q.v[12].toLong() and 1L != 0L,
        )
    }

    /**
     * Records an OS sensor-accuracy change as a `sensor_accuracy` event and returns it with its time quantised to the
     * stored microsecond, which is what the engine passes to [app.ridebuddy.core.RideProcessor.onAccuracy] so a replay
     * applies it at the same place.
     */
    fun addAccuracy(e: SensorAccuracyEvent): SensorAccuracyEvent {
        addEvent(e.tNs, RbrFormat.EVENT_SENSOR_ACCURACY, RbrFormat.accuracyFields(e))
        return e.copy(tNs = header.t0BootNs + micros(e.tNs) * 1000)
    }

    /**
     * Logs a sample the processor dropped with [status] (when [RbrFormat.mustLogRejection]); [sampleTNs] is the
     * *stored* sample's time, as returned by `add…`. Other statuses are not logged: a replay reproduces them itself.
     */
    fun addRejection(stream: SensorKind, sampleTNs: Long, status: SampleStatus) {
        if (!RbrFormat.mustLogRejection(status)) return
        // A dropped far-future sample must not become the segment's END lastTNs (the ride's end in a replay).
        if (sampleTNs == lastTNs) lastTNs = previousLastTNs
        // The line's own `t` is the recording time it was logged at (the newest kept sample), not the sample's.
        addEvent(
            if (lastTNs == Long.MIN_VALUE) sampleTNs else lastTNs, RbrFormat.EVENT_SAMPLE_REJECTED,
            mapOf("stream" to JsonPrimitive(stream.name), "sampleT" to JsonPrimitive(micros(sampleTNs)), "reason" to JsonPrimitive(status.name)),
        )
    }

    /** Logs OBD diagnostic trouble codes (also passed to `RideProcessor.onDtcs`). */
    fun addDtcs(tNs: Long, codes: List<String>) =
        addEvent(tNs, RbrFormat.EVENT_OBD_DTCS, mapOf("codes" to JsonArray(codes.map { JsonPrimitive(it) })))

    /**
     * Append an event line `{"t": µs since t0BootNs, "type": …, …fields}` (CONTRACTS §6.3, e.g. `user_pause`,
     * `placement_changed`, `crash_candidate`).
     */
    fun addEvent(tNs: Long, type: String, fields: Map<String, JsonElement> = emptyMap()) {
        check(!closed) { "segment closed" }
        val obj = JsonObject(linkedMapOf<String, JsonElement>("t" to JsonPrimitive(micros(tNs)), "type" to JsonPrimitive(type)) + fields)
        events.add(obj.toString())
        if (eventsFirstNs == Long.MIN_VALUE) eventsFirstNs = tNs
        if (events.size >= RbrFormat.FLUSH_MAX_SAMPLES || tNs - eventsFirstNs >= RbrFormat.FLUSH_INTERVAL_NS) flushEvents()
    }

    /** Flush every stream whose oldest buffered sample is at least 5 s older than [nowNs]. */
    fun flushDue(nowNs: Long) {
        for ((id, b) in buffers.entries.sortedBy { it.key }) if (b.count > 0 && nowNs - b.firstNs >= RbrFormat.FLUSH_INTERVAL_NS) flushStream(id)
        if (events.isNotEmpty() && nowNs - eventsFirstNs >= RbrFormat.FLUSH_INTERVAL_NS) flushEvents()
    }

    /** Flush everything buffered. */
    fun flush() {
        for (id in buffers.keys.sorted()) flushStream(id)
        flushEvents()
    }

    /** Flush and write the END record; the writer cannot be used afterwards. */
    fun close(endedAtUtcMs: Long, endReason: String, isLastSegment: Boolean) {
        if (closed) return
        flush()
        val end = RbrEnd(
            endedAtUtcMs = endedAtUtcMs, endReason = endReason, isLastSegment = isLastSegment,
            sampleCounts = sampleCounts.entries.sortedBy { it.key }.associate { it.key.toString() to it.value },
            recordCount = recordCount, lastTNs = if (lastTNs == Long.MIN_VALUE) header.t0BootNs else lastTNs,
        )
        writeRecord(RbrFormat.RECORD_END, 0, 0, RideJson.encodeToString(RbrEnd.serializer(), end).encodeToByteArray(), compress = false)
        closed = true
    }

    // ------------------------------------------------------------------------------------------------ internals

    private class Quantized(val tNs: Long, val v: DoubleArray)

    /** Quantise and buffer one sample of [streamId] (values in header column order after `t`). */
    private fun add(streamId: Int, tNs: Long, values: DoubleArray): Quantized? {
        check(!closed) { "segment closed" }
        val spec = streams[streamId] ?: throw IllegalArgumentException("stream $streamId not declared in the header")
        val cols = spec.columns
        require(cols.size == values.size + 1 && cols[0].name == "t") { "stream ${spec.name}: ${values.size} values for ${cols.size} columns" }
        val q = LongArray(values.size)
        val present = BooleanArray(values.size)
        val out = DoubleArray(values.size)
        for (i in values.indices) {
            val c = cols[i + 1]
            val x = values[i]
            if (!x.isFinite()) {
                if (!c.nullable) {
                    rejectedSamples++
                    return null
                }
                out[i] = Double.NaN
                continue
            }
            q[i] = round(x / c.scale).toLong()
            present[i] = true
            out[i] = q[i] * c.scale
        }
        val tUs = micros(tNs)
        val storedNs = header.t0BootNs + tUs * 1000
        val buffer = buffers.getOrPut(streamId) { StreamBuffer(cols) }
        if (buffer.count == 0) buffer.firstNs = storedNs
        buffer.add(tUs, q, present)
        sampleCounts[streamId] = (sampleCounts[streamId] ?: 0L) + 1
        if (storedNs > lastTNs) {
            previousLastTNs = lastTNs
            lastTNs = storedNs
        }
        if (buffer.count >= RbrFormat.FLUSH_MAX_SAMPLES || storedNs - buffer.firstNs >= RbrFormat.FLUSH_INTERVAL_NS) flushStream(streamId)
        return Quantized(storedNs, out)
    }

    private fun micros(tNs: Long): Long = floorDiv(tNs - header.t0BootNs, 1000L)

    private fun floorDiv(a: Long, b: Long): Long {
        val q = a / b
        return if ((a % b != 0L) && ((a xor b) < 0)) q - 1 else q
    }

    private fun flushStream(id: Int) {
        val b = buffers[id] ?: return
        if (b.count == 0) return
        writeRecord(RbrFormat.RECORD_DATA, id, b.count, b.encode(), compress = true)
        buffers[id] = StreamBuffer(b.columns)
    }

    private fun flushEvents() {
        if (events.isEmpty()) return
        val payload = events.joinToString("\n", postfix = "\n").encodeToByteArray()
        writeRecord(RbrFormat.RECORD_EVENTS, RbrFormat.STREAM_EVENTS, events.size, payload, compress = true)
        events.clear()
        eventsFirstNs = Long.MIN_VALUE
    }

    private fun writeRecord(type: Int, streamId: Int, count: Int, raw: ByteArray, compress: Boolean) {
        val deflated = if (compress) deflateRaw(raw) else null
        val useDeflate = deflated != null && deflated.size < raw.size
        val stored = if (useDeflate) deflated!! else raw
        val b = ByteBuilder(RbrFormat.RECORD_HEADER_BYTES + stored.size)
        b.u8(type)
        b.u8(streamId)
        b.u8(if (useDeflate) RbrFormat.CODEC_DEFLATE else RbrFormat.CODEC_NONE)
        b.u8(0)
        b.u32(count.toLong())
        b.u32(raw.size.toLong())
        b.u32(stored.size.toLong())
        b.u32(Crc32.of(stored))
        b.bytes(stored)
        sink(b.toByteArray())
        recordCount++
    }

    /** Column-wise buffer of quantised values for one stream. */
    private class StreamBuffer(val columns: List<RbrColumn>) {
        var count = 0
        var firstNs = 0L
        private val values = Array(columns.size) { LongArray(64) }
        private val present = Array(columns.size) { BooleanArray(64) }

        fun add(tUs: Long, q: LongArray, has: BooleanArray) {
            if (count == values[0].size) {
                for (c in values.indices) {
                    values[c] = values[c].copyOf(count * 2)
                    present[c] = present[c].copyOf(count * 2)
                }
            }
            values[0][count] = tUs
            present[0][count] = true
            for (i in q.indices) {
                values[i + 1][count] = q[i]
                present[i + 1][count] = has[i]
            }
            count++
        }

        /** Column blocks in header order: [presence bitmap if nullable] + zigzag varint first value, then deltas. */
        fun encode(): ByteArray {
            val b = ByteBuilder(count * columns.size * 2 + 16)
            for ((c, col) in columns.withIndex()) {
                if (col.nullable) {
                    val bitmap = ByteArray((count + 7) / 8)
                    for (i in 0 until count) if (present[c][i]) bitmap[i / 8] = (bitmap[i / 8].toInt() or (1 shl (i % 8))).toByte()
                    b.bytes(bitmap)
                }
                var prev = 0L
                var first = true
                for (i in 0 until count) {
                    if (!present[c][i]) continue
                    val v = values[c][i]
                    b.zigzagVarint(if (first) v else v - prev)
                    prev = v
                    first = false
                }
            }
            return b.toByteArray()
        }
    }
}

private fun Double?.orNaN(): Double = this ?: Double.NaN
