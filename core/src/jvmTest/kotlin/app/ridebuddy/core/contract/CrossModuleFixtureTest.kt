package app.ridebuddy.core.contract

import app.ridebuddy.core.RideResult
import app.ridebuddy.core.analysis.StyleAggregator
import app.ridebuddy.core.math.IsoTime
import app.ridebuddy.core.model.RideJson
import app.ridebuddy.core.model.RidingStyleProfile
import app.ridebuddy.core.model.StyleScope
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sim.RouteBuilder
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.Scenarios.pullAway
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * Cross-module fixture: real core output in the exact shape the app sends to the database
 * (`submit_ride` payload `{summary, corners, style, routeGeoJson}` and `upsert_style_profile` rolling profiles,
 * CONTRACTS §10). The committed file `docs/fixtures/core-payloads.v1.json` is replayed through the real RPCs by
 * `backend/db/supabase/tests/database/160_core_fixture.test.sql`, so a field name, enum, unit or range that core
 * emits and the database refuses fails a test.
 *
 * This test regenerates the payloads and checks that the committed file still has the same entries and the same
 * JSON shape (recursive key sets, string-ness of primitives) and the same core version. Values are not compared
 * byte for byte, because floating-point intrinsics may differ in the last bits between JVMs/CPUs.
 *
 * To rewrite the file after an intended core change: `RB_UPDATE_FIXTURES=1 ./gradlew jvmTest --tests '*CrossModuleFixtureTest*'`.
 */
