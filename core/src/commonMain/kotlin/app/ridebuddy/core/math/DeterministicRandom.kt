package app.ridebuddy.core.math

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.ln
import kotlin.math.sqrt

/**
 * Seeded SplitMix64 generator (Steele, Lea & Flood 2014). Identical sequences on every platform, so replays,
 * bootstraps and simulations are deterministic (research note §1, "Determinism").
 */
class DeterministicRandom(seed: Long) {
    private var state = seed

    fun nextLong(): Long {
        state += -0x61c8864680b583ebL // 0x9E3779B97F4A7C15
        var z = state
        z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L // 0xBF58476D1CE4E5B9
        z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L // 0x94D049BB133111EB
        return z xor (z ushr 31)
    }

    /** Uniform in [0, 1). */
    fun nextDouble(): Double = (nextLong() ushr 11) * (1.0 / (1L shl 53))

    fun uniform(lo: Double, hi: Double) = lo + (hi - lo) * nextDouble()

    fun nextInt(bound: Int): Int {
        require(bound > 0)
        return ((nextLong() ushr 33) % bound).toInt()
    }

    private var spare = Double.NaN

    /** Standard normal via Box–Muller (cached pair). */
    fun gaussian(): Double {
        if (!spare.isNaN()) {
            val s = spare
            spare = Double.NaN
            return s
        }
        var u1 = nextDouble()
        while (u1 <= 1e-300) u1 = nextDouble()
        val u2 = nextDouble()
        val r = sqrt(-2.0 * ln(u1))
        spare = r * kotlin.math.sin(2 * PI * u2)
        return r * cos(2 * PI * u2)
    }

    fun gaussian(sigma: Double) = gaussian() * sigma

    /** Uniformly distributed unit vector. */
    fun unitVector(): Vec3 {
        while (true) {
            val v = Vec3(gaussian(), gaussian(), gaussian())
            val n = v.norm()
            if (n > 1e-6) return v / n
        }
    }

    /** Uniformly distributed random rotation. */
    fun rotation(): Quaternion = Quaternion(gaussian(), gaussian(), gaussian(), gaussian()).normalized()

    fun fork(): DeterministicRandom = DeterministicRandom(nextLong())
}
