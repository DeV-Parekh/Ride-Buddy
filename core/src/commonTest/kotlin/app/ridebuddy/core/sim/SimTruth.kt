package app.ridebuddy.core.sim

import app.ridebuddy.core.math.Quaternion
import kotlin.math.abs

/** Ground truth recorded by the simulator at 20 Hz, plus the program annotations. */
class SimTruth(val t0Ns: Long, val route: Route) {
    val tS = ArrayList<Double>()
    val speed = ArrayList<Double>()
    val yawRate = ArrayList<Double>()
    val leanEff = ArrayList<Double>()
    val leanChassis = ArrayList<Double>()
    val longAccel = ArrayList<Double>()
    val latAccel = ArrayList<Double>()
    val distance = ArrayList<Double>()
    val lat = ArrayList<Double>()
    val lon = ArrayList<Double>()
    val alt = ArrayList<Double>()
    val placement = ArrayList<SimPlacement>()

    /** True down unit vector in the phone frame (what the attitude filter estimates). */
    val downPhone = ArrayList<app.ridebuddy.core.math.Vec3>()
    val eventTimes = ArrayList<Pair<SimEventType, Double>>()
    var endNs = 0L
    var crash: Pair<SimEventType, Double>? = null
    var lastPhoneAttitude: Quaternion = Quaternion.IDENTITY
    lateinit var params: SensorParams

    fun add(
        tS: Double, speed: Double, yawRate: Double, leanEff: Double, leanChassis: Double, longAccel: Double,
        latAccel: Double, distance: Double, lat: Double, lon: Double, alt: Double, placement: SimPlacement,
    ) {
        this.tS.add(tS); this.speed.add(speed); this.yawRate.add(yawRate); this.leanEff.add(leanEff)
        this.leanChassis.add(leanChassis); this.longAccel.add(longAccel); this.latAccel.add(latAccel)
        this.distance.add(distance); this.lat.add(lat); this.lon.add(lon); this.alt.add(alt); this.placement.add(placement)
    }

    fun nsAt(s: Double): Long = t0Ns + (s * 1e9).toLong()
    fun sAt(ns: Long): Double = (ns - t0Ns) / 1e9

    /** Index of the truth sample nearest to time [s] (seconds from the program start). */
    fun indexAt(s: Double): Int {
        var lo = 0
        var hi = tS.size - 1
        while (hi - lo > 1) {
            val mid = (lo + hi) / 2
            if (tS[mid] <= s) lo = mid else hi = mid
        }
        return if (abs(tS[lo] - s) <= abs(tS[hi] - s)) lo else hi
    }

    fun at(series: List<Double>, s: Double): Double = series[indexAt(s)]

    val totalDistance get() = distance.lastOrNull() ?: 0.0

    /** Elevation gain/loss of the true altitude profile (no dead-band needed: it is noise-free). */
    fun elevationGainLoss(): Pair<Double, Double> {
        var gain = 0.0
        var loss = 0.0
        for (i in 1 until alt.size) {
            val d = alt[i] - alt[i - 1]
            if (d > 0) gain += d else loss -= d
        }
        return Pair(gain, loss)
    }
}
