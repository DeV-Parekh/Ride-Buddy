package app.ridebuddy.core.sim

import app.ridebuddy.core.math.DeterministicRandom
import app.ridebuddy.core.math.G0
import app.ridebuddy.core.math.Quaternion
import app.ridebuddy.core.math.Vec3
import app.ridebuddy.core.math.Wgs84
import app.ridebuddy.core.math.wrapTwoPi
import app.ridebuddy.core.sensor.AccelSample
import app.ridebuddy.core.sensor.BaroSample
import app.ridebuddy.core.sensor.GnssFix
import app.ridebuddy.core.sensor.GyroSample
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong
import kotlin.math.sin
import kotlin.math.sqrt

/** Receives simulated samples in *arrival* order (streams interleaved as a phone would deliver them). */
interface SimSink {
    fun onAccel(s: AccelSample)
    fun onGyro(s: GyroSample)
    fun onGnss(f: GnssFix)
    fun onBaro(s: BaroSample) {}

    /** Called after each simulation step's deliveries with the current arrival-clock time. */
    fun onClock(nowNs: Long) {}
}

/**
 * Deterministic (seeded) ride simulator with ground truth (ARCHITECTURE §7, research note §11).
 *
 * Kinematics: a [Route] gives the longitudinal acceleration and horizontal path curvature over time; speed,
 * heading, position and altitude are integrated at the IMU sample times. The effective lean of bike + rider is the
 * steady-turn equilibrium atan(v·ψ̇/g) *leading* the yaw response by 50–150 ms (the rider rolls the bike in before it
 * turns), the chassis lean adds the tyre-width term asin(k·sin φ), and the phone attitude is
 * q_ep = q_eb(ψ, θ, φ_chassis) ⊗ q_rel(t) ⊗ q_mount. The phone's specific force is computed exactly from the path
 * acceleration plus the rotating lever arm, f = q_epᵀ(A + q_eb(ω̇×r + ω×(ω×r) + 2ω×ṙ + r̈) − g), so every
 * physical effect (centripetal, roll-in lever arm, body sway) is present and consistent with the gyro.
 *
 * Sensors: per-seed noise, bias, scale, quantisation and saturation; engine vibration at 1× and 2× crank orders
 * (optionally aliased); 190–210 Hz timing jitter, rare gaps, batching; GNSS 1 Hz with Doppler noise and first-order
 * lag, Gauss–Markov position/altitude error, multipath jumps, outages, 50 ms–1.9 s delivery latency; optional
 * barometer with dynamic pressure; potholes, speed breakers, head checks, crashes and phone drops.
 */
class RideSimulator(private val route: Route, private val o: SimOptions, seed: Long) {
    private val rng = DeterministicRandom(seed)
    private val rTiming = rng.fork()
    private val rNoise = rng.fork()
    private val rGnss = rng.fork()
    private val rEvents = rng.fork()
    val params: SensorParams = SensorParams.draw(rng.fork(), o)
    private val deg = PI / 180

    // Phone placement state.
    private var placement = o.placement
    private var qMount: Quaternion = o.phoneOrientation ?: initialMount(placement, rng.fork())
    private var rider = makeRider(placement)
    val initialMountOrientation: Quaternion = qMount

    /** Delivered IMU rate of this phone: the requested rate ± 5 % (research §11: 190–210 Hz). */
    private val nominalRate = o.imuRateHz * rTiming.uniform(0.95, 1.05)

    private fun makeRider(p: SimPlacement) = RiderMotion(
        p, rng.fork(), o.bodyMotion, o.headChecks,
        route.events.filter { it.type == SimEventType.HEAD_CHECK }.map { it.atS },
        mountMicroRotationRms = o.mountMicroRotationRms,
        thighSwayScale = o.thighSwayScale,
    )

