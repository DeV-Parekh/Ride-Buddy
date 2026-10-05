package app.ridebuddy.core.math

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class QuaternionTest {
    @Test
    fun rotationMatchesMatrixAndInverse() {
        val r = DeterministicRandom(7)
        repeat(50) {
            val q = r.rotation()
            val v = Vec3(r.gaussian(), r.gaussian(), r.gaussian())
            val a = q.rotate(v)
            val b = q.toMatrix() * v
            assertTrue((a - b).norm() < 1e-12)
            assertTrue((q.inverseRotate(a) - v).norm() < 1e-12)
        }
    }

    @Test
    fun expLogRoundTrip() {
        val r = DeterministicRandom(8)
        repeat(50) {
            val theta = r.unitVector() * r.uniform(0.0, 3.0)
            val back = Quaternion.exp(theta).log()
            assertTrue((back - theta).norm() < 1e-9, "θ=$theta back=$back")
        }
        assertTrue(Quaternion.exp(Vec3(1e-12, 0.0, 0.0)).log().norm() < 1e-11)
    }

    @Test
    fun fromTwoVectorsMapsExactly() {
        val r = DeterministicRandom(9)
        repeat(50) {
            val a = r.unitVector()
            val b = r.unitVector()
            assertTrue((Quaternion.fromTwoVectors(a, b).rotate(a) - b).norm() < 1e-9)
        }
        // Antiparallel case.
        val q = Quaternion.fromTwoVectors(Vec3.Z, -Vec3.Z)
        assertTrue((q.rotate(Vec3.Z) + Vec3.Z).norm() < 1e-9)
    }

    @Test
    fun eulerConventionsMatchSaeFrame() {
        // Positive roll about x (forward) takes y (right) towards z (down): leaning right.
        val roll = Quaternion.fromEuler(0.0, 0.0, 0.3)
        assertTrue(roll.rotate(Vec3.Y).z > 0)
        // Positive pitch tilts the nose (x) up, i.e. towards −z.
        assertTrue(Quaternion.fromEuler(0.0, 0.2, 0.0).rotate(Vec3.X).z < 0)
        // Positive yaw turns x towards y (clockwise seen from above with z down).
        assertTrue(Quaternion.fromEuler(0.2, 0.0, 0.0).rotate(Vec3.X).y > 0)
    }
}

class MatrixTest {
    @Test
    fun spdInverseAndSolve() {
        val a = Matrix(3, 3, doubleArrayOf(4.0, 1.0, 0.5, 1.0, 3.0, 0.2, 0.5, 0.2, 2.0))
        val inv = assertNotNull(a.inverseSpd())
        val id = a * inv
        for (i in 0 until 3) for (j in 0 until 3) assertEquals(if (i == j) 1.0 else 0.0, id[i, j], 1e-12)
        val x = assertNotNull(a.solveSpd(doubleArrayOf(1.0, 2.0, 3.0)))
        val back = a * Matrix.column(*x)
        assertEquals(1.0, back[0, 0], 1e-12); assertEquals(2.0, back[1, 0], 1e-12); assertEquals(3.0, back[2, 0], 1e-12)
    }

    @Test
    fun notPositiveDefiniteIsRejected() {
        assertNull(Matrix(2, 2, doubleArrayOf(1.0, 2.0, 2.0, 1.0)).inverseSpd())
    }

    @Test
    fun skewIsCrossProduct() {
        val a = Vec3(1.0, -2.0, 0.5)
        val b = Vec3(0.3, 0.7, -1.1)
        assertTrue((Mat3.skew(a) * b - (a cross b)).norm() < 1e-15)
    }
}

class FilterTest {
    @Test
    fun butterworthHasUnitDcGainAndMinus3DbAtCutoff() {
        val c = BiquadCoefficients.butterworthLowPass(1.5, 20.0)
        assertEquals(1.0, c.dcGain(), 1e-12)
        // Steady-state amplitude at the cutoff frequency ≈ 1/√2.
        val f = Biquad(c)
        var maxOut = 0.0
        for (i in 0 until 4000) {
            val y = f.filter(sin(2 * PI * 1.5 * i / 20.0))
            if (i > 2000) maxOut = maxOf(maxOut, abs(y))
        }
        assertEquals(1 / sqrt(2.0), maxOut, 0.01)
    }

    @Test
    fun filtfiltIsZeroPhase() {
        val n = 400
        val x = DoubleArray(n) { sin(2 * PI * 0.5 * it / 20.0) }
        val y = filtfilt(BiquadCoefficients.butterworthLowPass(3.0, 20.0), x)
        // A 0.5 Hz sine is far below the cutoff: zero-phase output ≈ input (no lag), away from the edges.
        for (i in 50 until n - 50) assertEquals(x[i], y[i], 0.01)
    }

    @Test
    fun savitzkyGolayDifferentiatesQuadraticsExactly() {
        val dt = 0.05
        val x = DoubleArray(100) { val t = it * dt; 3 * t * t - 2 * t + 1 }
        val d = savitzkyGolayDerivative(x, dt, 4)
        for (i in 4 until 96) assertEquals(6 * i * dt - 2, d[i], 1e-9)
    }

