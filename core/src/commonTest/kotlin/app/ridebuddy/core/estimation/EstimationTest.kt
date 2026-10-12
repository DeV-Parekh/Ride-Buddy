package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Mat3
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.model.MotionState
import app.ridebuddy.core.sensor.SampleStatus
import app.ridebuddy.core.sensor.SensorKind
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.atan
import kotlin.math.cos
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

private const val DEG = PI / 180

class StreamMergerTest {
    private data class S(val t: Long, val id: String)

    private fun merger() = StreamMerger<S>(
        mapOf(SensorKind.GNSS to 2_500_000_000L, SensorKind.ACCEL to 200_000_000L, SensorKind.GYRO to 200_000_000L),
    ) { it.t }.also { it.expect(SensorKind.GNSS) }

    @Test
    fun lateGnssIsMergedInTimeOrder() {
        val m = merger()
        val out = ArrayList<String>()
        for (k in 0 until 30) {
            m.add(SensorKind.ACCEL, S(k * 100_000_000L, "a$k"))
            // A GNSS fix stamped 0.5 s arrives 1.5 s late, after IMU samples up to 2.0 s.
            if (k == 20) m.add(SensorKind.GNSS, S(500_000_000L, "g"))
            m.drain { _, s -> out.add(s.id) }
        }
        m.drain(Long.MAX_VALUE) { _, s -> out.add(s.id) }
        // a0..a4 precede the fix; a5 has the same time (0.5 s) and GNSS wins the tie by priority.
        assertEquals("g", out[5])
        assertEquals(31, out.size)
    }

    @Test
    fun duplicatesAndTooLateSamplesAreDropped() {
        val m = merger()
        val out = ArrayList<String>()
        m.add(SensorKind.ACCEL, S(100, "a1"))
        assertEquals(SampleStatus.DUPLICATE, m.add(SensorKind.ACCEL, S(100, "dup")))
        m.add(SensorKind.ACCEL, S(300, "a3"))
        m.add(SensorKind.ACCEL, S(200, "a2")) // out of order within the stream: sorted
        m.drain(Long.MAX_VALUE) { _, s -> out.add(s.id) }
        assertEquals(listOf("a1", "a2", "a3"), out)
        assertEquals(SampleStatus.LATE, m.add(SensorKind.ACCEL, S(150, "late")))
        assertEquals(1L, m.duplicatesDropped)
        assertEquals(1L, m.lateDropped)
    }

    @Test
    fun aFarFutureSampleNeedsConfirmationFromAnotherStream() {
        val m = merger()
        val second = 1_000_000_000L
        for (k in 1..50) assertEquals(SampleStatus.ACCEPTED, m.add(SensorKind.ACCEL, S(k * 100_000_000L, "a$k")))
        // One OBD sample an hour ahead: dropped, and the watermark does not move.
        assertEquals(SampleStatus.IMPLAUSIBLE_TIME, m.add(SensorKind.OBD, S(3600 * second, "obd")))
        assertTrue(m.watermarkNs() < 6 * second, "watermark ${m.watermarkNs()}")
        // Repeating it while other streams keep delivering does not confirm it.
        m.add(SensorKind.ACCEL, S(5_100_000_000L, "a51"))
        assertEquals(SampleStatus.IMPLAUSIBLE_TIME, m.add(SensorKind.OBD, S(3601 * second, "obd2")))
        // A real discontinuity: every stream continues 2 minutes later. The second stream confirms the jump.
        assertEquals(SampleStatus.IMPLAUSIBLE_TIME, m.add(SensorKind.ACCEL, S(125 * second, "a-jump")))
        assertEquals(SampleStatus.ACCEPTED, m.add(SensorKind.GYRO, S(125 * second + 5_000_000L, "g-jump")))
        assertEquals(SampleStatus.ACCEPTED, m.add(SensorKind.ACCEL, S(125 * second + 10_000_000L, "a-after")))
        assertEquals(3L, m.futureDropped)
        // After a user resume, samples continue from the resume time without confirmation.
        m.noteResume(900 * second)
        assertEquals(SampleStatus.ACCEPTED, m.add(SensorKind.GNSS, S(901 * second, "g-resume")))
    }
}

