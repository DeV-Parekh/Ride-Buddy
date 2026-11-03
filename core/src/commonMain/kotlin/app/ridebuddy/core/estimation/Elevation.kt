package app.ridebuddy.core.estimation

import app.ridebuddy.core.math.Matrix
import app.ridebuddy.core.model.AltRef
import app.ridebuddy.core.model.Confidence
import app.ridebuddy.core.model.ConfidenceRules
import app.ridebuddy.core.model.ElevationSource
import kotlin.math.abs
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Hysteresis (dead-band) accumulator for elevation gain/loss: a climb is counted only once the altitude has risen
 * more than [thresholdM] above the last turning point, so noise and small undulations are not summed.
 */
class HysteresisAccumulator(private var thresholdM: Double) {
    private var reference = Double.NaN
    var gainM = 0.0
        private set
    var lossM = 0.0
        private set

    fun setThreshold(t: Double) {
        thresholdM = t
    }

    fun add(altM: Double) {
        if (!altM.isFinite()) return
        if (reference.isNaN()) {
            reference = altM
            return
        }
        val d = altM - reference
        if (d > thresholdM) {
            gainM += d
            reference = altM
        } else if (d < -thresholdM) {
            lossM += -d
            reference = altM
        }
    }
}

/**
 * Median of a stream of non-negative values in O(1) per value and O(bins) per query, to a resolution of [binWidth]
 * (values above [max] fall in the last bin). Used for the median GNSS vertical accuracy, which is needed on every fix
 * and every live snapshot of rides lasting hours.
 */
class MedianHistogram(private val binWidth: Double, max: Double) {
    private val counts = LongArray((max / binWidth).toInt() + 1)
    private var total = 0L

    fun add(x: Double) {
        counts[(x / binWidth).toInt().coerceIn(0, counts.size - 1)]++
        total++
    }

    /** Median (bin centre), or null when empty. */
    fun median(): Double? {
        if (total == 0L) return null
        val half = (total + 1) / 2
        var acc = 0L
        for (i in counts.indices) {
            acc += counts[i]
            if (acc >= half) return (i + 0.5) * binWidth
        }
        return null
    }
}

/** International Standard Atmosphere pressure altitude (m) from static pressure (Pa). */
fun isaAltitudeM(pressurePa: Double, seaLevelPa: Double = 101325.0): Double =
    44330.77 * (1.0 - (pressurePa / seaLevelPa).pow(0.190263))

/** One 1 Hz elevation observation kept for the post-ride recomputation. */
data class ElevationSample(
    val tS: Double,
    val gnssAltM: Double?,
    val vAccM: Double?,
    val baroAltM: Double?,
    val speedMps: Double,
)

/** Result of the post-ride elevation computation. */
data class ElevationResult(
    val gainM: Double?,
    val lossM: Double?,
    val sdM: Double?,
    val confidence: Confidence?,
    val minAltM: Double?,
    val maxAltM: Double?,
    val altRef: AltRef,
    val source: ElevationSource,
    val dynamicPressureDetected: Boolean,
    /** v1.9: the distance-based profile the gain was summed on (input of the climb detection); null without one. */
    val profile: ElevationProfile? = null,
)

/**
 * Altitude every [stepM] of travel ([altM], in the ride's altitude reference) with the boot-clock time each grid point
 * was passed ([tS]). [sigmaM] is the 1σ altitude error of one profile point (GNSS: the ride's measured noise σ; baro:
 * the corrected barometer's), [baro] whether it comes from the barometer, [stable] whether the barometer regression
 * converged.
 */
class ElevationProfile(
    val stepM: Double,
    val altM: DoubleArray,
    /**
     * The same resampled altitude with only a ±25 m mean ([altM] is ±150 m for GNSS): segment ends and heights are read
     * here, so the wide mean does not flatten short climbs. GNSS noise is correlated over ≈ 1 min (≈ 700 m at 12 m/s),
     * so the narrower mean adds little noise. Equal to [altM] for the barometer.
     */
    val altFineM: DoubleArray,
    /** Half-width (m) of the mean in [altM]. */
    val halfWindowM: Double,
    val tS: DoubleArray,
    val sigmaM: Double,
    val baro: Boolean,
    val stable: Boolean,
    val medianVAccM: Double?,
)

/**
 * Elevation gain/loss (research §4, pitfall 5).
 *
 * GNSS-only: altitudes are smoothed with a constant-velocity Kalman filter (R = vAcc²) and summed with a
 * dead-band of max(3 m, median vAcc). With a barometer: the ISA altitude is low-passed, then the difference to
 * GNSS altitude is regressed on [1, t, v²] — a constant offset, linear weather drift and the dynamic-pressure
 * (Bernoulli) term that makes the barometer read high at speed (q = ½ρv² is 230 Pa ≈ 20 m at 20 m/s). The
 * corrected barometric altitude is summed with a 1 m dead-band.
 */
