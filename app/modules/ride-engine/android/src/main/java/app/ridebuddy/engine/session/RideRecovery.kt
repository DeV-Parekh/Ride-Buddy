package app.ridebuddy.engine.session

import app.ridebuddy.core.RideResult
import app.ridebuddy.core.WireJson
import app.ridebuddy.core.rbr.RbrReplay
import app.ridebuddy.core.rbr.ReplayRunner
import app.ridebuddy.engine.logic.BikeOverride
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.record.JournalState
import app.ridebuddy.engine.record.RideJournal
import app.ridebuddy.engine.record.RideStore
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File

/**
 * Turning recordings into results (PHASE2_PLAN §1.6, D7): finishing a stopped ride, rebuilding a processor from disk
 * after a kill (streaming replay, research R1), finalizing an unfinished ride, re-analysing with a new core, and the
 * `UnfinishedRide` description.
 */
object RideRecovery {
    class Finished(val rideId: String, val result: RideResult, val json: String)

    /** The engine's `RideResult` envelope: `WireJson.encodeRideResult` plus `selfTest` (PHASE2_PLAN §1.9). */
    fun envelope(result: RideResult, selfTest: Boolean): String {
        val o = J.parseObject(WireJson.encodeRideResult(result))
        return JsonObject(LinkedHashMap(o).apply { put("selfTest", JsonPrimitive(selfTest)) }).toString()
    }

    /** Runs core's post-ride analysis, writes `result.json` atomically and marks the journal FINALIZED. */
    fun finish(stopped: StoppedRide, store: RideStore, utcMs: () -> Long): Finished {
        val result = stopped.processor.finish(stopped.endTNs, stopped.segmentCount)
        return persist(stopped.journal, result, store, utcMs)
    }

    /**
     * A fresh processor fed with the ride's segments whose index is below [beforeIndex] (all by default), not finished.
     * Unreadable or empty segment files are skipped (a kill right after a rollover can leave a file without a header).
     */
    fun restore(store: RideStore, journal: RideJournal, beforeIndex: Int = Int.MAX_VALUE): RbrReplay.Restored {
        val files = readableSegments(store, journal.rideId).filter { it.name.substring(0, 4).toInt() < beforeIndex }
        return RbrReplay.restoreStreaming(files.map { f -> { ReplayRunner.readSegment(f) } }, journal.rideConfig())
    }

    /** Finalizes an unfinished (or stopped but not analysed) ride from what is on disk. */
    fun finalizeFromDisk(store: RideStore, journal: RideJournal, utcMs: () -> Long): Finished {
        val result = restore(store, journal).finish()
        return persist(journal, result, store, utcMs)
    }

    /**
     * Replays the raw ride with the current core and [baselineProfileJson] (null = none, PHASE2_PLAN §1.9). Writes
     * `reanalysis.json` (the UI process reads it; research R5) and returns the envelope. `result.json` is unchanged.
     *
     * [bike] (engine.md §14): null keeps the journal's bike; otherwise its `bikeId` and geometry replace the journal's
     * for this replay, and after a successful replay the journal keeps them, so a later plain re-analysis and the debug
     * bundle describe the bike the ride now belongs to. A failed replay leaves the journal unchanged.
     */
    fun reanalyze(store: RideStore, journal: RideJournal, baselineProfileJson: String?, bike: BikeOverride? = null): String {
        val withBike = if (bike == null) journal else journal.copy(options = journal.options.copy(bikeId = bike.bikeId, bike = bike.bike))
        val j = withBike.copy(options = withBike.options.copy(baselineProfileJson = baselineProfileJson))
        if (readableSegments(store, j.rideId).isEmpty()) throw NoSuchElementException("no raw data for ${j.rideId}")
        val json = envelope(restore(store, j).finish(), j.selfTest)
        store.writeResultFile(store.reanalysisFile(j.rideId), json)
        // The baseline is not persisted: it is the rider's profile at re-analysis time, not a property of the ride.
        if (bike != null && withBike != journal) store.writeJournal(withBike)
        return json
    }

    /**
     * `UnfinishedRide` (PHASE2_PLAN §1.2). A ride can be resumed only on the same boot (CLOCK_BOOTTIME continuity) and
     * within 30 minutes of its last heartbeat.
     */
    fun unfinished(journal: RideJournal, store: RideStore, currentBootCount: Int, nowUtcMs: Long): JsonObject {
        val sameBoot = currentBootCount >= 0 && journal.bootCount == currentBootCount
        val fresh = nowUtcMs - journal.lastAliveUtcMs in 0 until RESUME_WINDOW_MS
        val reason = when {
            !sameBoot -> "REBOOTED"
            journal.interruptedReason == "RESTART_NOT_ALLOWED" -> "RESTART_NOT_ALLOWED"
            journal.interruptedReason != null || journal.state == JournalState.STOPPED -> "UNKNOWN"
            else -> "PROCESS_DIED"
        }
        val recordedNs = if (sameBoot) journal.lastAliveElapsedNs - journal.startElapsedNs else (journal.lastAliveUtcMs - journal.startedAtUtcMs) * 1_000_000L
        return J.obj(
            "rideId" to journal.rideId,
            "startedAtUtcMs" to journal.startedAtUtcMs,
            "lastSampleUtcMs" to journal.lastAliveUtcMs,
            "recordedS" to Math.round(recordedNs.coerceAtLeast(0) / 1e8) / 10.0,
            "segmentCount" to store.segmentFiles(journal.rideId).size,
            "totalBytes" to store.rawBytes(journal.rideId),
            "canResume" to (sameBoot && fresh && journal.isOpen),
            "reason" to reason,
        )
    }

    const val RESUME_WINDOW_MS = 30L * 60 * 1000

    private fun persist(journal: RideJournal, result: RideResult, store: RideStore, utcMs: () -> Long): Finished {
        val json = envelope(result, journal.selfTest)
        store.writeResult(journal.rideId, json)
        store.writeJournal(journal.copy(state = JournalState.FINALIZED, finishedAtUtcMs = utcMs(), pausedAtNs = null))
        return Finished(journal.rideId, result, json)
    }

    private fun readableSegments(store: RideStore, rideId: String): List<File> = store.segmentFiles(rideId).filter { f ->
        f.length() > 0 && try {
            ReplayRunner.readHeader(f).rideId == rideId
        } catch (e: Exception) {
            false
        }
    }
}

private fun RideStore.writeResultFile(file: File, json: String) = app.ridebuddy.engine.record.AtomicFile.writeText(file, json)
