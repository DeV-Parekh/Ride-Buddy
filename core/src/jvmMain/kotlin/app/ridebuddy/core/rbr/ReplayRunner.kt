package app.ridebuddy.core.rbr

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideResult
import java.io.File

/**
 * JVM replay of recorded rides (CONTRACTS §6.7): reads `.rbr` segment files and runs them through core exactly as
 * the device did (see [RbrWriter] for why the inputs are bit-identical). Used for golden-file regression tests, for
 * re-analysing recorded rides with a newer core, and by the Android engine for crash recovery. Segment files are
 * decoded one at a time ([RbrReplay.restoreStreaming]), so memory stays bounded on long rides.
 */
object ReplayRunner {
    fun readSegment(file: File): RbrSegment = RbrReader.read(file.readBytes())

    /** Replay the segment files of one ride (any order; they are sorted by `segmentIndex`). */
    fun replay(files: List<File>, config: RideConfig? = null): RideResult = restore(files, config).finish()

    /** Feed the segment files of one ride into a fresh processor without finishing it. */
    fun restore(files: List<File>, config: RideConfig? = null): RbrReplay.Restored {
        require(files.isNotEmpty()) { "no segments" }
        val headers = files.map(::readHeader)
        require(headers.map { it.rideId }.distinct().size == 1) { "segments belong to different rides" }
        val cfg = config ?: RbrReplay.configFor(headers.minBy { it.segmentIndex })
        return RbrReplay.restoreStreaming(files.map { f -> { readSegment(f) } }, cfg)
    }

    /** Decodes the header of a segment file (reads only the first bytes of the file). */
    fun readHeader(file: File): RbrHeader {
        val max = 16 + RbrFormat.MAX_HEADER_BYTES + 4
        val bytes = file.inputStream().use { input ->
            val buf = ByteArray(minOf(max.toLong(), file.length()).toInt())
            var n = 0
            while (n < buf.size) {
                val k = input.read(buf, n, buf.size - n)
                if (k < 0) break
                n += k
            }
            if (n == buf.size) buf else buf.copyOf(n)
        }
        return RbrReader.readHeaderOnly(bytes)
    }

    /** Replay every `*.rbr` file in [directory] as one ride. */
    fun replayDirectory(directory: File, config: RideConfig? = null): RideResult = replay(segmentFiles(directory), config)

    /** The `*.rbr` files of [directory]. */
    fun segmentFiles(directory: File): List<File> =
        directory.listFiles { f -> f.isFile && f.name.endsWith(".rbr") }?.toList().orEmpty()
}
