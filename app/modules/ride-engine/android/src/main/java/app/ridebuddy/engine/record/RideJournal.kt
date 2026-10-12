package app.ridebuddy.engine.record

import app.ridebuddy.core.RideConfig
import app.ridebuddy.core.WireJson
import app.ridebuddy.core.model.DeviceInfo
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.StartRideOptions
import app.ridebuddy.engine.logic.arr
import app.ridebuddy.engine.logic.bool
import app.ridebuddy.engine.logic.double
import app.ridebuddy.engine.logic.int
import app.ridebuddy.engine.logic.long
import app.ridebuddy.engine.logic.obj
import app.ridebuddy.engine.logic.str
import kotlinx.serialization.json.JsonObject

/** Lifecycle of a ride on disk. RECORDING/PAUSED without a live session = unfinished; STOPPED = closed, not yet analysed. */
enum class JournalState { RECORDING, PAUSED, STOPPED, FINALIZED }

/** One `.rbr` segment of a ride. */
data class SegmentInfo(
    val index: Int,
    val t0BootNs: Long,
    val createdAtUtcMs: Long,
    val closed: Boolean = false,
    val endReason: String? = null,
) {
    fun toJson(): JsonObject = J.obj(
        "index" to index, "t0BootNs" to t0BootNs, "createdAtUtcMs" to createdAtUtcMs, "closed" to closed, "endReason" to endReason,
    )

    companion object {
        fun fromJson(o: JsonObject) = SegmentInfo(
            index = o.int("index") ?: error("segment index"),
            t0BootNs = o.long("t0BootNs") ?: error("segment t0BootNs"),
            createdAtUtcMs = o.long("createdAtUtcMs") ?: 0L,
            closed = o.bool("closed") ?: false,
            endReason = o.str("endReason"),
        )
    }
}

/**
 * `ride.json` (PHASE2_PLAN §1.6): everything needed to continue, finalize or replay a ride after the process died —
 * the full [RideConfig] inputs, the segment list, pause state, restarts and a heartbeat. Written atomically.
 */
