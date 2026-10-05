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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull

/** One decoded segment. [truncated] = a truncated or corrupt record ended reading early (earlier data is kept). */
class RbrSegment(
    val header: RbrHeader,
    val accel: List<AccelSample>,
    val gyro: List<GyroSample>,
    val mag: List<MagSample>,
    val gnss: List<GnssFix>,
    val baro: List<BaroSample>,
    val attitude: List<AttitudeSample>,
    val obd: List<ObdSample>,
    /** Event lines in file order, each with `t` in µs since `t0BootNs` and `type`. */
    val events: List<JsonObject>,
    /** The END record, or null after an abnormal termination (still valid data, CONTRACTS §6.3). */
    val end: RbrEnd?,
    val truncated: Boolean,
    /** Stream ids present in the file that this reader does not know (skipped, CONTRACTS §6.6). */
    val skippedStreamIds: Set<Int>,
) {
    /** Boot-clock time of an event (its `t` field). */
    fun eventTNs(e: JsonObject): Long = header.t0BootNs + ((e["t"] as? JsonPrimitive)?.longOrNull ?: 0L) * 1000

    /** The event's `type`, or null. */
    fun eventType(e: JsonObject): String? = (e["type"] as? JsonPrimitive)?.contentOrNull
}

/**
 * Reads `.rbr` segments (CONTRACTS §6). Columns are decoded from the header's stream table (authoritative), so
 * columns added in a later minor version are ignored and unknown streams are skipped. A truncated record or a CRC
 * mismatch ends reading with [RbrSegment.truncated] = true, keeping everything before it.
 */
object RbrReader {
    fun read(bytes: ByteArray): RbrSegment {
        val c = ByteCursor(bytes)
        val header = readHeader(bytes, c)
        val specs = header.streams.associateBy { it.id }
        val accel = ArrayList<AccelSample>()
        val gyro = ArrayList<GyroSample>()
        val mag = ArrayList<MagSample>()
        val gnss = ArrayList<GnssFix>()
        val baro = ArrayList<BaroSample>()
        val attitude = ArrayList<AttitudeSample>()
        val obd = ArrayList<ObdSample>()
        val events = ArrayList<JsonObject>()
        val skipped = LinkedHashSet<Int>()
        var end: RbrEnd? = null
        var truncated = false

        while (c.remaining > 0) {
            if (c.remaining < RbrFormat.RECORD_HEADER_BYTES) {
                truncated = true
                break
            }
            val type = c.u8()
            val streamId = c.u8()
            val codec = c.u8()
            c.u8() // reserved
            val count = c.u32()
            val rawLen = c.u32()
            val storedLen = c.u32()
            val crc = c.u32()
            if (storedLen > c.remaining || !plausibleHeader(codec, count, rawLen, storedLen)) {
                truncated = true
                break
            }
            val stored = c.bytes(storedLen.toInt())
            if (Crc32.of(stored) != crc) {
                truncated = true
                break
            }
            val raw = try {
                when (codec) {
                    RbrFormat.CODEC_NONE -> stored
                    RbrFormat.CODEC_DEFLATE -> inflateRaw(stored, rawLen.toInt())
                    else -> null
                }
            } catch (e: IllegalStateException) {
                truncated = true
                break
            }
            if (raw == null) {
                // Unknown codec: the record cannot be decoded; skip it like an unknown stream.
                skipped.add(streamId)
                continue
            }
            try {
                when (type) {
                    RbrFormat.RECORD_DATA -> {
                        val spec = specs[streamId]
                        if (spec == null || spec.name !in KNOWN_STREAMS) {
                            skipped.add(streamId)
                            continue
                        }
                        val cols = decodeColumns(raw, spec, count.toInt())
                        when (spec.name) {
                            "accel" -> cols.forEachRow { t, v -> accel.add(AccelSample(header.t0BootNs + t, v("x"), v("y"), v("z"))) }
                            "gyro" -> cols.forEachRow { t, v -> gyro.add(GyroSample(header.t0BootNs + t, v("x"), v("y"), v("z"))) }
                            "mag" -> cols.forEachRow { t, v -> mag.add(MagSample(header.t0BootNs + t, v("x"), v("y"), v("z"))) }
                            "baro" -> cols.forEachRow { t, v -> baro.add(BaroSample(header.t0BootNs + t, v("pressurePa"))) }
                            "attitude" -> cols.forEachRow { t, v ->
                                attitude.add(AttitudeSample(header.t0BootNs + t, v("qw"), v("qx"), v("qy"), v("qz")))
                            }
                            "obd" -> cols.forEachRow { t, v ->
                                ObdSignal.fromId(v("signal").toInt())?.let { obd.add(ObdSample(header.t0BootNs + t, it, v("value"))) }
                            }
                            "gnss" -> cols.forEachRow { t, v ->
                                fun opt(name: String) = v(name).takeIf { !it.isNaN() }
                                gnss.add(
                                    GnssFix(
                                        tNs = header.t0BootNs + t, utcMs = v("utcMs").toLong(), lat = v("lat"), lon = v("lon"),
                                        altEllM = opt("altEllM"), altMslM = opt("altMslM"), hAccM = opt("hAccM"), vAccM = opt("vAccM"),
                                        speedMps = opt("speedMps"), speedAccMps = opt("speedAccMps"), courseRad = opt("courseRad"),
                                        courseAccRad = opt("courseAccRad"), satellitesUsed = opt("satellitesUsed")?.toInt(),
                                        isMock = (opt("flags")?.toLong() ?: 0L) and 1L != 0L,
                                    ),
                                )
                            }
                        }
                    }
                    RbrFormat.RECORD_EVENTS -> raw.decodeToString().lineSequence().filter { it.isNotBlank() }.forEach {
                        events.add(Json.parseToJsonElement(it).jsonObject)
                    }
                    RbrFormat.RECORD_END -> {
                        end = RideJson.decodeFromString(RbrEnd.serializer(), raw.decodeToString())
                        break
                    }
                    else -> skipped.add(streamId)
                }
            } catch (e: IndexOutOfBoundsException) {
                truncated = true
                break
            } catch (e: IllegalArgumentException) {
                // Malformed JSON or payload that does not match its declared columns: corrupt, stop here.
                truncated = true
                break
            }
        }
        return RbrSegment(header, accel, gyro, mag, gnss, baro, attitude, obd, events, end, truncated, skipped)
    }

