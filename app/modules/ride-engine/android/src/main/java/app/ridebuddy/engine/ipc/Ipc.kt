package app.ridebuddy.engine.ipc

/**
 * Messenger protocol between the Expo module (UI process) and `RideRecordingService` (`:engine`), PHASE2_PLAN D1 and
 * research §5.2. Requests carry an id and small strings; replies echo the id. Big payloads (results, journals) never
 * cross Binder: the UI process reads them from the ride folders (research R5).
 */
object Ipc {
    // UI → engine
    const val MSG_REGISTER = 1
    const val MSG_UNREGISTER = 2
    const val MSG_REQUEST = 3
    const val MSG_LIVE_SUBSCRIBE = 4

    // engine → UI
    const val MSG_REPLY = 100
    const val MSG_EVENT = 101

    // Request operations (KEY_OP)
    const val OP_PAUSE = "pause"
    const val OP_RESUME = "resume"
    const val OP_STOP = "stop"
    const val OP_ACTIVE = "active"
    const val OP_STATE = "state"
    const val OP_LIVE_RATE = "liveRate"
    const val OP_FLAGS = "flags"
    const val OP_ACK = "ack"
    const val OP_UNFINISHED = "unfinished"
    const val OP_FINALIZE = "finalize"
    const val OP_DISCARD = "discard"
    const val OP_REANALYZE = "reanalyze"
    const val OP_DELETE_RAW = "deleteRaw"
    const val OP_RETENTION = "retention"
    const val OP_OBD_SCAN = "obdScan"
    const val OP_OBD_CONNECT = "obdConnect"
    const val OP_OBD_DISCONNECT = "obdDisconnect"
    const val OP_OBD_STATUS = "obdStatus"
    const val OP_OBD_DTCS = "obdDtcs"

    // Crash alarm and OBD live snapshot (2026-11-04, additive; research engine.md §15–§16)
    const val OP_CRASH_TEST = "crashTest"
    const val OP_CRASH_OK = "crashOk"
    const val OP_CRASH_STATE = "crashState"
    const val OP_OBD_LIVE = "obdLive"

    // Bundle keys
    const val KEY_ID = "id"
    const val KEY_OP = "op"
    const val KEY_ARG = "arg"
    const val KEY_ARG2 = "arg2"
    /** Third argument, absent for every op but [OP_REANALYZE] (its bike override JSON, engine.md §14). */
    const val KEY_ARG3 = "arg3"
    const val KEY_OK = "ok"
    const val KEY_RESULT = "result"
    const val KEY_CODE = "code"
    const val KEY_MESSAGE = "message"
    const val KEY_EVENT = "event"
    const val KEY_JSON = "json"

    // Service intents (start/resume must come from the visible app: the FGS-from-foreground rule)
    const val ACTION_START = "app.ridebuddy.engine.action.START"
    const val ACTION_RESUME_UNFINISHED = "app.ridebuddy.engine.action.RESUME_UNFINISHED"
    const val ACTION_REFRESH = "app.ridebuddy.engine.action.REFRESH"
    const val ACTION_NOTIF_PAUSE = "app.ridebuddy.engine.action.NOTIF_PAUSE"
    const val ACTION_NOTIF_RESUME = "app.ridebuddy.engine.action.NOTIF_RESUME"
    /** "I'm OK" on the crash alarm notification. */
    const val ACTION_CRASH_OK = "app.ridebuddy.engine.action.CRASH_OK"
    const val EXTRA_REQUEST_ID = "app.ridebuddy.engine.extra.REQUEST_ID"
    const val EXTRA_OPTIONS = "app.ridebuddy.engine.extra.OPTIONS"
    const val EXTRA_RIDE_ID = "app.ridebuddy.engine.extra.RIDE_ID"

    // Events (names = the JS event names)
    const val EVENT_LIVE = "onLiveMetrics"
    const val EVENT_STATE = "onRideState"
    const val EVENT_WARNING = "onWarning"
    const val EVENT_FINISHED = "onRideFinished"
    const val EVENT_OBD = "onObdStatus"
    const val EVENT_CRASH = "onCrashAlarm"

    /** Reply timeouts (research §5.2): 10 s, 120 s for analysis (a 3 h ride finishes in < 10 s on target phones). */
    const val TIMEOUT_MS = 10_000L
    const val LONG_TIMEOUT_MS = 120_000L
}
