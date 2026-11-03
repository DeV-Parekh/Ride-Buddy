package app.ridebuddy.core.analysis

import app.ridebuddy.core.estimation.FixRecord
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.LightBucket
import app.ridebuddy.core.model.LightSummary
import app.ridebuddy.core.model.LightTransition
import app.ridebuddy.core.model.MeasuredValue
import app.ridebuddy.core.model.SunState
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tan

/**
 * Solar position by the NOAA Solar Calculator equations (gml.noaa.gov/grad/solcalc/calcdetails.html), which are the
 * low-precision series of Meeus, *Astronomical Algorithms* (2nd ed.) ch. 25 and 28. Accuracy of the elevation is
 * ≈ 0.01° for 1950–2050, i.e. sunrise and sunset within about a minute between ±72° latitude (NOAA). UT is used for
 * TD (ΔT ≈ 69 s shifts the Sun by < 0.001°).
 */
object SolarPosition {
    private const val RAD = PI / 180

    /** Julian century from J2000.0 for an epoch-millisecond UTC instant. */
    fun julianCentury(utcMs: Long): Double = (utcMs / 86_400_000.0 + 2_440_587.5 - 2_451_545.0) / 36_525.0

    private class Sun(val declRad: Double, val eqTimeMin: Double)

    private fun sun(utcMs: Long): Sun {
        val jc = julianCentury(utcMs)
        val l0 = mod360(280.46646 + jc * (36000.76983 + jc * 0.0003032))
        val m = 357.52911 + jc * (35999.05029 - 0.0001537 * jc)
        val e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc)
        val c = sin(m * RAD) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
            sin(2 * m * RAD) * (0.019993 - 0.000101 * jc) + sin(3 * m * RAD) * 0.000289
        val trueLong = l0 + c
        val omega = 125.04 - 1934.136 * jc
        val appLong = trueLong - 0.00569 - 0.00478 * sin(omega * RAD)
        val meanObliq = 23 + (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60
        val obliq = meanObliq + 0.00256 * cos(omega * RAD)
        val decl = asin(sin(obliq * RAD) * sin(appLong * RAD))
        val y = tan(obliq * RAD / 2).let { it * it }
        val eq = y * sin(2 * l0 * RAD) - 2 * e * sin(m * RAD) + 4 * e * y * sin(m * RAD) * cos(2 * l0 * RAD) -
            0.5 * y * y * sin(4 * l0 * RAD) - 1.25 * e * e * sin(2 * m * RAD)
        return Sun(decl, 4 * eq / RAD)
    }

    /** Apparent solar declination (degrees). */
    fun declinationDeg(utcMs: Long): Double = sun(utcMs).declRad / RAD

    /** Equation of time (minutes): apparent minus mean solar time. */
    fun equationOfTimeMin(utcMs: Long): Double = sun(utcMs).eqTimeMin

    /** Geometric (unrefracted) elevation of the Sun's centre above the horizon (degrees), longitude east positive. */
    fun elevationDeg(utcMs: Long, latDeg: Double, lonDeg: Double): Double {
        val s = sun(utcMs)
        val dayMs = utcMs - floor(utcMs / 86_400_000.0).toLong() * 86_400_000L
        val minutes = dayMs / 60_000.0
        val trueSolar = mod(minutes + s.eqTimeMin + 4 * lonDeg, 1440.0)
        val hourAngle = if (trueSolar / 4 < 0) trueSolar / 4 + 180 else trueSolar / 4 - 180
        val cosZ = sin(latDeg * RAD) * sin(s.declRad) + cos(latDeg * RAD) * cos(s.declRad) * cos(hourAngle * RAD)
        return 90 - acos(cosZ.coerceIn(-1.0, 1.0)) / RAD
    }

    /**
     * Sun state for an unrefracted elevation: DAY above −0.833° (upper limb on the horizon with standard refraction,
     * the sunrise/sunset definition), CIVIL_TWILIGHT down to −6°, NIGHT below.
     */
    fun state(elevationDeg: Double): SunState = when {
        elevationDeg > SUNRISE_ELEVATION_DEG -> SunState.DAY
        elevationDeg > CIVIL_TWILIGHT_ELEVATION_DEG -> SunState.CIVIL_TWILIGHT
        else -> SunState.NIGHT
    }

    const val SUNRISE_ELEVATION_DEG = -0.833
    const val CIVIL_TWILIGHT_ELEVATION_DEG = -6.0

    private fun mod360(x: Double) = mod(x, 360.0)
    private fun mod(x: Double, m: Double): Double = x - m * floor(x / m)
}

/**
 * Day / civil twilight / night riding (feature A8, docs/research/features.md §3.10). Every tick is classified by the
 * solar elevation at its UTC time and the nearest accepted GNSS position; moving time and distance are summed per
 * state. Distance is the ride's own distance split in proportion to Σ v·dt per state, so the three buckets add up to
 * `summary.distanceM`.
 */