    /**
     * Decodes only the header. [bytes] may be just the start of the file (at most 16 + [RbrFormat.MAX_HEADER_BYTES] + 4
     * bytes are needed).
     */
    fun readHeaderOnly(bytes: ByteArray): RbrHeader = readHeader(bytes, ByteCursor(bytes))

    private val KNOWN_STREAMS = setOf("accel", "gyro", "mag", "gnss", "baro", "attitude", "obd")

    /** Record-header sanity before allocating anything (see [RbrFormat.MAX_RECORD_RAW_BYTES]). */
    private fun plausibleHeader(codec: Int, count: Long, rawLen: Long, storedLen: Long): Boolean {
        if (count > RbrFormat.MAX_RECORD_COUNT || rawLen > RbrFormat.MAX_RECORD_RAW_BYTES) return false
        return when (codec) {
            RbrFormat.CODEC_NONE -> rawLen == storedLen
            RbrFormat.CODEC_DEFLATE -> rawLen <= storedLen * RbrFormat.MAX_DEFLATE_RATIO + 1024
            else -> true // unknown codec: the record is skipped without decoding
        }
    }

    private fun readHeader(bytes: ByteArray, c: ByteCursor): RbrHeader {
        try {
            val magic = c.bytes(RbrFormat.MAGIC.size)
            if (!magic.contentEquals(RbrFormat.MAGIC)) throw RbrFormatException("not an .rbr file (bad magic)")
            val major = c.u16()
            c.u16() // minor: any 1.x is readable (CONTRACTS §6.6)
            if (major != RbrFormat.FORMAT_MAJOR) throw RbrFormatException("unsupported .rbr major version $major")
            val len = c.u32()
            if (len > RbrFormat.MAX_HEADER_BYTES) throw RbrFormatException("header length $len exceeds the limit")
            val json = c.bytes(len.toInt())
            val headerEnd = c.pos
            val crc = c.u32()
            if (Crc32.of(bytes, 0, headerEnd) != crc) throw RbrFormatException("header CRC mismatch")
            return RideJson.decodeFromString(RbrHeader.serializer(), json.decodeToString())
        } catch (e: IndexOutOfBoundsException) {
            throw RbrFormatException("file shorter than its header")
        }
    }

    /** Decoded column blocks of one DATA record: integer values and presence per column. */
    private class Columns(val spec: RbrStream, val count: Int, val q: Array<LongArray>, val present: Array<BooleanArray>) {
        private val index = spec.columns.withIndex().associate { it.value.name to it.index }

        /** Calls [row] with t (µs) and a lookup of the physical value by column name (NaN = absent). */
        inline fun forEachRow(row: (Long, (String) -> Double) -> Unit) {
            val tCol = index["t"] ?: throw IllegalArgumentException("stream ${spec.name} has no t column")
            for (i in 0 until count) {
                row(q[tCol][i] * 1000) { name ->
                    val c = index[name]
                    if (c == null || !present[c][i]) Double.NaN else q[c][i] * spec.columns[c].scale
                }
            }
        }
    }

    private fun decodeColumns(raw: ByteArray, spec: RbrStream, count: Int): Columns {
        // Every present value takes at least one varint byte and every nullable column a presence bitmap, so a
        // count the payload cannot hold is corrupt — checked before the column arrays are allocated.
        val required = spec.columns.sumOf { if (it.nullable) (count + 7L) / 8 else count.toLong() }
        if (required > raw.size) throw IllegalArgumentException("stream ${spec.name}: $count rows cannot fit in ${raw.size} bytes")
        val c = ByteCursor(raw)
        val q = Array(spec.columns.size) { LongArray(count) }
        val present = Array(spec.columns.size) { BooleanArray(count) { true } }
        for ((k, col) in spec.columns.withIndex()) {
            if (col.nullable) {
                val bitmap = c.bytes((count + 7) / 8)
                for (i in 0 until count) present[k][i] = (bitmap[i / 8].toInt() shr (i % 8)) and 1 == 1
            }
            var prev = 0L
            var first = true
            for (i in 0 until count) {
                if (!present[k][i]) continue
                val d = c.zigzagVarint()
                val v = if (first) d else prev + d
                q[k][i] = v
                prev = v
                first = false
            }
        }
        if (c.remaining != 0) throw IllegalArgumentException("stream ${spec.name}: ${c.remaining} bytes left after the declared columns")
        return Columns(spec, count, q, present)
    }
}
