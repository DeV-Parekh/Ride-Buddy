package app.ridebuddy.engine.record

import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.rbr.RbrEnd
import app.ridebuddy.core.rbr.RbrFormat
import app.ridebuddy.core.rbr.RbrHeader
import app.ridebuddy.core.rbr.RbrWriter
import java.io.File

/**
 * One open `.rbr` segment: core's [RbrWriter] whose bytes go to the IO thread, plus the size and the END record of the
 * segment. [writer] returns every sample exactly as stored; the session feeds those to core (device = replay).
 */
class SegmentRecorder(val file: File, header: RbrHeader, private val io: IoWriter) {
    val index: Int = header.segmentIndex
    val t0BootNs: Long = header.t0BootNs

    /** Bytes written to the segment so far (header and records). */
    var bytes: Long = 0
        private set
    private var lastChunk: ByteArray? = null

    val writer: RbrWriter = RbrWriter(header) { chunk ->
        bytes += chunk.size
        lastChunk = chunk
        io.append(file, chunk)
    }

    var closed: Boolean = false
        private set

    /** [tNs] as the segment stores it (whole µs since `t0BootNs`, floored), i.e. the time a replay sees. */
    fun quantize(tNs: Long): Long = t0BootNs + Math.floorDiv(tNs - t0BootNs, 1000L) * 1000L

    /** Writes the streams whose data is ≥ 5 s old and `fsync`s (called once per second). */
    fun flushDue(nowNs: Long) {
        val before = bytes
        writer.flushDue(nowNs)
        if (bytes != before) io.sync(file)
    }

    /**
     * Flushes, writes the END record and closes the file. Returns the END record exactly as written (its `lastTNs`
     * is where a replay ends the ride).
     */
    fun close(endedAtUtcMs: Long, endReason: String, isLastSegment: Boolean): RbrEnd {
        check(!closed) { "segment already closed" }
        writer.close(endedAtUtcMs, endReason, isLastSegment)
        closed = true
        io.close(file)
        val chunk = lastChunk ?: error("END record missing")
        check(chunk[0].toInt() and 0xFF == RbrFormat.RECORD_END && chunk[2].toInt() == RbrFormat.CODEC_NONE) { "last record is not END" }
        val json = chunk.decodeToString(RbrFormat.RECORD_HEADER_BYTES, chunk.size)
        return RideJson.decodeFromString(RbrEnd.serializer(), json)
    }
}
