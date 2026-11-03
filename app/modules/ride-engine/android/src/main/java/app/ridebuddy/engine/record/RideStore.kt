package app.ridebuddy.engine.record

import app.ridebuddy.core.rbr.RbrReader
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.StorageBudget
import app.ridebuddy.engine.logic.Uuid7
import kotlinx.serialization.json.JsonObject
import java.io.File

/**
 * The engine's ride folders (`<root>/rides/<rideId>/`): `ride.json` (journal), `NNNN.rbr` segments, `result.json`,
 * `result.acked`, `reanalysis.json` and `engine.log`. Both processes use it: the `:engine` service writes, the UI
 * process reads results and lists directly from the files (research R5). Ride ids are validated so no path can escape.
 */
class RideStore(val root: File) {
    val ridesDir: File = File(root, "rides")

    fun rideDir(rideId: String): File {
        require(Uuid7.isValid(rideId)) { "invalid ride id" }
        return File(ridesDir, rideId)
    }

    /**
     * `NNNN.rbr` with ASCII digits whatever the phone's language: `"%04d".format` uses the default locale, which writes
     * Devanagari/Bengali/Arabic digits on Marathi, Bengali, Nepali, Arabic or Persian phones, and [segmentFiles] (ASCII
     * `[0-9]`) would then find no segment (no recovery, replay, export or retention).
     */
    fun segmentFile(rideId: String, index: Int): File = File(rideDir(rideId), segmentName(index))
    fun journalFile(rideId: String): File = File(rideDir(rideId), "ride.json")
    fun resultFile(rideId: String): File = File(rideDir(rideId), "result.json")
    fun ackFile(rideId: String): File = File(rideDir(rideId), "result.acked")
    fun reanalysisFile(rideId: String): File = File(rideDir(rideId), "reanalysis.json")
    fun logFile(rideId: String): File = File(rideDir(rideId), "engine.log")

    /** The ride's segment files in index order. */
    fun segmentFiles(rideId: String): List<File> =
        rideDir(rideId).listFiles { f -> f.isFile && SEGMENT_NAME.matches(f.name) }?.sortedBy { it.name }.orEmpty()

    fun rideIds(): List<String> =
        ridesDir.listFiles { f -> f.isDirectory && Uuid7.isValid(f.name) }?.map { it.name }?.sorted().orEmpty()

    /** The ride's journal, or null when missing or unreadable. */
    fun readJournal(rideId: String): RideJournal? {
        val f = journalFile(rideId)
        if (!f.isFile) return null
        return try {
            RideJournal.decode(f.readBytes())
        } catch (e: Exception) {
            null
        }
    }

    fun journals(): List<RideJournal> = rideIds().mapNotNull(::readJournal)

    /** Writes the journal now (atomic, synced). */
    fun writeJournal(j: RideJournal) = AtomicFile.write(journalFile(j.rideId), j.encode())

    /** Hands the journal to the IO thread (atomic write, ordered after the segment bytes already queued). */
    fun writeJournal(j: RideJournal, io: IoWriter) = io.writeAtomic(journalFile(j.rideId), j.encode())

    fun readResult(rideId: String): String? = AtomicFile.readText(resultFile(rideId))

    fun writeResult(rideId: String, json: String) = AtomicFile.writeText(resultFile(rideId), json)

    fun isAcked(rideId: String): Boolean = ackFile(rideId).isFile

    /** Marks the result as committed by the app (the outbox hand-over is then done). */
    fun acknowledge(rideId: String) {
        if (!resultFile(rideId).isFile) throw NoSuchElementException("no result for $rideId")
        AtomicFile.writeText(ackFile(rideId), "")
        readJournal(rideId)?.let { if (!it.resultAcked) writeJournal(it.copy(resultAcked = true)) }
    }

    /** Ride ids with a `result.json` that the app has not acknowledged yet, oldest first. */
    fun pendingResults(): List<String> = rideIds().filter { resultFile(it).isFile && !isAcked(it) }

    fun deleteRide(rideId: String): Boolean {
        val dir = rideDir(rideId)
        return !dir.exists() || dir.deleteRecursively()
    }

    fun rideBytes(rideId: String): Long = rideDir(rideId).listFiles()?.sumOf { it.length() } ?: 0L

    fun rawBytes(rideId: String): Long = segmentFiles(rideId).sumOf { it.length() }

    fun totalRawBytes(): Long = rideIds().sumOf(::rawBytes)

    /** `RawRideInfo` (PHASE2_PLAN §1.2) for every ride folder with a journal. */
    fun rawRideInfos(): List<JsonObject> = journals().map { j ->
        val files = segmentFiles(j.rideId)
        J.obj(
            "rideId" to j.rideId,
            "startedAtUtcMs" to j.startedAtUtcMs,
            "totalBytes" to files.sumOf { it.length() },
            "finalized" to (j.state == JournalState.FINALIZED),
            "segments" to files.map { f ->
                val index = f.name.substring(0, 4).toInt()
                val info = j.segments.firstOrNull { it.index == index }
                J.obj("index" to index, "sizeBytes" to f.length(), "closed" to (info?.closed ?: false), "endReason" to info?.endReason)
            },
        )
    }

    /**
     * Deletes the oldest finalized and acknowledged raw rides until the raw total is ≤ [maxBytes] (PHASE2_PLAN §1.6
     * retention). [activeRideId] is never touched. Returns the deleted ids.
     */
    fun applyRetention(maxBytes: Long, activeRideId: String?): List<String> {
        val rides = journals().map { j ->
            StorageBudget.RawRide(
                j.rideId, j.startedAtUtcMs, rawBytes(j.rideId),
                deletable = j.rideId != activeRideId && j.state == JournalState.FINALIZED && isAcked(j.rideId),
            )
        }
        val victims = StorageBudget.toDelete(rides, maxBytes)
        for (id in victims) segmentFiles(id).forEach { it.delete() }
        return victims
    }

    /** Appends one JSONL line to the ride's `engine.log` (best effort; capped at 2 MB). */
    fun appendLog(rideId: String, line: String) {
        try {
            val f = logFile(rideId)
            if (f.length() > MAX_LOG_BYTES) return
            f.parentFile?.mkdirs()
            f.appendText(line + "\n")
        } catch (e: Exception) {
            // diagnostics only
        }
    }

    /** True when the last segment of the ride ends without an END record or was cut mid-record. */
    fun lastSegmentOpen(rideId: String): Boolean {
        val last = segmentFiles(rideId).lastOrNull() ?: return false
        return try {
            val seg = RbrReader.read(last.readBytes())
            seg.end == null || seg.truncated
        } catch (e: Exception) {
            true
        }
    }

    companion object {
        private val SEGMENT_NAME = Regex("^[0-9]{4}\\.rbr$")

        fun segmentName(index: Int): String = String.format(java.util.Locale.ROOT, "%04d.rbr", index)
        private const val MAX_LOG_BYTES = 2L * 1024 * 1024
    }
}
