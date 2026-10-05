package app.ridebuddy.core.analysis

import app.ridebuddy.core.model.BrakingPattern

/**
 * Braking pattern of a corner (CONTRACTS §5.2). Precedence MID_CORNER > TRAIL_BRAKING > BEFORE_TURN_IN > NONE.
 *
 *  - BEFORE_TURN_IN: an event within the 5 s before entry that ends before entry;
 *  - TRAIL_BRAKING: starts before entry, continues past entry, ends at or before apex + 0.5 s;
 *  - MID_CORNER: starts after entry and before exit.
 *
 * Contract gap: an event that starts before entry and continues *beyond* apex + 0.5 s matches none of the patterns
 * literally. Core classifies it as MID_CORNER (the rider is still braking in the middle of the corner); this is
 * documented in core/README.md and reported to the coordinator.
 */
object BrakingPatterns {
    data class Interval(val startNs: Long, val endNs: Long)

    data class Classification(val pattern: BrakingPattern, val definingIndex: Int?)

    fun classify(entryNs: Long, apexNs: Long, exitNs: Long, events: List<Interval>): Classification {
        val windowStart = entryNs - BEFORE_WINDOW_NS
        val apexLimit = apexNs + APEX_GRACE_NS
        var best = BrakingPattern.NONE
        var bestIdx: Int? = null
        for ((i, e) in events.withIndex()) {
            if (e.endNs < windowStart || e.startNs > exitNs) continue
            val p = when {
                e.startNs > entryNs && e.startNs < exitNs -> BrakingPattern.MID_CORNER
                e.startNs <= entryNs && e.endNs > entryNs && e.endNs <= apexLimit -> BrakingPattern.TRAIL_BRAKING
                e.startNs <= entryNs && e.endNs > apexLimit -> BrakingPattern.MID_CORNER
                e.endNs <= entryNs -> BrakingPattern.BEFORE_TURN_IN
                else -> BrakingPattern.NONE
            }
            if (p.ordinal > best.ordinal) {
                best = p
                bestIdx = i
            }
        }
        return Classification(best, bestIdx)
    }

    const val BEFORE_WINDOW_NS = 5_000_000_000L
    const val APEX_GRACE_NS = 500_000_000L
}
