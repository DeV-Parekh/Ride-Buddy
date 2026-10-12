package app.ridebuddy.engine.session

import app.ridebuddy.engine.logic.RideStateEvent
import app.ridebuddy.engine.logic.WarningEvent

/** A [SessionHost] with a settable boot clock; UTC = boot time + [bootToUtcNs]. Records everything the session emits. */
class FakeHost(var nowNs: Long, private val bootToUtcNs: Long) : SessionHost {
    var free: Long = 10L * 1024 * 1024 * 1024
    val live = ArrayList<String>()
    val warnings = ArrayList<WarningEvent>()
    val states = ArrayList<RideStateEvent>()
    val logs = ArrayList<String>()

    override fun elapsedNs(): Long = nowNs
    override fun utcMs(): Long = Math.floorDiv(nowNs + bootToUtcNs, 1_000_000L)
    override fun freeBytes(): Long = free
    override fun emitLive(json: String) {
        live.add(json)
    }

    override fun emitWarning(w: WarningEvent) {
        warnings.add(w)
    }

    override fun emitState(e: RideStateEvent) {
        states.add(e)
    }

    override fun log(rideId: String?, event: String, fields: Map<String, Any?>) {
        logs.add(event)
    }
}
