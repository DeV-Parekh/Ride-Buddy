package app.ridebuddy.core.rbr

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.RideResult
import java.io.File

/**
 * JVM replay of recorded rides (CONTRACTS §6.7): reads `.rbr` segment files and runs them through core exactly as
 * the device did (see [RbrWriter] for why the inputs are bit-identical). Used for golden-file regression tests and
 * for re-analysing the founder's recorded rides with a newer core.
 */
object ReplayRunner {
    fun readSegment(file: File): RbrSegment = RbrReader.read(file.readBytes())

    /** Replay the segment files of one ride (any order; they are sorted by `segmentIndex`). */
    fun replay(files: List<File>, config: RideConfig? = null): RideResult {
        val segments = files.map(::readSegment)
        require(segments.isNotEmpty()) { "no segments" }
        require(segments.map { it.header.rideId }.distinct().size == 1) { "segments belong to different rides" }
        return RbrReplay.replay(segments, config ?: RbrReplay.configFor(segments))
    }

    /** Replay every `*.rbr` file in [directory] as one ride. */
    fun replayDirectory(directory: File, config: RideConfig? = null): RideResult =
        replay(directory.listFiles { f -> f.isFile && f.name.endsWith(".rbr") }?.toList().orEmpty(), config)
}