class ElevationEstimator {
    var altRef: AltRef? = null
        private set
    private val samples = ArrayList<ElevationSample>()
    private val gnssLive = HysteresisAccumulator(3.0)
    private val baroLive = HysteresisAccumulator(1.0)
    private var smoother: AltitudeSmoother? = null
    private var baroLpf = Double.NaN
    private var baroLastTS = Double.NaN
    private var baroCount = 0
    private val vAccs = MedianHistogram(VACC_BIN_M, VACC_MAX_M)
    private val regression = DriftRegression()
    private var samplesWithBaro = 0

    var latestAltM: Double? = null
        private set

    val baroAvailable get() = baroCount > 0

    /** Barometer sample (any rate). Low-passed with τ = 1 s. */
    fun onBaro(tS: Double, pressurePa: Double) {
        if (!pressurePa.isFinite() || pressurePa < 20_000 || pressurePa > 120_000) return
        val alt = isaAltitudeM(pressurePa)
        if (baroLpf.isNaN() || tS - baroLastTS > 5.0) baroLpf = alt else {
            val a = 1 - kotlin.math.exp(-(tS - baroLastTS) / 1.0)
            baroLpf += a * (alt - baroLpf)
        }
        baroLastTS = tS
        baroCount++
    }

    /**
     * One GNSS fix. [altMslM]/[altEllM] as delivered; the reference is chosen from the first fix with altitude.
     * Non-finite values are treated as absent (defence in depth: [GnssSanitizer] already clears them upstream).
     */
    fun onGnss(tS: Double, altMslMRaw: Double?, altEllMRaw: Double?, vAccMRaw: Double?, speedMps: Double) {
        val altMslM = altMslMRaw?.takeIf { it.isFinite() }
        val altEllM = altEllMRaw?.takeIf { it.isFinite() }
        val vAccM = vAccMRaw?.takeIf { it.isFinite() && it >= 0 }
        if (altRef == null) altRef = when {
            altMslM != null -> AltRef.MSL
            altEllM != null -> AltRef.ELLIPSOID
            else -> null
        }
        val alt = when (altRef) {
            AltRef.MSL -> altMslM
            AltRef.ELLIPSOID -> altEllM
            null -> null
        }
        val baro = if (!baroLpf.isNaN() && tS - baroLastTS < 2.0) baroLpf else null
        samples.add(ElevationSample(tS, alt, vAccM, baro, speedMps))
        if (baro != null) samplesWithBaro++
        if (alt != null) {
            vAccM?.takeIf { it.isFinite() && it >= 0 }?.let { vAccs.add(it) }
            val sm = smoother ?: AltitudeSmoother().also { smoother = it }
            val smoothed = sm.update(tS, alt, (vAccM ?: DEFAULT_VACC_M).coerceAtLeast(0.5))
            latestAltM = smoothed
            gnssLive.setThreshold(gnssThreshold())
            gnssLive.add(smoothed)
            if (baro != null) regression.add(tS, baro - smoothed, speedMps)
        }
        if (baro != null) {
            val corrected = baro - regression.correction(tS, speedMps)
            baroLive.add(corrected)
            if (alt == null) latestAltM = corrected
        }
    }

    fun liveSource(): ElevationSource =
        if (!baroAvailable) ElevationSource.GNSS else if (regression.dynamicDetected()) ElevationSource.FUSED else ElevationSource.BARO

    fun liveGainLoss(): Pair<Double, Double> =
        if (baroAvailable) Pair(baroLive.gainM, baroLive.lossM) else Pair(gnssLive.gainM, gnssLive.lossM)

    fun liveConfidence(): Confidence? {
        if (samples.isEmpty()) return null
        return ConfidenceRules.elevation(baroStable(), medianVAcc())
    }

    private fun medianVAcc(): Double? = vAccs.median()

    /** Live dead-band: twice the receiver's vertical accuracy (audit H3), at least 3 m. */
    private fun gnssThreshold(): Double = maxOf(3.0, 2 * (medianVAcc() ?: 3.0))

    private fun baroStable(): Boolean =
        baroAvailable && samplesWithBaro >= 0.6 * samples.size && samplesWithBaro >= 60 && regression.converged()

