package app.ridebuddy.engine.crash

import android.os.Handler
import android.os.Looper
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Process-wide link between the [CrashAlarmController] (in `RideRecordingService`, `:engine`) and the
 * [CrashAlarmActivity] (also `:engine`). The activity renders [state] and calls [userOk]; it never touches the
 * controller's thread directly.
 */
object CrashAlarmHub {
    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(JsonObject) -> Unit>()

    /** The latest alarm snapshot (`CrashAlarmState` JSON, RideEngine.types.ts), or null when the service is gone. */
    @Volatile
    var state: JsonObject? = null
        private set

    @Volatile
    internal var controller: CrashAlarmController? = null

    fun publish(s: JsonObject) {
        state = s
        main.post { for (l in listeners) l(s) }
    }

    fun addListener(l: (JsonObject) -> Unit) {
        listeners.add(l)
    }

    fun removeListener(l: (JsonObject) -> Unit) {
        listeners.remove(l)
    }

    /** "I'm OK" from the alarm screen. False when no controller is alive (the activity then just closes). */
    fun userOk(source: String): Boolean {
        val c = controller ?: return false
        c.userOk(source)
        return true
    }

    internal fun detach(c: CrashAlarmController) {
        if (controller === c) controller = null
    }
}