    @Test
    fun slidingExtremes() {
        val x = doubleArrayOf(5.0, 1.0, 4.0, 3.0, 9.0, 0.0, 7.0)
        assertEquals(listOf(1.0, 1.0, 1.0, 3.0, 0.0, 0.0, 0.0), slidingMin(x, 1).toList())
        assertEquals(listOf(5.0, 5.0, 4.0, 9.0, 9.0, 9.0, 7.0), slidingMax(x, 1).toList())
        val avg = movingAverage(x, 1)
        val expected = listOf(3.0, 10.0 / 3, 8.0 / 3, 16.0 / 3, 4.0, 16.0 / 3, 3.5)
        for (i in expected.indices) assertEquals(expected[i], avg[i], 1e-12)
    }
}

class StatsTest {
    @Test
    fun percentilesAndCv() {
        val x = listOf(1.0, 2.0, 3.0, 4.0, 5.0)
        assertEquals(3.0, Stats.median(x))
        assertEquals(4.6, Stats.percentile(x, 90.0), 1e-12)
        assertEquals(sqrt(2.5) / 3.0, Stats.cv(x), 1e-12)
        assertEquals(2.0, Stats.weightedMedian(listOf(1.0, 2.0, 3.0), listOf(1.0, 5.0, 1.0)))
    }

    @Test
    fun normalCdf() {
        assertEquals(0.5, Stats.normalCdf(0.0), 1e-7)
        assertEquals(0.841345, Stats.normalCdf(1.0), 1e-5)
        assertEquals(0.022750, Stats.normalCdf(-2.0), 1e-5)
    }

    @Test
    fun mannWhitneyDetectsShiftAndNotNoise() {
        val r = DeterministicRandom(3)
        val a = List(40) { r.gaussian() }
        val shifted = List(40) { r.gaussian() - 1.0 }
        val same = List(40) { r.gaussian() }
        assertTrue(Stats.mannWhitneyLessP(a, shifted) < 0.01)
        assertTrue(Stats.mannWhitneyLessP(a, same) > 0.05)
    }
}

class GeoTest {
    @Test
    fun radiiOfCurvatureMatchReferenceValues() {
        // WGS84 at the equator: M = a(1−e²) = 6 335 439.327 m, N = a = 6 378 137 m.
        assertEquals(6335439.327, Wgs84.meridianRadius(0.0), 0.01)
        assertEquals(6378137.0, Wgs84.primeVerticalRadius(0.0), 1e-6)
        // At the pole M = N = a²/b = 6 399 593.626 m.
        assertEquals(6399593.626, Wgs84.meridianRadius(PI / 2), 0.01)
    }

    @Test
    fun stepDistanceIsEllipsoidal() {
        // 0.001° of latitude at 13°N ≈ M(13°)·π/180·0.001 ≈ 110.65 m; a mean-radius haversine would give 111.19 m.
        val d = Wgs84.stepDistance(13.0, 80.0, 13.001, 80.0)
        assertEquals(Wgs84.meridianRadius(13.0005 * PI / 180) * 0.001 * PI / 180, d, 1e-6)
        assertTrue(abs(d - 110.65) < 0.05)
        val (lat, lon) = Wgs84.offset(13.0, 80.0, 100.0, -50.0)
        val (dn, de) = Wgs84.stepNe(13.0, 80.0, lat, lon)
        assertEquals(100.0, dn, 1e-4)
        assertEquals(-50.0, de, 1e-4)
    }

    @Test
    fun polylineMatchesGoogleReferenceExample() {
        // https://developers.google.com/maps/documentation/utilities/polylinealgorithm
        val pts = listOf(Pair(38.5, -120.2), Pair(40.7, -120.95), Pair(43.252, -126.453))
        assertEquals("_p~iF~ps|U_ulLnnqC_mqNvxq`@", PolylineEncoder.encode(pts))
        val back = PolylineEncoder.decode("_p~iF~ps|U_ulLnnqC_mqNvxq`@")
        for (i in pts.indices) {
            assertEquals(pts[i].first, back[i].first, 1e-9)
            assertEquals(pts[i].second, back[i].second, 1e-9)
        }
    }

    @Test
    fun angleWrapping() {
        assertEquals(-PI / 2, wrapPi(3 * PI / 2), 1e-12)
        assertEquals(PI, wrapPi(-PI), 1e-12)
        assertEquals(0.5, wrapTwoPi(2 * PI + 0.5), 1e-12)
        assertTrue(wrapTwoPi(-1e-17) < 2 * PI)
        assertEquals(cos(0.0), 1.0)
    }
}

class IsoTimeTest {
    @Test
    fun formatsEpochMillis() {
        assertEquals("1970-01-01T00:00:00.000Z", IsoTime.formatUtcMs(0))
        assertEquals("2026-10-05T06:30:00.000Z", IsoTime.formatUtcMs(1791181800000))
        assertEquals("2024-02-29T23:59:59.999Z", IsoTime.formatUtcMs(1709251199999))
    }
}

class DeterministicRandomTest {
    @Test
    fun sameSeedSameSequence() {
        val a = DeterministicRandom(42)
        val b = DeterministicRandom(42)
        repeat(1000) { assertEquals(a.nextLong(), b.nextLong()) }
        val g = DeterministicRandom(1)
        val xs = List(20000) { g.gaussian() }
        assertEquals(0.0, Stats.mean(xs), 0.03)
        assertEquals(1.0, Stats.std(xs), 0.03)
    }
}