    /** Post-ride computation over the whole ride (uses the final drift/dynamic-pressure regression). */
    fun finish(): ElevationResult {
        val ref = altRef ?: AltRef.MSL
        val withGnss = samples.filter { it.gnssAltM != null }
        val withBaro = samples.filter { it.baroAltM != null }
        val useBaro = baroAvailable && withBaro.size >= 60 && withBaro.size >= 0.6 * samples.size
        if (!useBaro) {
            if (withGnss.size < 2) {
                return ElevationResult(null, null, null, null, null, null, ref, ElevationSource.GNSS, false)
            }
            val sm = AltitudeSmoother()
            val smoothed = withGnss.map { sm.update(it.tS, it.gnssAltM!!, (it.vAccM ?: DEFAULT_VACC_M).coerceAtLeast(0.5)) }
            // Distance-based dead-band profile with a noise-calibrated sd (audit H3, GnssOnlyElevation).
            val out = GnssOnlyElevation.compute(
                withGnss.map { it.tS }.toDoubleArray(), withGnss.map { it.gnssAltM!! }.toDoubleArray(),
                withGnss.map { it.speedMps }.toDoubleArray(), medianVAcc(),
            )
            var conf = ConfidenceRules.elevation(false, medianVAcc())
            if (out?.confidenceCap != null) conf = conf.cap(out.confidenceCap)
            val profile = out?.let {
                runCatching {
                    val fine = GnssOnlyElevation.profile(it.dist, withGnss.map { s -> s.gnssAltM!! }.toDoubleArray(), BARO_PROFILE_HALF_WINDOW_M)
                    profileOrNull(it.profile, fine, GnssOnlyElevation.HALF_WINDOW_M, it.dist, withGnss.map { s -> s.tS }.toDoubleArray(), it.noiseSigmaM, baro = false, stable = false)
                }.getOrNull()
            }
            return ElevationResult(
                out?.gainM ?: 0.0, out?.lossM ?: 0.0, out?.sdM ?: 0.0, conf, smoothed.finiteMin(), smoothed.finiteMax(), ref,
                ElevationSource.GNSS, false, profile,
            )
        }
        val reg = DriftRegression()
        val sm = AltitudeSmoother()
        for (s in samples) {
            val g = s.gnssAltM ?: continue
            val b = s.baroAltM ?: continue
            val smoothed = sm.update(s.tS, g, (s.vAccM ?: DEFAULT_VACC_M).coerceAtLeast(0.5))
            reg.add(s.tS, b - smoothed, s.speedMps, forgetting = false)
        }
        val dynamic = reg.dynamicDetected()
        val acc = HysteresisAccumulator(1.0)
        val corrected = withBaro.map { it.baroAltM!! - reg.correction(it.tS, it.speedMps) }
        // Express the barometric profile in the GNSS reference via the fitted offset.
        val offset = reg.offset()
        val absolute = corrected.map { it - offset }
        absolute.forEach { acc.add(it) }
        val stable = reg.converged()
        val conf = ConfidenceRules.elevation(stable, medianVAcc())
        val sd = 0.05 * maxOf(acc.gainM, acc.lossM) + 2.0
        // The same corrected barometric altitude, on the distance grid (light ±25 m mean: the barometer is not noisy).
        val profile = runCatching {
            val bt = withBaro.map { it.tS }.toDoubleArray()
            val dist = GnssOnlyElevation.travelled(bt, withBaro.map { it.speedMps }.toDoubleArray())
            GnssOnlyElevation.profile(dist, absolute.toDoubleArray(), BARO_PROFILE_HALF_WINDOW_M)?.let {
                profileOrNull(it, it, BARO_PROFILE_HALF_WINDOW_M, dist, bt, BARO_PROFILE_SIGMA_M, baro = true, stable = stable)
            }
        }.getOrNull()
        return ElevationResult(
            acc.gainM, acc.lossM, sd, conf, absolute.finiteMin(), absolute.finiteMax(), ref,
            if (dynamic) ElevationSource.FUSED else ElevationSource.BARO, dynamic, profile,
        )
    }

    /** Grid profile with the time each grid point was passed (inverse of the monotone distance [dist] at [t]). */
    private fun profileOrNull(
        profile: List<Double>, fine: List<Double>?, halfWindowM: Double, dist: DoubleArray, t: DoubleArray, sigma: Double, baro: Boolean, stable: Boolean,
    ): ElevationProfile? {
        if (profile.size < 2 || dist.size != t.size || dist.isEmpty() || fine == null || fine.size != profile.size) return null
        val step = GnssOnlyElevation.STEP_M
        val times = DoubleArray(profile.size)
        var k = 0
        for (i in profile.indices) {
            val s = i * step
            while (k + 1 < dist.size && dist[k + 1] < s) k++
            times[i] = if (k + 1 >= dist.size || dist[k + 1] <= dist[k]) t[k] else t[k] + (t[k + 1] - t[k]) * ((s - dist[k]) / (dist[k + 1] - dist[k])).coerceIn(0.0, 1.0)
        }
        return ElevationProfile(step, profile.toDoubleArray(), fine.toDoubleArray(), halfWindowM, times, sigma, baro, stable, medianVAcc())
    }