class CrossModuleFixtureTest {
    private val fixtureFile: File by lazy {
        val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "docs/CONTRACTS.md").exists() }
        File(root, "docs/fixtures/core-payloads.v1.json")
    }

    private fun submitPayload(r: RideResult): JsonObject = buildJsonObject {
        put("summary", RideJson.encodeToJsonElement(app.ridebuddy.core.model.RideSummary.serializer(), r.summary))
        put("corners", JsonArray(r.corners.map { RideJson.encodeToJsonElement(app.ridebuddy.core.model.Corner.serializer(), it) }))
        put("style", RideJson.encodeToJsonElement(RidingStyleProfile.serializer(), r.style))
        put("routeGeoJson", r.extras.routeGeoJson()?.let { Json.parseToJsonElement(it) } ?: JsonNull)
    }

    private fun rideEntry(name: String, about: String, r: RideResult) = buildJsonObject {
        put("name", name)
        put("about", about)
        put("payload", submitPayload(r))
    }

    /** Deterministic simulated rides covering the shapes the database must accept. */
    private fun generate(): JsonObject {
        val baseline = SimHarness.run(Scenarios.twisty(41, 12), SimOptions(placement = SimPlacement.THIGH), 41).result
        val pocket = SimHarness.run(
            Scenarios.twisty(42, 12), SimOptions(placement = SimPlacement.THIGH), 42,
            configure = { it.copy(baseline = baseline.style.copy(scope = StyleScope.ROLLING_30D)) },
        ).result
        val mounted = SimHarness.run(Scenarios.twisty(43, 8), SimOptions(placement = SimPlacement.MOUNTED), 43).result
        val shortRide = SimHarness.run(
            RouteBuilder().pullAway(10.0).speedTo(0.0, 2.5, 0.5).stop(5.0).build(),
            SimOptions(placement = SimPlacement.JACKET), 44,
        ).result
        // IMU only: GNSS never got a fix (no distance, no route, no corners with positions).
        val noGnss = SimHarness.run(
            RouteBuilder().pullAway(12.0).straight(20.0).speedTo(0.0, 2.5, 0.5).stop(5.0).build(),
            SimOptions(placement = SimPlacement.BAG), 45, transform = { s -> if (s is GnssFix) null else s },
        ).result

        val history = listOf(baseline, pocket, mounted, shortRide).map {
            StyleAggregator.RideEntry(java.time.Instant.parse(it.summary.endedAt).toEpochMilli(), it.style)
        }
        val now = history.maxOf { it.endedAtUtcMs } + 60_000L
        val computedAt = IsoTime.formatUtcMs(now)
        val rolling = listOfNotNull(
            StyleAggregator.rolling30d(history, now, computedAt),
            StyleAggregator.allTime(history, now, computedAt),
        )
        assertEquals(2, rolling.size, "both rolling scopes are produced from four rides")

        return buildJsonObject {
            put("about", "Generated by core CrossModuleFixtureTest from deterministic simulated rides; do not edit by hand.")
            put("coreVersion", app.ridebuddy.core.CORE_VERSION)
            put("rides", buildJsonArray {
                add(rideEntry("pocket-twisty", "thigh pocket, 12 corners, with a ROLLING_30D baseline (vsBaseline present)", pocket))
                add(rideEntry("mounted-twisty", "handlebar mount, ATTITUDE lean, 8 corners, no baseline", mounted))
                add(rideEntry("short-no-corners", "jacket pocket, under a minute, no corners (null scores, zero braking shares)", shortRide))
                add(rideEntry("no-gnss", "backpack, IMU only (no GNSS fix): null distance, no route", noGnss))
            })
            put("rollingProfiles", JsonArray(rolling.map { RideJson.encodeToJsonElement(RidingStyleProfile.serializer(), it) }))
        }
    }

    private val prettyJson = Json(RideJson) { prettyPrint = true }

    @Test
    fun committedFixtureMatchesCurrentCoreOutput() {
        val generated = generate()
        if (System.getenv("RB_UPDATE_FIXTURES") == "1") {
            fixtureFile.parentFile.mkdirs()
            fixtureFile.writeText(prettyJson.encodeToString(JsonObject.serializer(), generated) + "\n")
        }
        if (!fixtureFile.exists()) fail("$fixtureFile is missing; regenerate it with RB_UPDATE_FIXTURES=1")
        val committed = Json.parseToJsonElement(fixtureFile.readText()).jsonObject
        val hint = " (core output changed; regenerate with RB_UPDATE_FIXTURES=1 and re-run backend/db/harness/run-tests.sh)"

        assertEquals(generated["coreVersion"], committed["coreVersion"], "coreVersion$hint")
        val genRides = generated["rides"]!!.jsonArray
        val comRides = committed["rides"]!!.jsonArray
        assertEquals(genRides.map { it.jsonObject["name"] }, comRides.map { it.jsonObject["name"] }, "ride entries$hint")
        genRides.zip(comRides).forEach { (g, c) ->
            val name = g.jsonObject["name"]!!.jsonPrimitive.content
            assertSameShape(g.jsonObject["payload"]!!, c.jsonObject["payload"]!!, name, hint)
        }
        val genRolling = generated["rollingProfiles"]!!.jsonArray
        val comRolling = committed["rollingProfiles"]!!.jsonArray
        assertEquals(genRolling.size, comRolling.size, "rolling profiles$hint")
        genRolling.zip(comRolling).forEachIndexed { i, (g, c) -> assertSameShape(g, c, "rollingProfiles[$i]", hint) }
    }

    @Test
    fun fixtureCoversTheEdgeShapes() {
        val rides = generate()["rides"]!!.jsonArray.associate { it.jsonObject["name"]!!.jsonPrimitive.content to it.jsonObject["payload"]!!.jsonObject }
        val noGnss = rides.getValue("no-gnss")
        assertEquals(JsonNull, noGnss["routeGeoJson"], "IMU-only ride has no route")
        assertEquals(JsonNull, noGnss["summary"]!!.jsonObject["distanceM"]!!.jsonObject["value"], "and no distance")
        assertTrue(rides.getValue("short-no-corners")["corners"]!!.jsonArray.isEmpty(), "short ride has no corners")
        assertEquals("ATTITUDE", rides.getValue("mounted-twisty")["summary"]!!.jsonObject["lean"]!!.jsonObject["method"]!!.jsonPrimitive.content)
        assertTrue("vsBaseline" in rides.getValue("pocket-twisty")["style"]!!.jsonObject)
    }

    /** Same recursive key sets; data-keyed maps (trait inputs, deltas, insight params, placement shares) may differ. */
    private fun assertSameShape(expected: JsonElement, actual: JsonElement, path: String, hint: String) {
        if (expected is JsonNull || actual is JsonNull) return
        when (expected) {
            is JsonObject -> {
                if (actual !is JsonObject) fail("$path: expected an object$hint")
                if (path.substringAfterLast('.') in setOf("inputs", "traitDeltas", "params")) return
                assertEquals(expected.keys, actual.keys, "$path keys$hint")
                for (k in expected.keys) assertSameShape(expected.getValue(k), actual.getValue(k), "$path.$k", hint)
            }
            is JsonArray -> {
                if (actual !is JsonArray) fail("$path: expected an array$hint")
                if (expected.isNotEmpty() && actual.isNotEmpty()) assertSameShape(expected.first(), actual.first(), "$path[0]", hint)
            }
            is JsonPrimitive -> {
                if (actual !is JsonPrimitive) fail("$path: expected a primitive$hint")
                assertEquals(expected.isString, actual.isString, "$path string-ness$hint")
            }
        }
    }
}