class AttitudeEskfTest {
    @Test
    fun staticConvergenceAndBiasEstimation() {
        val r = DeterministicRandom(1)
        val qTrue = r.rotation()
        val bias = Vec3(0.004, -0.006, 0.003)
        val eskf = AttitudeEskf()
        val f = qTrue.inverseRotate(Vec3(0.0, 0.0, -G0))
        eskf.initialise(-f, 5 * DEG, 0.5 * DEG)
        repeat(600) { // 60 s at 10 Hz, 20 gyro samples per update
            repeat(20) { eskf.propagate(bias + Vec3(r.gaussian(), r.gaussian(), r.gaussian()) * 0.002, 0.005) }
            val noisy = f + Vec3(r.gaussian(), r.gaussian(), r.gaussian()) * 0.05
            eskf.accelUpdate(noisy, Mat3.IDENTITY.toMatrix().let { Mat3(0.01, 0.0, 0.0, 0.0, 0.01, 0.0, 0.0, 0.0, 0.01) })
            if (it % 5 == 0) eskf.zeroRateUpdate(bias, 0.005)
        }
        val downTrue = qTrue.inverseRotate(Vec3.Z)
        assertTrue(acos((eskf.down() dot downTrue).coerceIn(-1.0, 1.0)) < 0.3 * DEG)
        assertTrue((eskf.bias - bias).norm() < 0.001, "bias ${eskf.bias}")
    }

    /**
     * Research pitfall 1 (coordinated-turn trap): a filter that trusts the raw accelerometer slaves its vertical to
     * the bike frame in a long corner. Compensating the centripetal acceleration (v·ψ̇ along the horizontal right
     * axis) removes the error.
     */
    @Test
    fun centripetalCompensationAvoidsTheCoordinatedTurnTrap() {
        fun roll(compensate: Boolean): Double {
            val v = 15.0
            val lean = 40 * DEG
            val yawRate = G0 * kotlin.math.tan(lean) / v
            val mount = Quaternion.fromEuler(0.3, -0.4, 0.2)
            // Fixed measurement noise for both runs: this test isolates the centripetal compensation (the adaptive
            // noise scaling would partly mask the trap of the naive filter).
            val eskf = AttitudeEskf(adaptiveAccelNoise = false)
            eskf.initialise(mount.inverseRotate(Vec3.Z), 1 * DEG, 0.1 * DEG)
            val r = DeterministicRandom(2)
            var psi = 0.0
            val dt = 0.005
            var t = 0.0
            var maxErr = 0.0
            while (t < 152.0) {
                // Roll in over the first 2 s, then a 150 s steady turn (a long roundabout / ghat sequence).
                val phi = if (t < 2.0) lean * t / 2 else lean
                val phiDot = if (t < 2.0) lean / 2 else 0.0
                val rate = if (t < 2.0) yawRate * t / 2 else yawRate
                val qLb = Quaternion.fromEuler(psi, 0.0, phi)
                val qLp = qLb * mount
                // Bike body rates: roll rate about x plus yaw about the vertical.
                val omegaL = Vec3(cos(psi), sin(psi), 0.0) * phiDot + Vec3(0.0, 0.0, rate)
                val omegaP = qLp.inverseRotate(omegaL)
                repeat(1) { eskf.propagate(omegaP + Vec3(r.gaussian(), r.gaussian(), r.gaussian()) * 0.002, dt) }
                psi += rate * dt
                t += dt
                if ((t / dt).toLong() % 20 == 0L) {
                    val right = Vec3(-sin(psi), cos(psi), 0.0)
                    val fL = right * (v * rate) - Vec3(0.0, 0.0, G0)
                    val fP = qLp.inverseRotate(fL)
                    val z = if (compensate) fP - qLp.inverseRotate(right * (v * rate)) else fP
                    val d = eskf.down()
                    val rMat = Mat3(0.09, 0.0, 0.0, 0.0, 0.09, 0.0, 0.0, 0.0, 0.09).let {
                        val dd = Mat3.outer(d, d)
                        Mat3(it.m00 + dd.m00, dd.m01, dd.m02, dd.m10, it.m11 + dd.m11, dd.m12, dd.m20, dd.m21, it.m22 + dd.m22)
                    }
                    eskf.accelUpdate(z, rMat)
                }
                if (t > 2.0) {
                    val err = acos((eskf.down() dot qLp.inverseRotate(Vec3.Z)).coerceIn(-1.0, 1.0))
                    maxErr = maxOf(maxErr, err)
                }
            }
            return maxErr
        }
        val compensated = roll(true)
        val uncompensated = roll(false)
        assertTrue(compensated < 1.0 * DEG, "compensated max tilt error ${compensated / DEG}°")
        // The gyro-dominated filter converges slowly, so the trap builds over the turn (7.3° when fully converged,
        // research §2.1); after 150 s it must clearly exceed the compensated bound.
        assertTrue(uncompensated > 4.0 * DEG, "uncompensated control must show the trap: ${uncompensated / DEG}°")
    }
}

