package app.ridebuddy.core.contract

import app.ridebuddy.core.WireJson
import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.int
import kotlin.test.Test
import kotlin.test.assertEquals

/** The engine's wire codec (PHASE2_PLAN §0.4 item 3) emits exactly the contract payloads. */
class WireJsonTest {
    @Test
    fun rideResultEnvelopeHoldsTheContractPayloadsVerbatim() {
        val run = SimHarness.run(Scenarios.twisty(51, 6), SimOptions(placement = SimPlacement.THIGH), 51, livePollHz = 1.0)
        val r = run.result
        val env = Json.parseToJsonElement(WireJson.encodeRideResult(r)).jsonObject
        assertEquals(listOf("schemaVersion", "summary", "corners", "style", "extras", "routeGeoJson"), env.keys.toList())
        assertEquals(1, env["schemaVersion"]!!.jsonPrimitive.int)
        assertEquals(RideJson.encodeToString(RideSummary.serializer(), r.summary), env["summary"].toString())
        assertEquals(RideJson.encodeToString(ListSerializer(Corner.serializer()), r.corners), env["corners"].toString())
        assertEquals(RideJson.encodeToString(RidingStyleProfile.serializer(), r.style), env["style"].toString())
        assertEquals(Json.parseToJsonElement(r.extras.routeGeoJson()!!), env["routeGeoJson"])
        assertEquals(r.corners.size, env["corners"]!!.jsonArray.size)
        val extras = env["extras"]!!.jsonObject
        assertEquals(
            setOf(
                "leanHistogramLeftS", "leanHistogramRightS", "leanHistogramBinDeg", "brakingEvents", "accelerationEvents",
                "route", "gnssSpeedLagS", "crashRejections",
                "cornerTraces", "cornerTracesTruncated", "analysisNotes", // v1.9
            ),
            extras.keys,
        )

        val live = run.live.last()
        val liveJson = WireJson.encodeLiveMetrics(live)
        assertEquals(live, RideJson.decodeFromString(LiveMetrics.serializer(), liveJson))
        assertEquals(1, Json.parseToJsonElement(liveJson).jsonObject["schemaVersion"]!!.jsonPrimitive.int)
    }

    @Test
    fun aRideWithoutGnssHasANullRoute() {
        val r = SimHarness.run(
            RouteBuilder().pullAway(12.0).straight(20.0).speedTo(0.0, 2.5, 0.5).stop(5.0).build(),
            SimOptions(placement = SimPlacement.JACKET), 52,
            transform = { s -> if (s is app.ridebuddy.core.sensor.GnssFix) null else s },
        ).result
        val env = Json.parseToJsonElement(WireJson.encodeRideResult(r)).jsonObject
        assertEquals(JsonNull, env["routeGeoJson"])
    }

    @Test
    fun profilesRoundTrip() {
        val style = SimHarness.run(Scenarios.twisty(53, 6), SimOptions(placement = SimPlacement.THIGH), 53).result.style
        val json = WireJson.encodeProfile(style)
        assertEquals(style, WireJson.decodeProfile(json))
        assertEquals(json, WireJson.encodeProfile(WireJson.decodeProfile(json)))
    }
}
