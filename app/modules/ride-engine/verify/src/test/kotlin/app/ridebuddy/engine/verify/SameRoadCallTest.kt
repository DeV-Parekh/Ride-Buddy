package app.ridebuddy.engine.verify

import app.ridebuddy.core.WireJson
import app.ridebuddy.core.sim.Scenarios
import app.ridebuddy.core.sim.SimHarness
import app.ridebuddy.core.sim.SimOptions
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.logic.SameRoadCall
import app.ridebuddy.engine.logic.arr
import app.ridebuddy.engine.logic.int
import app.ridebuddy.engine.logic.obj
import app.ridebuddy.engine.logic.str
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** `compareSameRoad` as the Expo module runs it (CONTRACTS §5.6): inputs, skipping and error mapping. */
class SameRoadCallTest {
    private val options = SimOptions(placement = SimPlacement.THIGH, initialHeadingRad = 0.9) // fixed heading: the same road on every seed

    private fun ride(seed: Long): JsonObject = J.parseObject(WireJson.encodeRideResult(SimHarness.run(Scenarios.twisty(61, 8), options, seed).result))

    private fun summaryAndCorners(o: JsonObject): String = J.obj("summary" to o["summary"], "corners" to o["corners"]).toString()

    private fun invalid(current: String) {
        try {
            SameRoadCall.compare(current, emptyList())
            fail("expected INVALID_ARGUMENT for $current")
        } catch (e: EngineException) {
            assertEquals(ErrorCode.INVALID_ARGUMENT, e.code)
        }
    }

    @Test
    fun matchesTheSameRoadFromEnvelopesOrSummaryAndCornersAndSkipsBadPreviousRides() {
        val a = ride(61)
        val b = ride(62)
        val fromParts = J.parseObject(SameRoadCall.compare(summaryAndCorners(b), listOf("not json", "{}", summaryAndCorners(a))))
        assertEquals(b.obj("summary")!!.str("rideId"), fromParts.str("rideId"))
        assertEquals(1, fromParts.int("comparedRideCount")) // the two bad entries were skipped
        val run = fromParts.arr("runs")!!.single() as JsonObject
        assertEquals(a.obj("summary")!!.str("rideId"), run.str("previousRideId"))
        assertTrue(run.arr("corners")!!.isNotEmpty())
        // The full envelope (extras included) gives the same answer.
        assertEquals(fromParts, J.parseObject(SameRoadCall.compare(b.toString(), listOf(a.toString()))))
        // A ride is never compared with itself.
        assertTrue(J.parseObject(SameRoadCall.compare(summaryAndCorners(b), listOf(summaryAndCorners(b)))).arr("runs")!!.isEmpty())
    }

    @Test
    fun rejectsOnlyACurrentRideThatIsNotARide() {
        invalid("not json")
        invalid("[]")
        invalid("{}")
        invalid("""{"summary":{"rideId":"x"},"corners":[]}""")
    }
}
