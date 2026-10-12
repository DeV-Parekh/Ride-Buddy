package app.ridebuddy.core.scenario

import app.ridebuddy.core.estimation.LeanModel
import app.ridebuddy.core.model.BikeGeometry
import app.ridebuddy.core.model.BikeLeanMethod
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.LeanClass
import app.ridebuddy.core.model.LeanMethod
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.sim.SimPlacement
import app.ridebuddy.core.sim.SimRuns
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** Bike (chassis) lean, CONTRACTS §3.3 v1.8 and docs/research/bike-lean.md §9. */
class BikeLeanTest {
    private fun deg(r: Double) = r * 180 / PI
    private fun rad(d: Double) = d * PI / 180

    @Test
    fun tyreFactorPerBikeMatchesTheResearchTable() {
        // Guerrilla 450: 120/70-17 + 160/60-17, STREET → k 0.134 (bike-lean.md §3).
        val (kG, sdG) = LeanModel.tyreK(BikeGeometry(120.0, 160.0, LeanClass.STREET))
        assertEquals(0.134, kG, 0.001)
        assertEquals(LeanModel.KNOWN_TYRE_K_SD, sdG)
        // HF Deluxe: 2.75-18 both (≈ 70 mm), COMMUTER → 0.060.
        assertEquals(0.060, LeanModel.tyreK(BikeGeometry(69.85, 69.85, LeanClass.COMMUTER)).first, 0.002)
        // Unknown tyres: the conservative default with a wider sd.
        assertEquals(Pair(LeanModel.DEFAULT_TYRE_K, LeanModel.DEFAULT_TYRE_K_SD), LeanModel.tyreK(null))
        assertEquals(Pair(LeanModel.DEFAULT_TYRE_K, LeanModel.DEFAULT_TYRE_K_SD), LeanModel.tyreK(BikeGeometry(120.0, null, LeanClass.STREET)))
    }

    @Test
    fun transformIsOddMonotonicAndInvertible() {
        for (k in listOf(0.0, 0.06, 0.134, 0.2, 0.3)) {
            var prev = Double.NEGATIVE_INFINITY
            for (d in -60..60) {
                val phi = rad(d.toDouble())
                val c = LeanModel.chassisFromEffective(phi, k)
                assertEquals(-c, LeanModel.chassisFromEffective(-phi, k), 1e-12)
                assertTrue(c > prev)
                prev = c
                // Inverse: φ_eff = φ_c − asin(k·sin φ_eff) solved by fixed point.
                var e = c
                repeat(50) { e = c - asin(k * sin(e)) }
                assertEquals(phi, e, 1e-9)
            }
        }
        // Sensitivity table: φ_eff 30°, k 0.10 → 32.9° (without the 2 % gyroscopic term).
        assertEquals(32.9, deg(LeanModel.chassisFromEffective(rad(30.0), 0.10)), 0.05)
    }

    @Test
    fun uncertaintyReproducesTheResearchFigures() {
        // §5.3: ≈ 1.2° / 1.8° / 2.5° / 3.2° at 10/20/30/40° in steady corners (k 0.10 ± 0.03, ≈ 0.6–1° effective sd).
        val expected = mapOf(10.0 to 1.2, 20.0 to 1.8, 30.0 to 2.5, 40.0 to 3.2)
        for ((phiDeg, sdDeg) in expected) {
            val sd = deg(LeanModel.bikeLeanSd(rad(phiDeg), rad(0.8), 0.10, 0.03, 15.0))
            assertTrue(abs(sd - sdDeg) <= 0.5, "sd at $phiDeg° = $sd°, research ≈ $sdDeg°")
        }
        // Slow turns: the posture term doubles.
        assertTrue(LeanModel.bikeLeanSd(rad(20.0), rad(0.8), 0.10, 0.03, 6.0) > LeanModel.bikeLeanSd(rad(20.0), rad(0.8), 0.10, 0.03, 15.0))
        // An estimate is never above MEDIUM; a measured (ATTITUDE) value passes through unchanged.
        val eff = MeasuredValue(rad(30.0), Confidence.HIGH, rad(0.3))
        assertEquals(Confidence.MEDIUM, LeanModel.bikeLeanMv(eff, LeanMethod.KINEMATIC, 0.12, 0.03, 15.0).confidence)
        assertEquals(eff, LeanModel.bikeLeanMv(eff, LeanMethod.ATTITUDE, 0.12, 0.03, 15.0))
    }

    @Test
    fun rideMaximaAgainstTheTrueChassisLean() {
        for (p in listOf(SimPlacement.THIGH, SimPlacement.JACKET, SimPlacement.MOUNTED)) for (seed in 1L..3L) {
            val run = SimRuns.twisty(p, seed)
            val bike = assertNotNull(run.result.summary.lean.bike, "$p/$seed")
            val expectedMethod = if (p == SimPlacement.MOUNTED) BikeLeanMethod.MEASURED else BikeLeanMethod.ESTIMATED
            assertEquals(expectedMethod, bike.method, "$p/$seed")
            val truthRight = run.truth.leanChassis.max()
            val truthLeft = -run.truth.leanChassis.min()
            for ((m, truth) in listOf(bike.maxRightRad to truthRight, bike.maxLeftRad to truthLeft)) {
                val v = assertNotNull(m.value, "$p/$seed")
                val sd = assertNotNull(m.sd, "$p/$seed")
                val err = v - truth
                if (expectedMethod == BikeLeanMethod.ESTIMATED) {
                    assertTrue(m.confidence != Confidence.HIGH, "$p/$seed: an estimate is never HIGH")
                    assertTrue(abs(err) <= 2 * sd + rad(0.5), "$p/$seed: bike lean ${deg(v)}° vs truth ${deg(truth)}°, sd ${deg(sd)}°")
                } else {
                    assertTrue(abs(err) <= rad(2.0), "$p/$seed: measured bike lean ${deg(v)}° vs truth ${deg(truth)}°")
                }
            }
            // Live agrees with post-ride on the method, and carries a value at the end of the ride.
            assertEquals(expectedMethod, run.live.last().bikeLeanMethod, "$p/$seed live method")
            assertNotNull(run.live.last().maxBikeLeanRightRad?.value, "$p/$seed live max")
            assertTrue(run.result.corners.any { it.maxBikeLeanRad?.value != null }, "$p/$seed corner bike lean")
        }
    }
}
