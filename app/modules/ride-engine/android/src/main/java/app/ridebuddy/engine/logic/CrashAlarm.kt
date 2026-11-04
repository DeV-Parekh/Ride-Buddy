package app.ridebuddy.engine.logic

/**
 * The engine's crash alarm (flag `crash_detection`, ARCHITECTURE §2.3, docs/research/engine.md §15): pure, clock
 * injected, unit-tested. Core decides *whether* there is a crash candidate (`RideProcessor.crashStatus()`); this
 * decides what the rider and the contacts experience:
 *
 * ```
 * IDLE ─candidate (or test)─▶ COUNTDOWN (30 s alarm) ─expired─▶ SENDING ─▶ SENT | COMPOSER (no SMS permission / failed)
 *            ▲                   │ "I'm OK" / riding resumed / ride stopped / flag off                 │ test: TEST_DONE
 *            └──── CANCELLED ◀───┘                                                                     ▼
 * ```
 *
 * The engine never calls core's `cancelCrashAlert()`: a cancel the `.rbr` does not record would make the phone's result
 * differ from a replay of the files (CONTRACTS §6.7). An "I'm OK" dismisses the alarm for that crash event only; core
 * stays in COUNTDOWN/ALERT until the phone moves at riding speed for 5 s, then re-arms as it does after any cancel.
 *
 * A test run ([startTest]) goes through the same countdown, sound and screens and ends in TEST_DONE with the text that
 * *would* have been sent; [Action.SendSos] is never emitted for a test.
 */
class CrashAlarm(private val countdownMs: Long = COUNTDOWN_MS) {
    enum class Phase { IDLE, COUNTDOWN, SENDING, SENT, COMPOSER, CANCELLED, TEST_DONE }

    enum class Cause { CRASH, TEST }

    enum class EndReason { USER_OK, RIDING_RESUMED, RIDE_STOPPED, FLAG_OFF, TEST_COMPLETE, SILENCED }

    /** What core says this tick (null: no ride, recovery replaying, or the flag is off). */
    data class CrashInput(val candidate: Boolean, val eventTNs: Long?, val coreState: String)

    sealed class Action {
        data class StartAlarm(val cause: Cause, val eventTNs: Long?) : Action()
        data class StopAlarm(val reason: EndReason) : Action()

        /** Countdown over without "I'm OK": send the SOS (never for a test). */
        data object SendSos : Action()

        /** "I'm OK" after an SOS went out by SMS: tell the contacts. */
        data object SendAllClear : Action()

        /** Core saw riding speed again after the SOS went out (the detector re-armed): tell the contacts. */
        data object SendMovingAgain : Action()

        /** The alarm sound stops (after [SOUND_AFTER_SOS_MS] past the SOS); the screen and notification stay. */
        data object Silence : Action()
    }

    var phase: Phase = Phase.IDLE
        private set
    var cause: Cause? = null
        private set
    var startedAtMs: Long = 0
        private set
    var endedAtMs: Long? = null
        private set
    var endReason: EndReason? = null
        private set
    var eventTNs: Long? = null
        private set

    /** How the SOS went out: numbers the radio accepted, numbers that failed. */
    var sentTo: Int = 0
        private set
    var failed: Int = 0
        private set
    private var sentAtMs: Long? = null
    private var silenced = false
    private var movingAgainSent = false

    /** The crash event the rider already answered "I'm OK" to (core keeps reporting it until riding resumes). */
    private var dismissedEventTNs: Long? = null

    val active: Boolean get() = phase == Phase.COUNTDOWN || phase == Phase.SENDING || phase == Phase.SENT || phase == Phase.COMPOSER

    fun remainingS(nowMs: Long): Int? =
        if (phase == Phase.COUNTDOWN) (((startedAtMs + countdownMs - nowMs).coerceAtLeast(0) + 999) / 1000).toInt() else null

    /** Starts a test run. False when a real alarm is in progress (a test never hides one). */
    fun startTest(nowMs: Long): Boolean {
        if (active && cause == Cause.CRASH) return false
        begin(Cause.TEST, nowMs, null)
        return true
    }

