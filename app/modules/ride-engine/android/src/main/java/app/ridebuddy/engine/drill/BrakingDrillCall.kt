package app.ridebuddy.engine.drill

import app.ridebuddy.core.WireJson
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.record.RideStore
import app.ridebuddy.engine.session.RideRecovery

/**
 * `analyzeBrakingDrill` (feature A5, CONTRACTS §5.7): replays a finished drill ride's raw `.rbr` segments with the
 * current core and runs core `BrakingDrill` on the finished processor's 20 Hz series. Read-only: it writes nothing
 * (the journal and results stay as they are), so it is safe to run in the UI process next to a recording service.
 *
 * Why a replay instead of the ride's stored `RideResult`: the drill needs the IMU-rate fused deceleration and speed
 * series (onset, build-up, stopping distance), which only exist inside core during `finish` (engine.md §17).
 */
object BrakingDrillCall {
    /**
     * A drill is a short session: ≈ 10 MB of raw data per hour (a 3 h ride is 25–35 MB, PHASE2_PLAN §1.6), so 8 MiB is
     * ≈ 45 min. Longer recordings are refused so the UI process never replays hours of data.
     */
    const val MAX_DRILL_RAW_BYTES = 8L * 1024 * 1024

    fun analyze(store: RideStore, rideId: String, optionsJson: String): String {
        try {
            J.parseObject(optionsJson)
        } catch (e: Exception) {
            throw EngineException(ErrorCode.INVALID_ARGUMENT, "drill options must be a JSON object", cause = e)
        }
        val journal = store.readJournal(rideId) ?: throw EngineException(ErrorCode.NOT_FOUND, "no ride $rideId")
        if (journal.isOpen) throw EngineException(ErrorCode.INVALID_ARGUMENT, "the drill is still being recorded; stop it first")
        val bytes = store.rawBytes(rideId)
        if (bytes <= 0L) throw EngineException(ErrorCode.NOT_FOUND, "no raw data for $rideId")
        if (bytes > MAX_DRILL_RAW_BYTES) throw EngineException(ErrorCode.INVALID_ARGUMENT, "this recording is too long for a braking drill (over about 45 minutes)")
        val restored = try {
            RideRecovery.restore(store, journal)
        } catch (e: Exception) {
            throw EngineException(ErrorCode.INTERNAL, "the drill recording could not be read: ${e.message}", cause = e)
        }
        restored.finish()
        return try {
            WireJson.analyzeBrakingDrill(restored.processor, optionsJson)
        } catch (e: IllegalArgumentException) { // includes SerializationException
            throw EngineException(ErrorCode.INVALID_ARGUMENT, e.message ?: "bad drill options", cause = e)
        }
    }
}
