package app.ridebuddy.core.analysis

import app.ridebuddy.core.estimation.FixRecord
import app.ridebuddy.core.estimation.PlacementParams
import app.ridebuddy.core.estimation.SpeedFilter
import app.ridebuddy.core.math.Vec3
import kotlin.math.max
import kotlin.math.sqrt

/** Smoothed speed-filter states per tick. NaN where the filter was not running. */
class SmoothedSpeed(
    val speed: DoubleArray,
    val speedSd: DoubleArray,
    val second: DoubleArray,
    val secondSd: DoubleArray,
    /** Forward specific force used per tick (NaN in GNSS-only mode). */
    val aImu: DoubleArray,
    /** True where the IMU-aided mode ran ([second] is then the bias b, otherwise the acceleration a). */
    val imuMode: BooleanArray,
)

/**
 * Post-ride speed: an offline re-run of the [SpeedFilter] over the stored ticks and GNSS fixes, followed by a
 * Rauch–Tung–Striebel fixed-interval smoother (Rauch, Tung & Striebel 1965):
 *
 *     C_k = P_k|k F_{k+1}ᵀ P_{k+1|k}⁻¹
 *     x_k|N = x_k|k + C_k (x_{k+1|N} − x_{k+1|k})
 *     P_k|N = P_k|k + C_k (P_{k+1|N} − P_{k+1|k}) C_kᵀ
 *
 * The offline pass uses information the live filter did not have yet: the final GNSS-lag estimate for every fix,
 * and — for a phone that stayed rigidly mounted — the final forward axis from the first tick. The chain is broken
 * where the state meaning changes (mode switch) and after a pause.
 */
object SpeedSmoother {
    /**
     * @param fixedAxis forward axis to use for every tick (rigid mount), or null to use the live per-tick a_imu.
     */
    fun smooth(trace: RideTrace, fixes: List<FixRecord>, lagS: Double, fixedAxis: Vec3?): SmoothedSpeed {
        val n = trace.size
        val aImu = DoubleArray(n) { i ->
            if (fixedAxis != null && !trace.hX[i].isNaN() && !trace.downX[i].isNaN()) {
                val d = Vec3(trace.downX[i], trace.downY[i], trace.downZ[i])
                val x = fixedAxis.rejectFrom(d)
                if (x.norm() > 1e-6) Vec3(trace.hX[i], trace.hY[i], trace.hZ[i]) dot x.normalized() else Double.NaN
            } else {
                trace.aImu[i]
            }
        }
        val run = filter(trace, fixes, lagS, aImu)
        return rts(trace, run, aImu)
    }

    private class Run(n: Int) {
        val xp0 = DoubleArray(n); val xp1 = DoubleArray(n)
        val pp00 = DoubleArray(n); val pp01 = DoubleArray(n); val pp11 = DoubleArray(n)
        val xf0 = DoubleArray(n); val xf1 = DoubleArray(n)
        val pf00 = DoubleArray(n); val pf01 = DoubleArray(n); val pf11 = DoubleArray(n)
        val f01 = DoubleArray(n); val f11 = DoubleArray(n)
        val valid = BooleanArray(n)
        val imu = BooleanArray(n)
        val chainBreak = BooleanArray(n)
    }

