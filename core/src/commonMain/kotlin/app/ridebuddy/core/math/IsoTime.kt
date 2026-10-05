package app.ridebuddy.core.math

/**
 * ISO 8601 UTC formatting with milliseconds (CONTRACTS §1.2 `…At` fields), pure Kotlin.
 * Civil-from-days algorithm: H. Hinnant, "chrono-Compatible Low-Level Date Algorithms".
 */
object IsoTime {
    fun formatUtcMs(epochMs: Long): String {
        val days = floorDiv(epochMs, 86_400_000L)
        val msOfDay = epochMs - days * 86_400_000L
        val (y, m, d) = civilFromDays(days)
        val h = msOfDay / 3_600_000
        val mi = (msOfDay / 60_000) % 60
        val s = (msOfDay / 1000) % 60
        val ms = msOfDay % 1000
        return "${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}T${pad(h, 2)}:${pad(mi, 2)}:${pad(s, 2)}.${pad(ms, 3)}Z"
    }

    private fun civilFromDays(z0: Long): Triple<Long, Long, Long> {
        val z = z0 + 719468
        val era = floorDiv(z, 146097)
        val doe = z - era * 146097
        val yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
        val doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        val mp = (5 * doy + 2) / 153
        val d = doy - (153 * mp + 2) / 5 + 1
        val m = if (mp < 10) mp + 3 else mp - 9
        val y = yoe + era * 400 + if (m <= 2) 1 else 0
        return Triple(y, m, d)
    }

    private fun floorDiv(a: Long, b: Long): Long {
        val q = a / b
        return if ((a % b != 0L) && ((a < 0) != (b < 0))) q - 1 else q
    }

    private fun pad(v: Long, width: Int): String = v.toString().padStart(width, '0')
}