    fun run(sink: SimSink): SimTruth {
        val truth = SimTruth(o.t0Ns, route)
        val pending = DeliveryQueue()
        val total = route.durationS + o.extraTailS
        var t = 0.0
        var v = 0.0
        var psi = rGnss.uniform(0.0, 2 * PI).let { drawn -> o.initialHeadingRad ?: drawn } // the draw keeps other seeds' streams
        var posN = 0.0
        var posE = 0.0
        var alt = o.startAltM
        var dist = 0.0
        var prevOmegaB: Vec3? = null
        var prevT = 0.0
        var gyroBias = params.gyroBias
        var lastImuArrival = Long.MIN_VALUE
        var lastGnssArrival = Long.MIN_VALUE
        var nextGnssS = rGnss.uniform(0.2, 0.9)
        var nextBaroS = 0.05
        var nextTruthS = 0.0
        val gnssLagState = doubleArrayOf(0.0) // first-order lagged speed
        val posErr = doubleArrayOf(0.0, 0.0, 0.0) // N, E, Up Gauss–Markov
        var multipathUntil = -1.0
        var multipathN = 0.0
        var multipathE = 0.0
        var tone1Phase = 0.0
        var tone2Phase = 0.0
        val events = route.events.sortedBy { it.atS }
        var eventIdx = 0
        val potholes = ArrayList<Pair<Double, Double>>() // start time, magnitude (g at mount)
        val breakers = ArrayList<Pair<Double, Double>>()
        var crash: CrashState? = null
        var offBody: OffBodyState? = null
        var spikeNext = false
        var gapUntil = -1.0

        while (t < total) {
            // ---- timing of the next IMU sample
            val dropped = o.rateDropHz != null && t >= o.rateDropFromS && t < o.rateDropToS
            val rate = if (dropped) o.rateDropHz!! else nominalRate
            var dt = 1.0 / rate + rTiming.gaussian(0.0003)
            dt = dt.coerceIn(0.5 / rate, 2.0 / rate)
            if (o.imuGaps && rTiming.nextDouble() < 1.0 / (rate * 120)) gapUntil = t + rTiming.uniform(0.05, 0.3)
            t += dt

            // ---- events
            while (eventIdx < events.size && events[eventIdx].atS <= t) {
                val e = events[eventIdx++]
                when (e.type) {
                    SimEventType.POTHOLE -> potholes.add(Pair(t, if (e.magnitude > 0) e.magnitude else rEvents.uniform(1.0, 3.0)))
                    SimEventType.SPEED_BREAKER -> breakers.add(Pair(t, if (e.magnitude > 0) e.magnitude else rEvents.uniform(0.5, 1.2)))
                    SimEventType.CRASH_LOWSIDE, SimEventType.CRASH_HIGHSIDE, SimEventType.CRASH_COLLISION ->
                        if (crash == null) crash = CrashState.start(e.type, t, v, currentPhoneAttitude(t, v, psi, prevChassis), rEvents)
                    SimEventType.PHONE_DROP, SimEventType.PHONE_THROWN_ON_SEAT ->
                        if (offBody == null) offBody = OffBodyState.start(e.type, t, currentPhoneAttitude(t, v, psi, prevChassis), rEvents, if (e.magnitude > 0) e.magnitude else 12.0)
                    SimEventType.PLACEMENT_CHANGE -> placementChange = PlacementChange(
                        t, currentPhoneAttitude(t, v, psi, prevChassis), rEvents,
                        if (e.magnitude >= 1.0) SimPlacement.entries[e.magnitude.toInt() - 1] else null,
                    )
                    SimEventType.GNSS_SPIKE -> spikeNext = true
                    SimEventType.HEAD_CHECK -> Unit // handled by RiderMotion
                }
                truth.eventTimes.add(Pair(e.type, t))
            }

            // ---- vehicle kinematics (midpoint integration)
            val tMid = t - dt / 2
            val crashNow = crash
            val a: Double
            val kappa: Double
            if (crashNow != null) {
                a = if (v > 0) -crashNow.decel(t) else 0.0
                kappa = 0.0
            } else {
                a = route.accel(tMid)
                kappa = route.curvature(tMid)
            }
            val grade = route.grade(tMid)
            val theta = atan(grade)
            val vPrev = v
            v = max(0.0, v + a * dt)
            val vMid = (vPrev + v) / 2
            val vh = vMid * cos(theta)
            psi += vh * kappa * dt
            posN += vh * cos(psi) * dt
            posE += vh * sin(psi) * dt
            alt += vMid * sin(theta) * dt
            dist += vh * dt

            // ---- bike attitude and rates (analytic, from the program around t)
            val kin = if (crashNow != null) BikeKin(0.0, theta, 0.0, 0.0, 0.0, v * cos(theta), a) else bikeKinematics(t, v, a)
            prevChassis = kin.chassis
            val omegaB = eulerRates(kin, kin.vh * kappa)
            val omegaDotB = prevOmegaB?.let { (omegaB - it) / max(t - prevT, 1e-4) } ?: Vec3.ZERO
            prevOmegaB = omegaB
            prevT = t
            val qEb = Quaternion.fromEuler(psi, kin.pitch, kin.chassis)

            // Path acceleration in NED (tangent + centripetal + pitch change).
            val ct = cos(theta); val st = sin(theta); val cp = cos(psi); val sp = sin(psi)
            val psiDot = vh * kappa
            val aPath = Vec3(ct * cp, ct * sp, -st) * a +
                Vec3(-ct * sp, ct * cp, 0.0) * (v * psiDot) +
                Vec3(-st * cp, -st * sp, -ct) * (v * kin.pitchRate)

            // ---- phone attitude, angular velocity, specific force
            val pc = placementChange
            var qEp: Quaternion
            var omegaP: Vec3
            var f: Vec3
            val offB = offBody
            if (crashNow != null) {
                val st2 = crashNow.step(t, dt)
                qEp = st2.first
                omegaP = st2.second
                val aE = if (crashNow.inFreeFall(t)) Vec3(0.0, 0.0, G0) else Vec3(ct * cp, ct * sp, 0.0) * a
                f = qEp.inverseRotate(aE - Vec3(0.0, 0.0, G0)) + crashNow.impact(t)
            } else if (offB != null && !offB.finished(t)) {
                val st2 = offB.step(t, dt)
                qEp = st2.first
                omegaP = st2.second
                val aE = if (offB.inFreeFall(t)) Vec3(0.0, 0.0, G0) else Vec3.ZERO
                f = qEp.inverseRotate(aE - Vec3(0.0, 0.0, G0)) + offB.impact(t)
                if (offB.readyToReturn(t)) {
                    // Rider picks the phone up and puts it back: a new pocket orientation via a smooth rotation.
                    placementChange = PlacementChange(t, qEp, rEvents, null)
                    offBody = null
                }
            } else {
                val steer = if (placement == SimPlacement.MOUNTED) 1.4 * kappa else 0.0
                val qRel = rider.rotation(t, kin.chassis) * Quaternion.fromAxisAngle(Vec3.Z, steer)
                val h = 1e-4
                // The rider's roll coupling follows the chassis lean, so the chassis must move with t as well.
                val qRelA = rider.rotation(t - h, kin.chassis - kin.chassisRate * h) * Quaternion.fromAxisAngle(Vec3.Z, steer)
                val qRelB = rider.rotation(t + h, kin.chassis + kin.chassisRate * h) * Quaternion.fromAxisAngle(Vec3.Z, steer)
                val omegaRel = (qRelA.conjugate() * qRelB).log() / (2 * h)
                val (rRel, rRelDot, rRelDdot) = rider.translation(t)
                val r = RiderMotion.leverArm(placement) + rRel
                val lever = (omegaDotB cross r) + (omegaB cross (omegaB cross r)) + (omegaB cross rRelDot) * 2.0 + rRelDdot
                var qMountNow = qMount
                var omegaMount = Vec3.ZERO
                if (pc != null) {
                    val res = pc.step(t, dt, qEb * qRel)
                    if (res == null) {
                        qMount = pc.target
                        placementChange = null
                        qMountNow = qMount
                        pc.newPlacement?.let {
                            placement = it
                            rider = makeRider(it)
                        }
                    } else {
                        qMountNow = res.first
                        omegaMount = res.second
                    }
                }
                qEp = qEb * qRel * qMountNow
                omegaP = qMountNow.inverseRotate(qRel.inverseRotate(omegaB) + omegaRel) + omegaMount
                val aE = aPath + qEb.rotate(lever)
                f = qEp.inverseRotate(aE - Vec3(0.0, 0.0, G0))
                // Road events in the bike frame (upward kick = −z).
                f += qEp.inverseRotate(qEb.rotate(roadShock(t, potholes, breakers)))
                omegaP += qMountNow.inverseRotate(qRel.inverseRotate(Vec3(0.0, roadPitchRate(t, potholes), 0.0)))
            }
            truth.lastPhoneAttitude = qEp

            // ---- engine vibration (crank orders 1× and 2×), evaluated at the sample time (aliases if unfiltered)
            val rpm = if (crashNow != null) 0.0 else engineRpm(v)
            tone1Phase += 2 * PI * rpm / 60 * dt
            tone2Phase += 2 * PI * 2 * rpm / 60 * dt
            var vibA = Vec3.ZERO
            var vibG = Vec3.ZERO
            if (params.vibrationRms > 0 && rpm > 0) {
                val fs = rate
                val keep1 = o.halAntiAlias.not() || rpm / 60 < 0.45 * fs
                val keep2 = o.halAntiAlias.not() || 2 * rpm / 60 < 0.45 * fs
                val amp = params.vibrationRms * sqrt(2.0)
                if (keep1) vibA += params.vibDir1 * (amp * 0.6 * sin(tone1Phase))
                if (keep2) vibA += params.vibDir2 * (amp * 0.8 * sin(tone2Phase))
                val gAmp = params.gyroVibrationRms * sqrt(2.0)
                if (keep1) vibG += params.vibDir2 * (gAmp * sin(tone1Phase + 1.0))
            }

            // ---- sensor errors
            gyroBias += Vec3(rNoise.gaussian(), rNoise.gaussian(), rNoise.gaussian()) * (params.gyroBiasWalk * sqrt(dt))
            val accelMeasured = quantSat(
                Vec3(f.x * params.accelScale.x, f.y * params.accelScale.y, f.z * params.accelScale.z) + params.accelBias + vibA +
                    Vec3(rNoise.gaussian(), rNoise.gaussian(), rNoise.gaussian()) * params.accelNoise,
                params.accelResolution, params.accelRange,
            )
            val gyroMeasured = quantSat(
                Vec3(omegaP.x * params.gyroScale.x, omegaP.y * params.gyroScale.y, omegaP.z * params.gyroScale.z) + gyroBias + vibG +
                    Vec3(rNoise.gaussian(), rNoise.gaussian(), rNoise.gaussian()) * params.gyroNoise,
                params.gyroResolution, 2000 * deg,
            )
            val tNs = o.t0Ns + (t * 1e9).roundToLong()
            if (t >= gapUntil) {
                // FIFO batching: delivered on the next 20 ms boundary, never out of order within the stream.
                val arrival = max(lastImuArrival, ((tNs / 20_000_000L) + 1) * 20_000_000L)
                lastImuArrival = arrival
                pending.add(arrival, AccelSample(tNs, accelMeasured.x, accelMeasured.y, accelMeasured.z))
                pending.add(arrival, GyroSample(tNs, gyroMeasured.x, gyroMeasured.y, gyroMeasured.z))
            }

            // ---- GNSS at 1 Hz
            val vhNow = v * cos(theta)
            val tau = params.gnssLagS
            gnssLagState[0] = if (tau <= 1e-3) vhNow else gnssLagState[0] + (1 - exp(-dt / tau)) * (vhNow - gnssLagState[0])
            val gm = exp(-dt / params.gnssPosTauS)
            val gmAlt = exp(-dt / 60.0)
            posErr[0] = posErr[0] * gm + rGnss.gaussian() * params.gnssPosSigma * sqrt(1 - gm * gm)
            posErr[1] = posErr[1] * gm + rGnss.gaussian() * params.gnssPosSigma * sqrt(1 - gm * gm)
            posErr[2] = posErr[2] * gmAlt + rGnss.gaussian() * params.gnssAltSigma * sqrt(1 - gmAlt * gmAlt)
            if (t >= nextGnssS) {
                nextGnssS += 1.0
                if (!route.inOutage(t)) {
                    if (t > multipathUntil && rGnss.nextDouble() < o.multipathProbability) {
                        multipathUntil = t + rGnss.uniform(3.0, 8.0)
                        val mag = rGnss.uniform(20.0, 50.0)
                        val ang = rGnss.uniform(0.0, 2 * PI)
                        multipathN = mag * cos(ang)
                        multipathE = mag * sin(ang)
                    }
                    val mpN = if (t < multipathUntil) multipathN else 0.0
                    val mpE = if (t < multipathUntil) multipathE else 0.0
                    val (lat, lon) = Wgs84.offset(o.startLat, o.startLon, posN + posErr[0] + mpN, posE + posErr[1] + mpE)
                    var speed = abs(gnssLagState[0] + rGnss.gaussian(params.gnssSpeedSigma))
                    if (spikeNext) {
                        speed += 10.0
                        spikeNext = false
                    }
                    val courseSigma = atan(params.gnssSpeedSigma / max(vhNow, 0.3))
                    val course = if (vhNow > 0.5) wrapTwoPi(psi + rGnss.gaussian(courseSigma)) else null
                    val latency = if (rGnss.nextDouble() < 0.03) rGnss.uniform(0.3, o.gnssLatencyRareMaxS) else rGnss.uniform(0.05, o.gnssLatencyMaxS)
                    val arrival = max(lastGnssArrival + 1, tNs + (latency * 1e9).roundToLong())
                    lastGnssArrival = arrival
                    val hAcc = 1.51 * params.gnssPosSigma * rGnss.uniform(0.8, 1.2)
                    val vAcc = params.gnssAltSigma * rGnss.uniform(0.8, 1.2)
                    val altTrue = alt + posErr[2]
                    pending.add(
                        arrival,
                        GnssFix(
                            tNs = tNs,
                            utcMs = (tNs + o.bootToUtcNs) / 1_000_000L,
                            lat = lat, lon = lon,
                            altEllM = altTrue - 86.0, altMslM = altTrue,
                            hAccM = hAcc, vAccM = vAcc,
                            speedMps = speed, speedAccMps = params.gnssSpeedSigma * rGnss.uniform(0.8, 1.3),
                            courseRad = course, courseAccRad = course?.let { courseSigma },
                            satellitesUsed = 12 + rGnss.nextInt(8), isMock = false,
                        ),
                    )
                }
            }

            // ---- barometer at 10 Hz
            if (o.baro && t >= nextBaroS) {
                nextBaroS += 0.1
                val pStatic = 101325.0 * (1 - alt / 44330.77).pow(1 / 0.190263)
                val dynamic = o.baroDynamicCoefficient * 0.5 * 1.15 * vhNow * vhNow
                val drift = 30.0 * sin(2 * PI * t / 7200.0)
                pending.add(tNs + 30_000_000L, BaroSample(tNs, pStatic - dynamic + drift + rNoise.gaussian(2.0)))
            }

            // ---- truth at 20 Hz
            if (t >= nextTruthS) {
                nextTruthS += 0.05
                val (lat, lon) = Wgs84.offset(o.startLat, o.startLon, posN, posE)
                truth.add(
                    tS = t, speed = vhNow, yawRate = if (crashNow != null) 0.0 else vhNow * kappa,
                    leanEff = kin.effective, leanChassis = kin.chassis,
                    longAccel = a * cos(theta) - v * sin(theta) * kin.pitchRate,
                    latAccel = if (crashNow != null) 0.0 else vhNow * vhNow * kappa,
                    distance = dist, lat = lat, lon = lon, alt = alt, placement = placement,
                )
                truth.downPhone.add(qEp.inverseRotate(Vec3.Z))
            }

            // ---- deliver everything that has arrived by now
            val nowNs = tNs
            pending.drainUpTo(nowNs) { s ->
                when (s) {
                    is AccelSample -> sink.onAccel(s)
                    is GyroSample -> sink.onGyro(s)
                    is GnssFix -> sink.onGnss(s)
                    is BaroSample -> sink.onBaro(s)
                }
            }
            sink.onClock(nowNs)
        }
        pending.drainUpTo(Long.MAX_VALUE) { s ->
            when (s) {
                is AccelSample -> sink.onAccel(s)
                is GyroSample -> sink.onGyro(s)
                is GnssFix -> sink.onGnss(s)
                is BaroSample -> sink.onBaro(s)
            }
        }
        truth.endNs = o.t0Ns + (t * 1e9).roundToLong()
        truth.crash = crash?.let { Pair(it.type, it.startS) }
        truth.params = params
        return truth
    }