    /** Once per tick (≥ 1 Hz while armed or active). [crash] is core's view, null when there is no armed ride. */
    fun tick(nowMs: Long, crash: CrashInput?): List<Action> {
        val out = ArrayList<Action>()
        when (phase) {
            Phase.IDLE, Phase.CANCELLED, Phase.TEST_DONE -> {
                if (crash != null && crash.candidate && (crash.eventTNs == null || crash.eventTNs != dismissedEventTNs)) {
                    begin(Cause.CRASH, nowMs, crash.eventTNs)
                    out.add(Action.StartAlarm(Cause.CRASH, crash.eventTNs))
                }
                if (crash != null && !crash.candidate) dismissedEventTNs = null
            }
            Phase.COUNTDOWN -> {
                if (cause == Cause.TEST && crash != null && crash.candidate && (crash.eventTNs == null || crash.eventTNs != dismissedEventTNs)) {
                    // A real candidate during a test takes over (fresh 30 s, real SOS).
                    begin(Cause.CRASH, nowMs, crash.eventTNs)
                    out.add(Action.StartAlarm(Cause.CRASH, crash.eventTNs))
                } else if (cause == Cause.CRASH && crash != null && !crash.candidate) {
                    // Core leaves COUNTDOWN/ALERT on its own only when riding resumed (sustained riding speed).
                    end(nowMs, EndReason.RIDING_RESUMED, out)
                } else if (cause == Cause.CRASH && crash == null) {
                    // Should not happen (the service ends the alarm on stop / flag off first); keep counting.
                    if (nowMs >= startedAtMs + countdownMs) expire(out, nowMs)
                } else if (nowMs >= startedAtMs + countdownMs) {
                    expire(out, nowMs)
                }
            }
            Phase.SENDING, Phase.SENT, Phase.COMPOSER -> {
                if (!silenced && sentAtMs != null && nowMs - sentAtMs!! >= SOUND_AFTER_SOS_MS) {
                    silenced = true
                    out.add(Action.Silence)
                }
                if (phase == Phase.SENT && !movingAgainSent && crash != null && !crash.candidate) {
                    movingAgainSent = true
                    out.add(Action.SendMovingAgain)
                }
            }
        }
        return out
    }

    private fun expire(out: MutableList<Action>, nowMs: Long) {
        if (cause == Cause.TEST) {
            end(nowMs, EndReason.TEST_COMPLETE, out, terminal = Phase.TEST_DONE)
        } else {
            phase = Phase.SENDING
            sentAtMs = nowMs
            out.add(Action.SendSos)
        }
    }

    /** Result of [Action.SendSos]: how many numbers the radio accepted, failed, and whether the composer was the way out. */
    fun onSosResult(sent: Int, failedCount: Int, composer: Boolean) {
        if (phase != Phase.SENDING) return
        sentTo = sent
        failed = failedCount
        phase = if (composer || sent == 0) Phase.COMPOSER else Phase.SENT
    }

    /** "I'm OK" (alarm screen, notification action or the app). */
    fun userOk(nowMs: Long): List<Action> {
        val out = ArrayList<Action>()
        when (phase) {
            Phase.COUNTDOWN -> {
                if (cause == Cause.CRASH) dismissedEventTNs = eventTNs
                end(nowMs, EndReason.USER_OK, out)
            }
            Phase.SENT -> {
                dismissedEventTNs = eventTNs
                out.add(Action.SendAllClear)
                end(nowMs, EndReason.USER_OK, out)
            }
            Phase.SENDING, Phase.COMPOSER -> {
                dismissedEventTNs = eventTNs
                end(nowMs, EndReason.USER_OK, out)
            }
            else -> Unit
        }
        return out
    }

    /**
     * The ride stopped (only the rider stops a ride, with a long press) or the flag was switched off: a real alarm ends.
     * A test is not tied to a ride or the flag and runs to its end.
     */
    fun abort(nowMs: Long, reason: EndReason): List<Action> {
        val out = ArrayList<Action>()
        if (active && cause == Cause.CRASH) end(nowMs, reason, out)
        return out
    }

    private fun begin(c: Cause, nowMs: Long, event: Long?) {
        phase = Phase.COUNTDOWN
        cause = c
        startedAtMs = nowMs
        endedAtMs = null
        endReason = null
        eventTNs = event
        sentTo = 0
        failed = 0
        sentAtMs = null
        silenced = false
        movingAgainSent = false
    }

    private fun end(nowMs: Long, reason: EndReason, out: MutableList<Action>, terminal: Phase = Phase.CANCELLED) {
        phase = terminal
        endedAtMs = nowMs
        endReason = reason
        out.add(Action.StopAlarm(reason))
    }

    companion object {
        const val COUNTDOWN_MS = 30_000L

        /** The alarm keeps sounding this long after the SOS (helps people nearby find the rider), then goes quiet. */
        const val SOUND_AFTER_SOS_MS = 120_000L
    }
}
