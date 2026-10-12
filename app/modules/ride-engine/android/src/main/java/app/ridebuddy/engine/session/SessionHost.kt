package app.ridebuddy.engine.session

import app.ridebuddy.engine.logic.RideStateEvent
import app.ridebuddy.engine.logic.WarningEvent

/**
 * What a [RideSession] needs from its environment. The Android service implements it with
 * `SystemClock.elapsedRealtimeNanos()`, `System.currentTimeMillis()`, `StatFs` and the IPC event fan-out; tests use a
 * fake clock.
 */
interface SessionHost {
    /** CLOCK_BOOTTIME now (ns), the sensors' time base. */
    fun elapsedNs(): Long

    /** Wall clock (Unix ms), for UTC stamps only. */
    fun utcMs(): Long

    /** Free bytes on the storage that holds the ride folders. */
    fun freeBytes(): Long

    fun emitLive(json: String) {}
    fun emitWarning(w: WarningEvent) {}
    fun emitState(e: RideStateEvent) {}

    /** One diagnostics line (the service writes it to `engine.log` as JSONL). */
    fun log(rideId: String?, event: String, fields: Map<String, Any?> = emptyMap()) {}
}