    private var prevChassis = 0.0
    private var placementChange: PlacementChange? = null

    private fun currentPhoneAttitude(t: Double, v: Double, psi: Double, chassis: Double): Quaternion {
        val kin = bikeKinematics(t, v, route.accel(t))
        return Quaternion.fromEuler(psi, kin.pitch, chassis) * rider.rotation(t, chassis) * qMount
    }

    /** Bike state from the program around time t with the current speed v (v(t') ≈ v + a·(t' − t)). */
    private data class BikeKin(val effective: Double, val pitch: Double, val pitchRate: Double, val chassis: Double, val chassisRate: Double, val vh: Double, val a: Double)

    private fun bikeKinematics(t: Double, v: Double, a: Double): BikeKin {
        val lead = params.leanLeadS
        fun eff(tt: Double): Double {
            val vv = max(0.0, v + a * (tt - t))
            val th = atan(route.grade(tt))
            val vh = vv * cos(th)
            return atan(vh * vh * route.curvature(tt) / G0)
        }
        fun chassis(tt: Double): Double {
            val e = eff(tt + lead)
            return e + kotlin.math.asin(params.tyreK * sin(e))
        }
        val h = 1e-3
        val pitch = atan(route.grade(t))
        val pitchRate = (atan(route.grade(t + h)) - atan(route.grade(t - h))) / (2 * h)
        val c = chassis(t)
        val cRate = (chassis(t + h) - chassis(t - h)) / (2 * h)
        return BikeKin(eff(t + lead), pitch, pitchRate, c, cRate, v * cos(pitch), a)
    }

