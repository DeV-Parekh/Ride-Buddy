package app.ridebuddy.core.math

import kotlin.math.PI
import kotlin.math.floor

const val TWO_PI = 2.0 * PI

/** Standard gravity g₀ (m/s²), CONTRACTS §1.1. */
const val G0 = 9.80665

fun Double.degToRad() = this * PI / 180.0
fun Double.radToDeg() = this * 180.0 / PI

/** Wrap an angle to (−π, π]. */
fun wrapPi(a: Double): Double {
    var r = a - TWO_PI * floor((a + PI) / TWO_PI)
    if (r <= -PI) r += TWO_PI
    return r
}

/** Wrap an angle to [0, 2π). */
fun wrapTwoPi(a: Double): Double {
    val r = a - TWO_PI * floor(a / TWO_PI)
    return if (r >= TWO_PI) 0.0 else r
}

fun nsToS(ns: Long): Double = ns / 1e9
fun sToNs(s: Double): Long = kotlin.math.round(s * 1e9).toLong()