internal object LightAnalyzer {
    /** 1σ of the instant the Sun crosses a threshold (NOAA: sunrise/sunset within ≈ 1 min; refraction varies). */
    const val BOUNDARY_SD_S = 60.0

    /** A tick further than this from any position fix is unclassified (the Sun's time shifts 4 min per degree of longitude). */
    const val MAX_POSITION_AGE_NS = 1_800_000_000_000L

    /** Earliest plausible GNSS UTC (2020-01-01); anything earlier is a receiver without a time fix. */
    private const val MIN_UTC_MS = 1_577_836_800_000L
    private const val MAX_UTC_MS = 4_102_444_800_000L // 2100-01-01
    private const val MAX_TRANSITIONS = 12

    fun analyze(
        tr: RideTrace,
        moving: BooleanArray,
        speed: DoubleArray,
        positions: List<FixRecord>,
        bootToUtcNs: Long,
        startNs: Long,
        distance: MeasuredValue,
        mock: Boolean,
    ): LightSummary? {
        val n = tr.size
        if (n == 0 || positions.isEmpty()) return null
        val firstUtc = (tr.tNs[0] + bootToUtcNs) / 1_000_000L
        if (firstUtc !in MIN_UTC_MS..MAX_UTC_MS) return null

        val time = DoubleArray(3)
        val weight = DoubleArray(3)
        var unknownS = 0.0
        val adjacent = IntArray(3) // transitions bounding each state while moving
        val transitionSpeedVar = DoubleArray(3) // Σ (v·σ_t)² of those transitions
        val transitions = ArrayList<LightTransition>()
        var startState: SunState? = null
        var prevState: SunState? = null
        var maxAbsLat = 0.0
        var fix = 0
        var cachedSecond = Long.MIN_VALUE
        var cachedFix = -1
        var cachedState: SunState? = null
        for (i in 0 until n) {
            val t = tr.tNs[i]
            while (fix + 1 < positions.size && abs(positions[fix + 1].tNs - t) <= abs(positions[fix].tNs - t)) fix++
            val pos = positions[fix]
            val state: SunState? = if (abs(pos.tNs - t) > MAX_POSITION_AGE_NS) {
                null
            } else {
                val utcMs = (t + bootToUtcNs) / 1_000_000L
                val second = utcMs / 1000
                if (second != cachedSecond || fix != cachedFix) {
                    cachedSecond = second
                    cachedFix = fix
                    cachedState = SolarPosition.state(SolarPosition.elevationDeg(utcMs, pos.lat, pos.lon))
                    maxAbsLat = maxOf(maxAbsLat, abs(pos.lat))
                }
                cachedState
            }
            if (state != null) {
                if (startState == null) startState = state
                if (prevState != null && state != prevState) {
                    if (transitions.size < MAX_TRANSITIONS) transitions.add(LightTransition(round3((t - startNs) / 1e9), state))
                    if (moving[i]) {
                        val v = speed[i].takeIf { it.isFinite() } ?: 0.0
                        for (s in listOf(prevState, state)) {
                            adjacent[s.ordinal]++
                            transitionSpeedVar[s.ordinal] += sq(v * BOUNDARY_SD_S)
                        }
                    }
                }
                prevState = state
            }
            if (!moving[i]) continue
            val dt = tr.dtS[i]
            if (state == null) {
                unknownS += dt
                continue
            }
            time[state.ordinal] += dt
            val v = speed[i]
            if (v.isFinite() && v > 0) weight[state.ordinal] += v * dt
        }
        if (startState == null) return null

        var confidence = if (maxAbsLat > 72.0) Confidence.MEDIUM else Confidence.HIGH
        if (mock) confidence = Confidence.LOW
        val totalW = weight.sum()
        val d = distance.value
        fun bucket(s: SunState): LightBucket {
            val k = s.ordinal
            val timeSd = BOUNDARY_SD_S * sqrt(adjacent[k].toDouble())
            val timeMv = MeasuredValue.of(round1(time[k]), confidence, round1(minOf(timeSd, time[k] + timeSd)))
            val distMv = if (d == null || totalW <= 0) {
                if (d != null && totalW <= 0) MeasuredValue.of(0.0, confidence, 0.0) else MeasuredValue.UNAVAILABLE
            } else {
                val share = weight[k] / totalW
                val sd = sqrt(sq(share * (distance.sd ?: 0.0)) + transitionSpeedVar[k])
                MeasuredValue.of(round1(d * share), confidence.cap(distance.confidence), round1(sd))
            }
            return LightBucket(timeMv, distMv)
        }
        return LightSummary(
            confidence = confidence,
            day = bucket(SunState.DAY),
            civilTwilight = bucket(SunState.CIVIL_TWILIGHT),
            night = bucket(SunState.NIGHT),
            unknownMovingTimeS = round1(unknownS),
            startState = startState,
            transitions = transitions,
        )
    }

    private fun sq(x: Double) = x * x
    private fun round1(x: Double) = kotlin.math.round(x * 10) / 10
    private fun round3(x: Double) = kotlin.math.round(x * 1000) / 1000
}