    /** Body angular velocity from Z-Y-X Euler rates: ω = [φ̇ − ψ̇ sinθ, θ̇ cosφ + ψ̇ cosθ sinφ, −θ̇ sinφ + ψ̇ cosθ cosφ]. */
    private fun eulerRates(k: BikeKin, psiDot: Double): Vec3 {
        val phi = k.chassis
        val th = k.pitch
        return Vec3(
            k.chassisRate - psiDot * sin(th),
            k.pitchRate * cos(phi) + psiDot * cos(th) * sin(phi),
            -k.pitchRate * sin(phi) + psiDot * cos(th) * cos(phi),
        )
    }

    private fun engineRpm(v: Double): Double {
        if (v < 0.5) return 1400.0
        val gearSpeeds = doubleArrayOf(4.0, 7.5, 11.0, 15.0, 19.0, 100.0)
        val rpmPerMps = doubleArrayOf(1100.0, 650.0, 450.0, 350.0, 290.0, 245.0)
        for (g in gearSpeeds.indices) if (v < gearSpeeds[g]) return max(1400.0, v * rpmPerMps[g])
        return v * rpmPerMps.last()
    }

    /** Road shock (bike frame, m/s²): pothole = one sine period of vertical acceleration; speed breaker slower. */
    private fun roadShock(t: Double, potholes: List<Pair<Double, Double>>, breakers: List<Pair<Double, Double>>): Vec3 {
        var z = 0.0
        val scale = if (placement == SimPlacement.MOUNTED) 1.0 else 0.5
        for ((t0, g) in potholes) {
            val tau = t - t0
            if (tau in 0.0..0.1) z += -g * G0 * scale * sin(2 * PI * tau / 0.1)
        }
        for ((t0, g) in breakers) {
            val tau = t - t0
            if (tau in 0.0..0.5) z += -g * G0 * scale * sin(2 * PI * tau / 0.5)
        }
        return Vec3(0.0, 0.0, z)
    }

