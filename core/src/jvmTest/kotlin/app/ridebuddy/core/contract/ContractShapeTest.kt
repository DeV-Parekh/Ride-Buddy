package app.ridebuddy.core.contract

import app.ridebuddy.core.model.Corner
import app.ridebuddy.core.model.LiveMetrics
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RideSummary
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * Checks the JSON that core produces against the example payloads in docs/CONTRACTS.md (§5.1 RideSummary, §5.2
 * Corner, §5.3 RidingStyleProfile) key by key, recursively, plus the §4 LiveMetrics field table. A drift between the
 * code and the contract fails here.
 */
class ContractShapeTest {
    private val contracts: String by lazy {
        val f = generateSequence(File("").absoluteFile) { it.parentFile }.map { File(it, "docs/CONTRACTS.md") }.first { it.exists() }
        f.readText()
    }

    /** The first ```json block after the given section heading. */
    private fun exampleAfter(heading: String): JsonObject {
        val start = contracts.indexOf(heading).also { require(it >= 0) { "heading $heading not found" } }
        val open = contracts.indexOf("```json", start)
        val close = contracts.indexOf("```", open + 7)
        return Json.parseToJsonElement(contracts.substring(open + 7, close)).jsonObject
    }

    /** Objects whose keys are data (trait names, free-form inputs, insight params), not schema. */
    private val dataKeyed = setOf("inputs", "traitDeltas", "params")

    private fun assertSameShape(expected: JsonElement, actual: JsonElement, path: String) {
        if (expected is JsonNull || actual is JsonNull) return // nullable fields may be either
        when (expected) {
            is JsonObject -> {
                if (actual !is JsonObject) fail("$path: expected an object, got $actual")
                if (path.substringAfterLast('.') in dataKeyed) return
                assertEquals(expected.keys, actual.keys, "$path keys")
                for (k in expected.keys) assertSameShape(expected.getValue(k), actual.getValue(k), "$path.$k")
            }
            is JsonArray -> {
                if (actual !is JsonArray) fail("$path: expected an array, got $actual")
                if (expected.isNotEmpty() && actual.isNotEmpty()) assertSameShape(expected.first(), actual.first(), "$path[0]")
            }
            is JsonPrimitive -> {
                if (actual !is JsonPrimitive) fail("$path: expected a primitive, got $actual")
                assertEquals(expected.isString, actual.isString, "$path string-ness ($expected vs $actual)")
            }
        }
    }

    private val run by lazy {
        val base = SimHarness.run(Scenarios.twisty(41, 12), SimOptions(placement = SimPlacement.THIGH), 41, livePollHz = 1.0)
        // A second ride with the first as baseline, so vsBaseline is present as in the contract example.
        SimHarness.run(
            Scenarios.twisty(42, 12), SimOptions(placement = SimPlacement.THIGH), 42, livePollHz = 1.0,
            configure = { it.copy(baseline = base.result.style.copy(scope = app.ridebuddy.core.model.StyleScope.ROLLING_30D)) },
        )
    }

    private fun encode(summary: RideSummary) = Json.parseToJsonElement(RideJson.encodeToString(RideSummary.serializer(), summary))

    @Test
    fun rideSummaryMatchesTheContractExample() {
        val actual = encode(run.result.summary)
        assertSameShape(exampleAfter("### 5.1 RideSummary"), actual, "summary")
        val o = actual.jsonObject
        assertTrue(Regex("""\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z""").matches(o["startedAt"]!!.jsonPrimitive.content))
        assertEquals("high", o["distanceM"]!!.jsonObject["confidence"]!!.jsonPrimitive.content, "confidence is lower-case")
    }

    @Test
    fun cornerMatchesTheContractExample() {
        val corner = run.result.corners.first { it.braking.maxDecelMps2.value != null }
        val actual = Json.parseToJsonElement(RideJson.encodeToString(Corner.serializer(), corner))
        assertSameShape(exampleAfter("### 5.2 Corner"), actual, "corner")
    }

    @Test
    fun cornerTraceMatchesTheContractExample() {
        val trace = run.result.extras.cornerTraces.first { it.braking.isNotEmpty() && it.peakCombinedAccelMps2.value != null }
        val actual = Json.parseToJsonElement(RideJson.encodeToString(app.ridebuddy.core.CornerTrace.serializer(), trace))
        assertSameShape(exampleAfter("### 5.5 Corner trace"), actual, "cornerTrace")
    }