    private fun filter(trace: RideTrace, fixes: List<FixRecord>, lagS: Double, aImu: DoubleArray): Run {
        val n = trace.size
        val r = Run(n)
        val kf = SpeedFilter()
        val lagNs = (lagS * 1e9).toLong()
        // Prefix integral of a_imu·dt (NaN-free cumulative with a validity count) for lag-compensated updates.
        val cum = DoubleArray(n + 1)
        val bad = IntArray(n + 1)
        for (i in 0 until n) {
            val a = aImu[i]
            cum[i + 1] = cum[i] + if (a.isNaN()) 0.0 else a * trace.dtS[i]
            bad[i + 1] = bad[i] + if (a.isNaN()) 1 else 0
        }
        var fi = 0
        val sorted = fixes.filter { it.speedMps != null }.sortedBy { it.tNs }
        var initTick = -1
        var resets = 0
        for (k in 0 until n) {
            // Record the filtered state of the previous tick before predicting this one.
            if (k > 0) storeFiltered(r, k - 1, kf)
            val desired = if (aImu[k].isNaN()) SpeedFilter.Mode.GNSS_ONLY else SpeedFilter.Mode.IMU_AIDED
            if (kf.mode != desired) {
                kf.switchMode(desired, 0.0)
                r.chainBreak[k] = true
            }
            if (trace.has(k, TickFlags.PAUSED_BEFORE)) {
                kf.inflateSpeedVariance(4.0)
                r.chainBreak[k] = true
            }
            val params = PlacementParams.of(trace.placementAt(k))
            val axisSd = trace.axisSd[k].takeIf { it.isFinite() } ?: 0.0
            val yaw = trace.yawRaw[k].takeIf { it.isFinite() } ?: 0.0
            val mis = axisSd * kotlin.math.abs(max(0.0, kf.v) * yaw)
            val psd = sqrt(params.speedAccelPsd * params.speedAccelPsd + mis * mis)
            val wasInit = kf.initialised
            val t = kf.predict(trace.dtS[k], if (aImu[k].isNaN()) 0.0 else aImu[k], psd)
            r.valid[k] = wasInit
            if (!wasInit) r.chainBreak[k] = true
            r.imu[k] = kf.mode == SpeedFilter.Mode.IMU_AIDED
            val (p00, p01, p11) = kf.covariance()
            r.xp0[k] = kf.v; r.xp1[k] = kf.second
            r.pp00[k] = p00; r.pp01[k] = p01; r.pp11[k] = p11
            r.f01[k] = t.f01; r.f11[k] = t.f11
            // GNSS fixes between this tick and the next.
            val tk = trace.tNs[k]
            val next = if (k + 1 < n) trace.tNs[k + 1] else Long.MAX_VALUE
            while (fi < sorted.size && sorted[fi].tNs < tk) fi++
            while (fi < sorted.size && sorted[fi].tNs < next) {
                val fix = sorted[fi++]
                val z = fix.speedMps ?: continue
                if (!z.isFinite() || z < 0) continue
                val validNs = fix.tNs - lagNs
                val delayS = (tk - validNs) / 1e9
                val dv = integral(trace, cum, bad, validNs, tk) ?: ((if (aImu[k].isNaN()) 0.0 else aImu[k]) * delayS)
                val sigma = fix.speedAccMps?.takeIf { it.isFinite() && it > 0 }?.coerceAtLeast(0.1) ?: 0.5
                val before = kf.initialised
                kf.gnssUpdate(z, sigma * sigma, delayS, dv)
                if (!r.valid[k] && kf.initialised) r.chainBreak[k] = true
                if (!before && kf.initialised) initTick = k
                if (kf.resetCount != resets) {
                    // The filter restarted because its start was wrong (audit H2): the speeds since that start are not
                    // trusted, so they are left out (no max speed, no distance from them) and the chain breaks here.
                    resets = kf.resetCount
                    if (initTick >= 0) for (j in initTick until k) r.valid[j] = false
                    initTick = k
                    r.chainBreak[k] = true
                }
            }
            if (trace.has(k, TickFlags.STILL) && k % 10 == 0) kf.zeroVelocityUpdate(0.05)
        }
        if (n > 0) storeFiltered(r, n - 1, kf)
        return r
    }

    private fun storeFiltered(r: Run, k: Int, kf: SpeedFilter) {
        val (p00, p01, p11) = kf.covariance()
        r.xf0[k] = kf.v; r.xf1[k] = kf.second
        r.pf00[k] = p00; r.pf01[k] = p01; r.pf11[k] = p11
        if (kf.initialised) r.valid[k] = true
    }

    /** ∫ a_imu dt over [fromNs, toNs] using whole ticks (each tick k covers (t_{k−1}, t_k]); null if unavailable. */
    private fun integral(trace: RideTrace, cum: DoubleArray, bad: IntArray, fromNs: Long, toNs: Long): Double? {
        if (toNs < fromNs) return null
        val n = trace.size
        // First tick whose end is after fromNs, and the tick ending at toNs.
        var lo = 0
        var hi = n - 1
        while (lo < hi) {
            val mid = (lo + hi) / 2
            if (trace.tNs[mid] <= fromNs) lo = mid + 1 else hi = mid
        }
        val first = lo
        var end = first
        while (end < n && trace.tNs[end] <= toNs) end++
        if (end <= first) return 0.0
        if (bad[end] - bad[first] > 0) return null
        // Fractional first tick.
        val firstStart = trace.tNs[first] - (trace.dtS[first] * 1e9).toLong()
        val frac = ((trace.tNs[first] - max(fromNs, firstStart)).toDouble() / (trace.tNs[first] - firstStart)).coerceIn(0.0, 1.0)
        val whole = cum[end] - cum[first + 1]
        return whole + (cum[first + 1] - cum[first]) * frac
    }