    private fun roadPitchRate(t: Double, potholes: List<Pair<Double, Double>>): Double {
        var q = 0.0
        for ((t0, g) in potholes) {
            val tau = t - t0
            if (tau in 0.0..0.1) q += 1.5 * min(g, 3.0) / 3.0 * sin(2 * PI * tau / 0.1)
        }
        return q
    }

    private fun quantSat(v: Vec3, res: Double, range: Double): Vec3 {
        fun q(x: Double) = (kotlin.math.round(x / res) * res).coerceIn(-range, range)
        return Vec3(q(v.x), q(v.y), q(v.z))
    }

    private fun initialMount(p: SimPlacement, r: DeterministicRandom): Quaternion = when (p) {
        SimPlacement.MOUNTED -> {
            // Portrait on the handlebar facing the rider: phone x → bike right, y → up, z → towards the rider;
            // tilted back 15–35° and with a small random roll.
            val base = quaternionFromColumns(Vec3(0.0, 1.0, 0.0), Vec3(0.0, 0.0, -1.0), Vec3(-1.0, 0.0, 0.0))
            Quaternion.fromAxisAngle(Vec3.Y, -r.uniform(15.0, 35.0) * deg) *
                Quaternion.fromAxisAngle(Vec3.X, r.uniform(-5.0, 5.0) * deg) * base
        }
        else -> r.rotation()
    }

    companion object {
        /** Rotation whose matrix has the given columns (images of the phone x, y, z axes). Shepperd's method. */
        fun quaternionFromColumns(x: Vec3, y: Vec3, z: Vec3): Quaternion {
            val m00 = x.x; val m10 = x.y; val m20 = x.z
            val m01 = y.x; val m11 = y.y; val m21 = y.z
            val m02 = z.x; val m12 = z.y; val m22 = z.z
            val tr = m00 + m11 + m22
            return when {
                tr > 0 -> {
                    val s = sqrt(tr + 1.0) * 2
                    Quaternion(0.25 * s, (m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s)
                }
                m00 > m11 && m00 > m22 -> {
                    val s = sqrt(1.0 + m00 - m11 - m22) * 2
                    Quaternion((m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s)
                }
                m11 > m22 -> {
                    val s = sqrt(1.0 + m11 - m00 - m22) * 2
                    Quaternion((m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s)
                }
                else -> {
                    val s = sqrt(1.0 + m22 - m00 - m11) * 2
                    Quaternion((m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s)
                }
            }.normalized()
        }
    }
}
