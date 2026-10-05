package app.ridebuddy.engine.verify

import app.ridebuddy.core.rbr.ReplayRunner
import app.ridebuddy.engine.record.RideJournal
import app.ridebuddy.engine.session.RideRecovery
import java.io.File
import kotlin.system.exitProcess

/**
 * `gradle replay -Pdir=<ride folder>`: the developer's check of a debug bundle (PHASE2_PLAN §5.3). Uses the bundle's
 * `ride.json` config when present (else the segment header), replays the segments with the current core and prints the
 * RideResult envelope. With `result.json` next to the segments it also reports whether the replay equals the phone's
 * result (summary, corners and style compared as JSON).
 */
fun main(args: Array<String>) {
    val dir = args.firstOrNull()?.takeIf { it.isNotBlank() }?.let(::File)
    if (dir == null || !dir.isDirectory) {
        System.err.println("usage: gradle replay -Pdir=<folder with NNNN.rbr [ride.json] [result.json]>")
        exitProcess(2)
    }
    val segDir = File(dir, "segments").takeIf { it.isDirectory } ?: dir
    val files = ReplayRunner.segmentFiles(segDir)
    if (files.isEmpty()) {
        System.err.println("no .rbr files in $segDir")
        exitProcess(2)
    }
    val journal = File(dir, "ride.json").takeIf { it.isFile }?.let { RideJournal.decode(it.readBytes()) }
    val t0 = System.nanoTime()
    val result = ReplayRunner.restore(files, journal?.rideConfig()).finish()
    val ms = (System.nanoTime() - t0) / 1_000_000
    val json = RideRecovery.envelope(result, journal?.options?.selfTest ?: false)
    println(json)
    System.err.println("replayed ${files.size} segment(s) in $ms ms; corners=${result.corners.size}; elapsedS=${result.summary.durations.elapsedS}")
    val phone = File(dir, "result.json").takeIf { it.isFile }?.readText()
    if (phone != null) {
        val same = sameContract(phone, json)
        System.err.println(if (same) "MATCH: replay equals the phone's result.json" else "DIFFERENT: replay differs from the phone's result.json")
        if (!same) exitProcess(1)
    }
}

private fun sameContract(a: String, b: String): Boolean {
    val pa = kotlinx.serialization.json.Json.parseToJsonElement(a) as kotlinx.serialization.json.JsonObject
    val pb = kotlinx.serialization.json.Json.parseToJsonElement(b) as kotlinx.serialization.json.JsonObject
    return listOf("summary", "corners", "style").all { pa[it] == pb[it] }
}
