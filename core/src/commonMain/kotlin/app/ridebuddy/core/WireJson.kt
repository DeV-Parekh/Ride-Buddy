package app.ridebuddy.core

import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The engine's string codec for payloads that cross to the app (PHASE2_PLAN D6): every string is [RideJson], so it is
 * byte-identical to the contract shapes (CONTRACTS §4, §5) and to `docs/fixtures/core-payloads.v1.json`.
 */
object WireJson {
    /** `LiveMetrics` (CONTRACTS §4). */
    fun encodeLiveMetrics(m: LiveMetrics): String = RideJson.encodeToString(LiveMetrics.serializer(), m)

    /**
     * The engine's `RideResult` envelope (PHASE2_PLAN §1.2):
     * `{"schemaVersion":1,"summary":…,"corners":[…],"style":…,"extras":…,"routeGeoJson":{LineString}|null}`.
     * `summary`, `corners`, `style` and `routeGeoJson` are exactly the `submit_ride` payload (CONTRACTS §10).
     */
    fun encodeRideResult(r: RideResult): String = buildJsonObject {
        put("schemaVersion", RIDE_RESULT_SCHEMA_VERSION)
        put("summary", RideJson.encodeToJsonElement(RideSummary.serializer(), r.summary))
        put("corners", RideJson.encodeToJsonElement(ListSerializer(Corner.serializer()), r.corners))
        put("style", RideJson.encodeToJsonElement(RidingStyleProfile.serializer(), r.style))
        put("extras", RideJson.encodeToJsonElement(RideExtras.serializer(), r.extras))
        put("routeGeoJson", r.extras.routeGeoJson()?.let { Json.parseToJsonElement(it) } ?: JsonNull)
    }.toString()

    /** A `RidingStyleProfile` (CONTRACTS §5.3), any scope. */
    fun encodeProfile(p: RidingStyleProfile): String = RideJson.encodeToString(RidingStyleProfile.serializer(), p)

    /** Parses a `RidingStyleProfile` (unknown fields ignored); throws `SerializationException`/`IllegalArgumentException` when invalid. */
    fun decodeProfile(json: String): RidingStyleProfile = RideJson.decodeFromString(RidingStyleProfile.serializer(), json)

    const val RIDE_RESULT_SCHEMA_VERSION = 1
}
