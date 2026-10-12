package app.ridebuddy.engine.record

import app.ridebuddy.engine.logic.FeatureFlags
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.StorageBudget
import app.ridebuddy.engine.logic.double
import app.ridebuddy.engine.logic.long
import app.ridebuddy.engine.logic.obj
import java.io.File

/**
 * Engine-wide files under `<filesDir>/ridebuddy/engine/` (README "Files on the phone"):
 * - `app-settings.json`: written by the UI process (raw retention, feature flags), read by the service;
 * - `device-prior.json`: the GNSS speed lag of the last good ride on this phone (`RideConfig.gnssSpeedLagPriorS`);
 * - `diagnostics.log`: the engine lifecycle log (JSONL, last lines shown by `getDiagnostics`).
 * Small JSON files are written atomically; no SharedPreferences across processes (research R5).
 */
class EngineFiles(val root: File) {
    val dir: File = File(root, "engine")
    private val settingsFile = File(dir, "app-settings.json")
    private val priorFile = File(dir, "device-prior.json")
    val diagnosticsFile: File = File(dir, "diagnostics.log")

    data class AppSettings(val maxRawBytes: Long = StorageBudget.DEFAULT_MAX_RAW_BYTES, val flags: FeatureFlags = FeatureFlags())

    fun readSettings(): AppSettings {
        val o = AtomicFile.readText(settingsFile)?.let { runCatching { J.parseObject(it) }.getOrNull() } ?: return AppSettings()
        return AppSettings(
            maxRawBytes = (o.long("maxRawBytes") ?: StorageBudget.DEFAULT_MAX_RAW_BYTES).coerceAtLeast(StorageBudget.MIN_MAX_RAW_BYTES),
            flags = FeatureFlags.fromJson(o.obj("featureFlags")),
        )
    }

    fun writeSettings(s: AppSettings) =
        AtomicFile.writeText(settingsFile, J.obj("maxRawBytes" to s.maxRawBytes, "featureFlags" to s.flags.toJson()).toString())

    /** The GNSS speed lag prior (s) for the next ride, or null. */
    fun readGnssLagPrior(): Double? =
        AtomicFile.readText(priorFile)?.let { runCatching { J.parseObject(it) }.getOrNull() }?.double("gnssSpeedLagS")?.takeIf { it in 0.0..1.5 && it > 0 }

    /** Keeps the lag of a finished ride as the next ride's prior (only real rides with an estimate). */
    fun writeGnssLagPrior(lagS: Double, rideId: String) {
        if (!lagS.isFinite() || lagS <= 0 || lagS > 1.5) return
        AtomicFile.writeText(priorFile, J.obj("gnssSpeedLagS" to lagS, "fromRideId" to rideId).toString())
    }

    /** Appends one diagnostics line; keeps the file below ~1 MB by dropping its older half. */
    @Synchronized
    fun appendDiagnostic(line: String) {
        try {
            dir.mkdirs()
            if (diagnosticsFile.length() > MAX_DIAGNOSTICS_BYTES) {
                val lines = diagnosticsFile.readLines()
                AtomicFile.writeText(diagnosticsFile, lines.drop(lines.size / 2).joinToString("\n", postfix = "\n"))
            }
            diagnosticsFile.appendText(line + "\n")
        } catch (e: Exception) {
            // diagnostics only
        }
    }

    /** The last [max] diagnostics lines. */
    fun lastDiagnostics(max: Int = 500): List<String> = try {
        if (diagnosticsFile.isFile) diagnosticsFile.readLines().filter { it.isNotBlank() }.takeLast(max) else emptyList()
    } catch (e: Exception) {
        emptyList()
    }

    /** True once the user turned on [FeatureFlags.obdBikeHealth] (the OBD calls reject `FEATURE_DISABLED` otherwise). */
    fun obdEnabled(): Boolean = readSettings().flags.obdBikeHealth

    companion object {
        private const val MAX_DIAGNOSTICS_BYTES = 1L * 1024 * 1024

        /** One JSONL diagnostics line. */
        fun line(utcMs: Long, process: String, event: String, rideId: String?, fields: Map<String, Any?>): String =
            J.obj(mapOf("t" to utcMs, "p" to process, "event" to event, "rideId" to rideId) + fields).toString()
    }
}