    private fun List<Double>.finiteMin(): Double? = filter { it.isFinite() }.minOrNull()
    private fun List<Double>.finiteMax(): Double? = filter { it.isFinite() }.maxOrNull()

    companion object {
        const val DEFAULT_VACC_M = 8.0
        /** 1σ of one point of the corrected barometric profile (research features.md §3.9: 0.3–1 m after the v² fit). */
        const val BARO_PROFILE_SIGMA_M = 1.0
        const val BARO_PROFILE_HALF_WINDOW_M = 25.0
        private const val VACC_BIN_M = 0.1
        private const val VACC_MAX_M = 100.0
    }
}

/** Constant-velocity Kalman smoother for 1 Hz GNSS altitude (process noise: vertical acceleration 0.3 m/s²/√Hz). */
private class AltitudeSmoother {
    private var h = Double.NaN
    private var rate = 0.0
    private var p00 = 0.0
    private var p01 = 0.0
    private var p11 = 0.0
    private var lastT = Double.NaN

    fun update(tS: Double, alt: Double, sd: Double): Double {
        if (h.isNaN() || tS - lastT > 30.0) {
            h = alt; rate = 0.0; p00 = sd * sd; p01 = 0.0; p11 = 1.0; lastT = tS
            return h
        }
        val dt = (tS - lastT).coerceAtLeast(1e-3)
        lastT = tS
        h += rate * dt
        val q = 0.3 * 0.3
        val n00 = p00 + 2 * dt * p01 + dt * dt * p11 + q * dt * dt * dt / 3
        val n01 = p01 + dt * p11 + q * dt * dt / 2
        val n11 = p11 + q * dt
        p00 = n00; p01 = n01; p11 = n11
        val s = p00 + sd * sd
        val k0 = p00 / s
        val k1 = p01 / s
        val e = alt - h
        h += k0 * e
        rate += k1 * e
        p00 -= k0 * k0 * s; p01 -= k0 * k1 * s; p11 -= k1 * k1 * s
        return h
    }
}

/**
 * Least squares of (baro − GNSS altitude) on [1, t, v²]: constant offset, weather drift (m/s) and
 * dynamic-pressure coefficient k (m per (m/s)²). Live it uses exponential forgetting (τ = 600 s).
 */
private class DriftRegression {
    private var a = Matrix(3, 3)
    private var y = DoubleArray(3)
    private var n = 0
    private var lastT = Double.NaN
    private var t0 = Double.NaN
    private var sse = 0.0
    private var coeffs: DoubleArray? = null

    fun add(tS: Double, diff: Double, speedMps: Double, forgetting: Boolean = true) {
        if (t0.isNaN()) t0 = tS
        if (forgetting && !lastT.isNaN()) {
            val lambda = kotlin.math.exp(-(tS - lastT) / 600.0)
            a = a * lambda
            for (i in 0 until 3) y[i] *= lambda
            sse *= lambda
        }
        lastT = tS
        val row = doubleArrayOf(1.0, (tS - t0) / 3600.0, speedMps * speedMps / 100.0)
        coeffs?.let { c -> val e = diff - (c[0] * row[0] + c[1] * row[1] + c[2] * row[2]); sse += e * e }
        for (i in 0 until 3) {
            y[i] += row[i] * diff
            for (j in 0 until 3) a[i, j] = a[i, j] + row[i] * row[j]
        }
        n++
        val m = a.copy()
        for (i in 0 until 3) m[i, i] = m[i, i] + 1e-6
        coeffs = m.solveSpd(y)
    }

    fun offset(): Double = coeffs?.get(0) ?: 0.0

    /** Altitude error attributable to drift and dynamic pressure at time t and speed v. */
    fun correction(tS: Double, speedMps: Double): Double {
        val c = coeffs ?: return 0.0
        if (n < MIN_SAMPLES) return 0.0
        val k = if (dynamicDetected()) c[2] else 0.0
        return c[1] * (tS - t0) / 3600.0 + k * speedMps * speedMps / 100.0
    }

    fun converged() = n >= MIN_SAMPLES

    /** The v² coefficient is significant (|k| > 3σ) and worth ≥ 2 m at 20 m/s. */
    fun dynamicDetected(): Boolean {
        val c = coeffs ?: return false
        if (n < MIN_SAMPLES) return false
        val m = a.copy()
        for (i in 0 until 3) m[i, i] = m[i, i] + 1e-6
        val cov = m.inverseSpd() ?: return false
        val sigma2 = (sse / maxOf(1, n - 3)).coerceAtLeast(0.25)
        val sdK = sqrt(cov[2, 2] * sigma2)
        return abs(c[2]) > 3 * sdK && abs(c[2]) * 4.0 >= 2.0
    }

    companion object {
        const val MIN_SAMPLES = 120
    }
}