class SpeedFilterTest {
    @Test
    fun lagCompensatedUpdatesTrackBraking() {
        // True speed: 20 m/s, braking at 4 m/s² from t = 5 s to 8 s. GNSS reports speed delayed by 0.4 s.
        fun truth(t: Double) = if (t < 5) 20.0 else if (t < 8) 20 - 4 * (t - 5) else 8.0
        fun accel(t: Double) = if (t in 5.0..8.0) -4.0 else 0.0
        val kf = SpeedFilter()
        kf.initialise(20.0, 0.04)
        kf.switchMode(SpeedFilter.Mode.IMU_AIDED)
        val dt = 0.05
        var t = 0.0
        var maxErr = 0.0
        val history = ArrayList<Pair<Double, Double>>()
        while (t < 12) {
            kf.predict(dt, accel(t + dt / 2) + 0.05, 0.2) // 0.05 m/s² accelerometer bias
            t += dt
            history.add(Pair(t, accel(t - dt / 2) + 0.05))
            if (kotlin.math.abs(t - kotlin.math.round(t)) < 1e-6) {
                val lag = 0.4
                val dv = history.filter { it.first > t - lag + 1e-9 }.sumOf { it.second * dt }
                kf.gnssUpdate(truth(t - lag), 0.15 * 0.15, lag, dv)
            }
            if (t > 3) maxErr = maxOf(maxErr, abs(kf.v - truth(t)))
        }
        assertTrue(maxErr < 0.3, "max speed error $maxErr")
        assertEquals(0.05, kf.second, 0.05)
    }

    @Test
    fun spikeIsGatedAndPersistentChangeIsAccepted() {
        val kf = SpeedFilter()
        kf.initialise(15.0, 0.04)
        for (k in 0 until 20) kf.predict(0.05, 0.0, 0.2)
        assertFalse(kf.gnssUpdate(25.0, 0.04, 0.0, 0.0)) // +10 m/s spike rejected
        assertEquals(15.0, kf.v, 0.2)
        // Three consecutive disagreements (e.g. leaving a tunnel) are accepted on the third.
        assertFalse(kf.gnssUpdate(10.0, 0.04, 0.0, 0.0))
        assertTrue(kf.gnssUpdate(10.0, 0.04, 0.0, 0.0))
        assertTrue(kf.v < 12.0)
    }

    @Test
    fun zeroVelocityUpdatePinsSpeed() {
        val kf = SpeedFilter()
        kf.initialise(0.4, 0.25)
        repeat(5) { kf.zeroVelocityUpdate(0.05) }
        assertTrue(abs(kf.v) < 0.03)
    }
}

class ForwardAxisEstimatorTest {
    @Test
    fun recoversAxisWithoutSignAmbiguity() {
        val r = DeterministicRandom(5)
        repeat(10) {
            val q = r.rotation() // phone → vehicle-level frame
            val down = q.inverseRotate(Vec3.Z)
            val xTrue = q.inverseRotate(Vec3.X)
            val right = q.inverseRotate(Vec3.Y)
            val offset = q.inverseRotate(Vec3(0.15, -0.1, 0.0)) // gravity leakage / accel bias
            val est = ForwardAxisEstimator(300.0)
            for (k in 0 until 60) {
                val aLong = r.uniform(-3.0, 2.0)
                val aLat = r.uniform(-4.0, 4.0)
                val h = xTrue * aLong + right * aLat + offset + Vec3(r.gaussian(), r.gaussian(), r.gaussian()) * 0.2
                est.addInterval(h.rejectFrom(down), aLong + r.gaussian(0.2), down * aLat, down, 1.0, 0.3)
            }
            assertTrue(est.isValid)
            val err = acos((assertNotNull(est.estimate) dot xTrue).coerceIn(-1.0, 1.0))
            assertTrue(err < 3 * DEG, "axis error ${err / DEG}°")
            assertTrue(est.angleSdRad < 3 * DEG)
        }
    }

    @Test
    fun noExcitationMeansNoEstimate() {
        val est = ForwardAxisEstimator(30.0)
        repeat(30) { est.addInterval(Vec3.ZERO, 0.0, Vec3.ZERO, Vec3.Z, 1.0, 0.3) }
        assertFalse(est.isValid)
    }
}

class GnssLagEstimatorTest {
    @Test
    fun estimatesAPureDelay() {
        val r = DeterministicRandom(11)
        val trueLag = 0.45
        // IMU acceleration profile: alternating braking/acceleration pulses.
        fun a(t: Double) = 3.0 * sin(2 * PI * t / 7.0) + 1.5 * sin(2 * PI * t / 3.1)
        fun dvImu(from: Double, to: Double): Double {
            var s = 0.0
            var t = from
            while (t < to) { s += a(t + 0.0025) * 0.005; t += 0.005 }
            return s
        }
        val est = GnssLagEstimator()
        for (k in 1 until 200) {
            val t0 = k - 1.0
            val t1 = k.toDouble()
            val dvGnss = dvImu(t0 - trueLag, t1 - trueLag) + r.gaussian(0.15)
            est.addInterval(dvGnss, 1.0) { d -> dvImu(t0 - d, t1 - d) }
        }
        assertTrue(est.adopted)
        assertEquals(trueLag, est.lagS, 0.08)
    }
}