    @Test
    fun sameRoadResultMatchesTheContractExample() {
        val o = SimOptions(placement = SimPlacement.THIGH, initialHeadingRad = 1.0)
        val r = SimHarness.run(Scenarios.twisty(42, 12), o, 46).result
        val other = SimHarness.run(Scenarios.twisty(42, 12), o, 47).result
        val json = app.ridebuddy.core.WireJson.compareSameRoad(
            app.ridebuddy.core.WireJson.encodeRideResult(r), listOf(app.ridebuddy.core.WireJson.encodeRideResult(other)),
        )
        val actual = Json.parseToJsonElement(json).jsonObject
        val expected = exampleAfter("### 5.6 Same road")
        assertEquals(expected.keys, actual.keys, "sameRoad keys")
        val runs = actual["runs"]!!.jsonArray
        assertTrue(runs.isNotEmpty(), "the same twisty program ridden again (different sensors) matches")
        val expRun = expected["runs"]!!.jsonArray.first().jsonObject
        val actRun = runs.first().jsonObject
        assertEquals(expRun.keys, actRun.keys, "run keys")
        assertSameShape(expRun["stretches"]!!, actRun["stretches"]!!, "stretches")
        val expCorner = expRun["corners"]!!.jsonArray.first().jsonObject
        val actCorner = actRun["corners"]!!.jsonArray.first().jsonObject
        assertEquals(expCorner.keys, actCorner.keys, "corner keys")
        assertEquals(expCorner["entrySpeedMps"]!!.jsonObject.keys, actCorner["entrySpeedMps"]!!.jsonObject.keys)
        assertSameShape(expCorner["braking"]!!, actCorner["braking"]!!, "braking")
    }

    @Test
    fun styleProfileMatchesTheContractExample() {
        val actual = Json.parseToJsonElement(RideJson.encodeToString(RidingStyleProfile.serializer(), run.result.style))
        assertSameShape(exampleAfter("### 5.3 RidingStyleProfile"), actual, "style")
        assertTrue("vsBaseline" in actual.jsonObject)
        assertTrue("progress" !in actual.jsonObject, "progress is for ROLLING scopes only")
        // No speed anywhere in the style profile (CONTRACTS §5.3/§5.4).
        assertTrue(!Regex("(?i)speed").containsMatchIn(actual.jsonObject.filterKeys { it != "traits" }.toString()))
    }

    @Test
    fun liveMetricsHasExactlyTheContractFields() {
        val expected = setOf(
            "schemaVersion", "rideId", "tNs", "utcMs", "state", "motion", "elapsedS", "movingTimeS", "stoppedTimeS",
            "placement", "placementConfidence", "gnss", "position", "courseRad", "speedMps", "maxSpeedMps", "avgSpeedMps",
            "movingAvgSpeedMps", "distanceM", "elevationGainM", "elevationLossM", "elevationSource", "leanRad", "leanMethod",
            "maxLeanLeftRad", "maxLeanRightRad", "longAccelMps2", "latAccelMps2", "yawRateRadps", "longJerkMps3",
            "maxBrakingMps2", "maxAccelMps2", "maxLatAccelMps2", "corner", "cornerCount", "braking", "crashCandidate",
            "dataQuality", "obd",
            // v1.8 bike (chassis) lean
            "bikeLeanRad", "bikeLeanMethod", "maxBikeLeanLeftRad", "maxBikeLeanRightRad",
        )
        val live = run.live.last { it.speedMps.value != null }
        val o = Json.parseToJsonElement(RideJson.encodeToString(LiveMetrics.serializer(), live)).jsonObject
        assertEquals(expected, o.keys)
        assertEquals(setOf("status", "hAccM", "satellitesUsed", "fixAgeS"), o["gnss"]!!.jsonObject.keys)
        assertEquals(setOf("accelRateHz", "gyroRateHz", "baroAvailable", "gnssGapS", "imuGapS", "mockLocation"), o["dataQuality"]!!.jsonObject.keys)
        assertEquals(setOf("value", "confidence", "sd"), o["speedMps"]!!.jsonObject.keys)
        assertEquals(setOf("active", "inCorner"), o["braking"]!!.jsonObject.keys)
    }
}
