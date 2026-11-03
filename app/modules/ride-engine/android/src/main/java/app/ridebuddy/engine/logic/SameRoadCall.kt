package app.ridebuddy.engine.logic

import app.ridebuddy.core.WireJson
import kotlinx.serialization.SerializationException

/**
 * `compareSameRoad` (CONTRACTS §5.6, v1.9): this ride against the rider's own earlier rides, through core
 * `WireJson.compareSameRoad`. Each input is a JSON object with `summary` and `corners` (the engine envelope also works,
 * but `{summary, corners}` avoids parsing extras: core.md §15.5 measured 1.1 s vs 0.45 s for 20 long rides). Pure; the
 * Expo module runs it off the JS and module threads.
 */
object SameRoadCall {
    /**
     * Returns the `SameRoadResult` JSON. Throws [EngineException] `INVALID_ARGUMENT` only when [currentJson] is not a ride
     * object; a previous ride that cannot be parsed is skipped (core), and any other failure is a core fault (`INTERNAL`
     * through the module's guard).
     */
    fun compare(currentJson: String, previousJsons: List<String>): String {
        val current = try {
            J.parseObject(currentJson)
        } catch (e: IllegalArgumentException) { // SerializationException is one too (malformed JSON)
            throw EngineException(ErrorCode.INVALID_ARGUMENT, "the current ride is not a JSON object", cause = e)
        }
        if (current.obj("summary") == null) throw EngineException(ErrorCode.INVALID_ARGUMENT, "the current ride has no summary")
        return try {
            WireJson.compareSameRoad(currentJson, previousJsons)
        } catch (e: SerializationException) { // only the current ride's decode reaches here (core skips bad previous ones)
            throw EngineException(ErrorCode.INVALID_ARGUMENT, "the current ride is not a ride summary with corners: ${e.message}", cause = e)
        }
    }
}