class ElevationTest {
    @Test
    fun hysteresisIgnoresNoiseAndCountsClimbs() {
        val acc = HysteresisAccumulator(3.0)
        val r = DeterministicRandom(4)
        for (i in 0 until 1000) acc.add(100.0 + r.gaussian(0.8))
        assertTrue(acc.gainM < 3.0, "noise gain ${acc.gainM}")
        val climb = HysteresisAccumulator(3.0)
        for (i in 0..200) climb.add(i * 0.5)
        assertEquals(100.0, climb.gainM, 3.0)
    }

    @Test
    fun isaAltitude() {
        assertEquals(0.0, isaAltitudeM(101325.0), 1e-9)
        assertEquals(1000.0, isaAltitudeM(89874.6), 1.0)
    }
}

class MotionTrackerTest {
    @Test
    fun contractThresholds() {
        val m = MotionTracker()
        repeat(10) { m.onTick(0.05, 0.9, false) }
        assertEquals(MotionState.STOPPED, m.state) // < 1.0 m/s never starts MOVING
        repeat(39) { m.onTick(0.05, 1.0, false) } // 1.95 s at 1 m/s: a noise burst until it holds 2 s
        assertEquals(MotionState.STOPPED, m.state)
        m.onTick(0.05, 1.0, false)
        assertEquals(MotionState.MOVING, m.state)
        assertEquals(2.0, m.movingTimeS, 1e-9) // the held 2 s are credited as riding
        assertEquals(0.5, m.stoppedTimeS, 1e-9)
        val quick = MotionTracker()
        quick.onTick(0.05, 2.0, false) // ≥ 2 m/s starts at once
        assertEquals(MotionState.MOVING, quick.state)
        // A noisy standstill (σ 0.55 m/s reads ≈ 0.44 on average) stops with the noise-aware threshold.
        val noisy = MotionTracker()
        noisy.onTick(0.05, 2.0, false)
        repeat(61) { noisy.onTick(0.05, 0.6, false, stopSpeed = MotionTracker.stopSpeedFor(0.55)) }
        assertEquals(MotionState.STOPPED, noisy.state)
        assertEquals(0.96, MotionTracker.stopSpeedFor(5.0), 1e-9) // σ capped: a 1.2 m/s crawl stays MOVING
        repeat(59) { m.onTick(0.05, 0.4, false) } // 2.95 s below 0.5 m/s
        assertEquals(MotionState.MOVING, m.state)
        m.onTick(0.05, 0.4, false)
        assertEquals(MotionState.STOPPED, m.state)
    }
}

class PlausibilityTest {
    @Test
    fun impossibleValuesNeverBecomeMaxima() {
        val ex = LiveExtremes(20.0)
        repeat(40) { ex.onTick(15.0, 0.2, true, 0.5, 0.02, true, -4.0, 0.2, 5.0, 0.2, true) }
        val lean = ex.leanRight.max
        val braking = ex.braking.max
        val lat = ex.lat.max
        // 70° lean, 2 g lateral and 1.6 g braking for 2 s: sensor or model errors (audit M3).
        repeat(40) { ex.onTick(15.0, 0.2, true, 70.0 * kotlin.math.PI / 180, 0.02, true, -1.6 * 9.80665, 0.2, 2 * 9.80665, 0.2, true) }
        assertEquals(lean, ex.leanRight.max, 1e-12)
        assertEquals(braking, ex.braking.max, 1e-12)
        assertEquals(lat, ex.lat.max, 1e-12)
    }
}

class LeanModelTest {
    @Test
    fun kinematicLeanAndSignConvention() {
        // 15 m/s on a 30 m radius: a_lat = 7.5 m/s², φ = atan(7.5/g0) ≈ 37.4°.
        val v = 15.0
        val yaw = v / 30.0
        assertEquals(atan(7.5 / G0), LeanModel.leanRad(v, yaw), 1e-12)
        assertTrue(LeanModel.leanRad(v, yaw) > 0) // right turn → + lean (CONTRACTS §1.4)
        assertTrue(LeanModel.leanRad(v, -yaw) < 0)
        // sd grows with speed error and lean rate.
        val base = LeanModel.leanSd(v, yaw, 0.15, 0.0035, 0.0)
        assertTrue(base in 0.01..0.035)
        assertTrue(LeanModel.leanSd(v, yaw, 1.0, 0.0035, 0.0) > base)
        assertTrue(LeanModel.leanSd(v, yaw, 0.15, 0.0035, 1.0) > base + 0.1)
        // Tyre-width chassis correction: 10–20 % more than the effective lean.
        val phi = 30 * DEG
        val chassis = LeanModel.chassisFromEffective(phi, 0.15)
        assertEquals(34.3 * DEG, chassis, 0.1 * DEG)
    }
}
