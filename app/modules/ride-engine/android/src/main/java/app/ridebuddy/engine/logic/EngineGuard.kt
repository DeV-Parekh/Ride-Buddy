package app.ridebuddy.engine.logic

/**
 * Keeps one bad sample or one failing periodic step from killing the `:engine` process mid-ride (audit-engine E2).
 *
 * An exception thrown out of a `Handler` callback on the `rb-engine` thread is uncaught: Android kills the whole
 * process, the recording stops and at best comes back through a sticky restart + replay (which would hit the same
 * input again). [run] catches [Exception] (not [Error]: out-of-memory must still end the process), counts it per call
 * site and reports the first one of each site, then every [reportEvery]-th, so a fault that repeats at 200 Hz cannot
 * flood the log.
 */
class EngineGuard(private val reportEvery: Long = 1000, private val report: (where: String, count: Long, e: Exception) -> Unit) {
    private val counts = HashMap<String, Long>()

    /** Total exceptions caught so far. */
    var total: Long = 0
        private set

    /** Runs [block]; returns false (after reporting) when it threw. */
    inline fun run(where: String, block: () -> Unit): Boolean = try {
        block()
        true
    } catch (e: Exception) {
        caught(where, e)
        false
    }

    /** Counts and (rate-limited) reports [e] thrown at [where]. Public for the inline [run]. */
    fun caught(where: String, e: Exception) {
        total++
        val n = (counts[where] ?: 0L) + 1
        counts[where] = n
        if (n == 1L || n % reportEvery == 0L) {
            try {
                report(where, n, e)
            } catch (ignored: Exception) {
                // reporting must never throw
            }
        }
    }

    /** Exceptions per call site (for the `sensor_health` diagnostics line). */
    fun counts(): Map<String, Long> = HashMap(counts)
}