data class RideJournal(
    val rideId: String,
    val state: JournalState,
    val options: StartRideOptions,
    val startedAtUtcMs: Long,
    val startElapsedNs: Long,
    val bootToUtcOffsetNs: Long,
    val timezone: String,
    val device: DeviceInfo,
    /** `Settings.Global.BOOT_COUNT` at start; a different value later means the phone rebooted (CLOCK_BOOTTIME reset). */
    val bootCount: Int,
    val accelMaxRangeMps2: Double?,
    val gnssSpeedLagPriorS: Double?,
    val segments: List<SegmentInfo> = emptyList(),
    /** Boot time of the current user pause, null when not paused. */
    val pausedAtNs: Long? = null,
    val serviceRestarts: Int = 0,
    val lastAliveElapsedNs: Long = startElapsedNs,
    val lastAliveUtcMs: Long = startedAtUtcMs,
    /** Permission and power snapshot at start (for the debug bundle). */
    val startSnapshot: JsonObject = JsonObject(emptyMap()),
    /** Set when a restart could not resume (e.g. `RESTART_NOT_ALLOWED`). */
    val interruptedReason: String? = null,
    val finishedAtUtcMs: Long? = null,
    val resultAcked: Boolean = false,
) {
    val selfTest: Boolean get() = options.selfTest

    /** True while no result exists and the ride is not closed: a session owns it, or it is unfinished. */
    val isOpen: Boolean get() = state == JournalState.RECORDING || state == JournalState.PAUSED

    /** The core configuration the device used; a replay with it reproduces the device's result. */
    fun rideConfig(): RideConfig = RideConfig(
        rideId = rideId,
        bootToUtcOffsetNs = bootToUtcOffsetNs,
        timezone = timezone,
        device = device,
        bikeId = options.bikeId,
        declaredPlacement = options.declaredPlacement,
        accelMaxRangeMps2 = accelMaxRangeMps2?.takeIf { it.isFinite() && it > 0 },
        mountIsHandlebar = options.mountIsHandlebar,
        baseline = options.baselineProfileJson?.let { json ->
            try {
                WireJson.decodeProfile(json)
            } catch (e: Exception) {
                null // an unreadable baseline only loses `vsBaseline`; never block a ride on it
            }
        },
        gnssSpeedLagPriorS = gnssSpeedLagPriorS?.takeIf { it.isFinite() && it in 0.0..1.5 },
        bike = options.bike,
    )

    fun toJson(): JsonObject = J.obj(
        "journalVersion" to 1,
        "rideId" to rideId,
        "state" to state.name,
        "options" to options.toJson(),
        "startedAtUtcMs" to startedAtUtcMs,
        "startElapsedNs" to startElapsedNs,
        "bootToUtcOffsetNs" to bootToUtcOffsetNs,
        "timezone" to timezone,
        "device" to J.obj(
            "manufacturer" to device.manufacturer, "model" to device.model, "osName" to device.osName, "osVersion" to device.osVersion,
            "appVersion" to device.appVersion, "engineVersion" to device.engineVersion, "coreVersion" to device.coreVersion,
        ),
        "bootCount" to bootCount,
        "accelMaxRangeMps2" to accelMaxRangeMps2,
        "gnssSpeedLagPriorS" to gnssSpeedLagPriorS,
        "segments" to segments.map { it.toJson() },
        "pausedAtNs" to pausedAtNs,
        "serviceRestarts" to serviceRestarts,
        "lastAliveElapsedNs" to lastAliveElapsedNs,
        "lastAliveUtcMs" to lastAliveUtcMs,
        "startSnapshot" to startSnapshot,
        "interruptedReason" to interruptedReason,
        "finishedAtUtcMs" to finishedAtUtcMs,
        "resultAcked" to resultAcked,
    )

    fun encode(): ByteArray = toJson().toString().encodeToByteArray()

    fun withSegment(s: SegmentInfo): RideJournal = copy(segments = segments.filter { it.index != s.index } + s)

    fun closeSegment(index: Int, endReason: String): RideJournal =
        copy(segments = segments.map { if (it.index == index) it.copy(closed = true, endReason = endReason) else it })

    companion object {
        /** Decodes `ride.json`; throws for a file that is not a journal. */
        fun decode(bytes: ByteArray): RideJournal = fromJson(J.parseObject(bytes.decodeToString()))

        fun fromJson(o: JsonObject): RideJournal {
            val d = o.obj("device") ?: error("journal device")
            val startElapsed = o.long("startElapsedNs") ?: error("journal startElapsedNs")
            val startedAt = o.long("startedAtUtcMs") ?: error("journal startedAtUtcMs")
            return RideJournal(
                rideId = o.str("rideId") ?: error("journal rideId"),
                state = JournalState.valueOf(o.str("state") ?: error("journal state")),
                options = StartRideOptions.fromJson(o.obj("options") ?: error("journal options")),
                startedAtUtcMs = startedAt,
                startElapsedNs = startElapsed,
                bootToUtcOffsetNs = o.long("bootToUtcOffsetNs") ?: error("journal bootToUtcOffsetNs"),
                timezone = o.str("timezone") ?: "Asia/Kolkata",
                device = DeviceInfo(
                    d.str("manufacturer") ?: "unknown", d.str("model") ?: "unknown", d.str("osName") ?: "android",
                    d.str("osVersion") ?: "unknown", d.str("appVersion") ?: "unknown", d.str("engineVersion") ?: "unknown",
                    d.str("coreVersion") ?: "unknown",
                ),
                bootCount = o.int("bootCount") ?: -1,
                accelMaxRangeMps2 = o.double("accelMaxRangeMps2"),
                gnssSpeedLagPriorS = o.double("gnssSpeedLagPriorS"),
                segments = o.arr("segments")?.map { SegmentInfo.fromJson(it as JsonObject) }?.sortedBy { it.index } ?: emptyList(),
                pausedAtNs = o.long("pausedAtNs"),
                serviceRestarts = o.int("serviceRestarts") ?: 0,
                lastAliveElapsedNs = o.long("lastAliveElapsedNs") ?: startElapsed,
                lastAliveUtcMs = o.long("lastAliveUtcMs") ?: startedAt,
                startSnapshot = o.obj("startSnapshot") ?: JsonObject(emptyMap()),
                interruptedReason = o.str("interruptedReason"),
                finishedAtUtcMs = o.long("finishedAtUtcMs"),
                resultAcked = o.bool("resultAcked") ?: false,
            )
        }
    }
}