    private fun rts(trace: RideTrace, r: Run, aImu: DoubleArray): SmoothedSpeed {
        val n = trace.size
        val v = DoubleArray(n) { Double.NaN }
        val vSd = DoubleArray(n) { Double.NaN }
        val s = DoubleArray(n) { Double.NaN }
        val sSd = DoubleArray(n) { Double.NaN }
        val used = DoubleArray(n) { if (r.imu[it]) aImu[it] else Double.NaN }
        if (n == 0) return SmoothedSpeed(v, vSd, s, sSd, used, r.imu)
        var xs0 = r.xf0[n - 1]; var xs1 = r.xf1[n - 1]
        var ps00 = r.pf00[n - 1]; var ps01 = r.pf01[n - 1]; var ps11 = r.pf11[n - 1]
        store(n - 1, r, xs0, xs1, ps00, ps11, v, vSd, s, sSd)
        for (k in n - 2 downTo 0) {
            val fx0 = r.xf0[k]; val fx1 = r.xf1[k]
            val f00 = r.pf00[k]; val f01 = r.pf01[k]; val f11 = r.pf11[k]
            val pp00 = r.pp00[k + 1]; val pp01 = r.pp01[k + 1]; val pp11 = r.pp11[k + 1]
            val det = pp00 * pp11 - pp01 * pp01
            if (r.chainBreak[k + 1] || !r.valid[k] || !r.valid[k + 1] || det <= 1e-18 || !det.isFinite()) {
                xs0 = fx0; xs1 = fx1; ps00 = f00; ps01 = f01; ps11 = f11
            } else {
                val a = r.f01[k + 1]
                val b = r.f11[k + 1]
                val i00 = pp11 / det; val i01 = -pp01 / det; val i11 = pp00 / det
                // P_f Fᵀ with Fᵀ = [[1, 0], [a, b]].
                val m00 = f00 + f01 * a; val m01 = f01 * b
                val m10 = f01 + f11 * a; val m11 = f11 * b
                val c00 = m00 * i00 + m01 * i01; val c01 = m00 * i01 + m01 * i11
                val c10 = m10 * i00 + m11 * i01; val c11 = m10 * i01 + m11 * i11
                val d0 = xs0 - r.xp0[k + 1]
                val d1 = xs1 - r.xp1[k + 1]
                val e00 = ps00 - pp00; val e01 = ps01 - pp01; val e11 = ps11 - pp11
                val ce00 = c00 * e00 + c01 * e01; val ce01 = c00 * e01 + c01 * e11
                val ce10 = c10 * e00 + c11 * e01; val ce11 = c10 * e01 + c11 * e11
                xs0 = fx0 + c00 * d0 + c01 * d1
                xs1 = fx1 + c10 * d0 + c11 * d1
                ps00 = (f00 + ce00 * c00 + ce01 * c01).coerceAtLeast(1e-8)
                ps01 = f01 + ce00 * c10 + ce01 * c11
                ps11 = (f11 + ce10 * c10 + ce11 * c11).coerceAtLeast(1e-10)
            }
            store(k, r, xs0, xs1, ps00, ps11, v, vSd, s, sSd)
        }
        return SmoothedSpeed(v, vSd, s, sSd, used, r.imu)
    }

    private fun store(
        k: Int, r: Run, x0: Double, x1: Double, p00: Double, p11: Double,
        v: DoubleArray, vSd: DoubleArray, s: DoubleArray, sSd: DoubleArray,
    ) {
        if (!r.valid[k]) return
        v[k] = max(0.0, x0)
        vSd[k] = sqrt(p00.coerceAtLeast(0.0))
        s[k] = x1
        sSd[k] = sqrt(p11.coerceAtLeast(0.0))
    }
}
