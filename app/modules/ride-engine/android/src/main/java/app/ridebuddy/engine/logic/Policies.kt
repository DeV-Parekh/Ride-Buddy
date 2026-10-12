package app.ridebuddy.engine.logic

import java.security.SecureRandom

/** UUIDv7 (RFC 9562): 48-bit Unix ms, version 7, 74 random bits. Time-ordered, so ride folders sort by start. */
object Uuid7 {
    private val random = SecureRandom()

    fun generate(unixMs: Long, rnd: (ByteArray) -> Unit = { random.nextBytes(it) }): String {
        val b = ByteArray(16)
        rnd(b)
        for (i in 0 until 6) b[i] = (unixMs ushr (8 * (5 - i))).toByte()
        b[6] = ((b[6].toInt() and 0x0F) or 0x70).toByte()
        b[8] = ((b[8].toInt() and 0x3F) or 0x80).toByte()
        val hex = b.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}"
    }

    private val PATTERN = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

    /** True for a lowercase canonical UUID (what the engine writes); used to reject path tricks in ride ids. */
    fun isValid(id: String): Boolean = PATTERN.matches(id)
}

/** Segment rollover (CONTRACTS §6: every 30 min of recording or 16 MiB, whichever comes first). */
class SegmentPolicy(val maxDurationNs: Long = 30L * 60 * 1_000_000_000, val maxBytes: Long = 16L * 1024 * 1024) {
    fun shouldRoll(segmentStartNs: Long, nowNs: Long, segmentBytes: Long): Boolean =
        nowNs - segmentStartNs >= maxDurationNs || segmentBytes >= maxBytes
}

/** ROM families the battery guide knows (PHASE2_PLAN §2.7). */
enum class RomFamily { HYPEROS, MIUI, COLOROS, FUNTOUCH, ONEUI, OTHER }

data class RomInfo(val family: RomFamily, val name: String?, val version: String?) {
    fun toJson() = J.obj("family" to family.name, "name" to name, "version" to version)
}

/**
 * ROM detection from `Build.MANUFACTURER`/`BRAND` and system properties (docs/research/engine.md §2.3). The property names
 * are community knowledge and unverified on current builds, so a miss falls back to the manufacturer, then OTHER.
 */
object RomDetector {
    /** The properties [detect] reads (the Android side fetches exactly these with `getprop`). */
    val PROPERTIES = listOf(
        "ro.mi.os.version.name", "ro.mi.os.version.code", "ro.miui.ui.version.name", "ro.build.version.opporom",
        "ro.build.version.oplusrom", "ro.vivo.os.version", "ro.vivo.os.name", "ro.build.version.oneui",
    )

    fun detect(manufacturer: String, brand: String, props: Map<String, String>): RomInfo {
        fun p(k: String) = props[k]?.trim()?.takeIf { it.isNotEmpty() }
        val maker = "${manufacturer.lowercase()} ${brand.lowercase()}"
        p("ro.mi.os.version.name")?.let { return RomInfo(RomFamily.HYPEROS, "HyperOS", it) }
        p("ro.mi.os.version.code")?.let { return RomInfo(RomFamily.HYPEROS, "HyperOS", it) }
        p("ro.miui.ui.version.name")?.let { return RomInfo(RomFamily.MIUI, "MIUI", it) }
        (p("ro.build.version.oplusrom") ?: p("ro.build.version.opporom"))?.let { return RomInfo(RomFamily.COLOROS, "ColorOS", it) }
        p("ro.vivo.os.version")?.let { return RomInfo(RomFamily.FUNTOUCH, p("ro.vivo.os.name") ?: "Funtouch OS", it) }
        p("ro.build.version.oneui")?.let { return RomInfo(RomFamily.ONEUI, "One UI", oneUiVersion(it)) }
        return when {
            listOf("xiaomi", "redmi", "poco").any { it in maker } -> RomInfo(RomFamily.MIUI, null, null)
            listOf("oppo", "realme", "oneplus").any { it in maker } -> RomInfo(RomFamily.COLOROS, null, null)
            listOf("vivo", "iqoo").any { it in maker } -> RomInfo(RomFamily.FUNTOUCH, null, null)
            "samsung" in maker -> RomInfo(RomFamily.ONEUI, null, null)
            else -> RomInfo(RomFamily.OTHER, null, null)
        }
    }

    /** `ro.build.version.oneui` is an integer like 60100 → "6.1". */
    private fun oneUiVersion(raw: String): String {
        val n = raw.toIntOrNull() ?: return raw
        return "${n / 10000}.${(n / 100) % 100}"
    }
}

/**
 * Live-metrics pacing: the engine computes live metrics at 10 Hz and sends at most [rateHz] per second while JS
 * observes (PHASE2_PLAN §1.3).
 */
class LiveThrottle(rateHz: Int = 5) {
    var rateHz: Int = rateHz
        set(value) {
            require(value in StartRideOptions.LIVE_RATES) { "live rate must be 1, 2 or 5" }
            field = value
        }
    private var nextSlotNs = Long.MIN_VALUE

    /**
     * True when a snapshot at [nowNs] may be sent (and takes the slot). Slots are a fixed grid of 1/[rateHz], so the
     * long-run rate never exceeds [rateHz]; 10 % tolerance keeps a jittery 10 Hz producer from missing every other
     * slot, and a pause in polling does not cause a burst afterwards.
     */
    fun admit(nowNs: Long): Boolean {
        val period = 1_000_000_000L / rateHz
        val tolerance = period / 10
        if (nextSlotNs != Long.MIN_VALUE && nowNs < nextSlotNs - tolerance) return false
        nextSlotNs = if (nextSlotNs == Long.MIN_VALUE) nowNs + period else maxOf(nextSlotNs + period, nowNs - tolerance + period)
        return true
    }

    fun reset() {
        nextSlotNs = Long.MIN_VALUE
    }
}

/** Free-storage thresholds (PHASE2_PLAN §1.3 `low_storage`, §1.4 `STORAGE_LOW`). */
object StorageBudget {
    const val WARN_FREE_BYTES = 300L * 1024 * 1024
    const val CRITICAL_FREE_BYTES = 100L * 1024 * 1024
    const val DEFAULT_MAX_RAW_BYTES = 2L * 1024 * 1024 * 1024
    const val MIN_MAX_RAW_BYTES = 64L * 1024 * 1024

    class RawRide(val rideId: String, val startedAtUtcMs: Long, val bytes: Long, val deletable: Boolean)

    /**
     * Which raw rides to delete so the total is ≤ [maxBytes]: the oldest deletable ones first (finalized and
     * acknowledged, never the active ride). Rides that are not deletable are never chosen, even if the budget stays over.
     */
    fun toDelete(rides: List<RawRide>, maxBytes: Long): List<String> {
        var total = rides.sumOf { it.bytes }
        val out = ArrayList<String>()
        for (r in rides.filter { it.deletable }.sortedWith(compareBy({ it.startedAtUtcMs }, { it.rideId }))) {
            if (total <= maxBytes) break
            out.add(r.rideId)
            total -= r.bytes
        }
        return out
    }
}
