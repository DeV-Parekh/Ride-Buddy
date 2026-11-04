package app.ridebuddy.engine.ipc

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.service.RideRecordingService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * The UI-process side of the engine IPC (research §5.2): binds `RideRecordingService` (`BIND_AUTO_CREATE`), sends
 * requests with ids and completes them from replies on its own `rb-ipc` thread. Survives the engine process dying: pending
 * calls fail with `ENGINE_UNAVAILABLE`, [onDisconnected] fires (the module turns it into `engine_disconnected`), and the
 * next call binds again. Never stops the service: unbinding leaves a recording running.
 */
class EngineClient(
    private val context: Context,
    private val onEvent: (event: String, json: String) -> Unit,
    private val onDisconnected: () -> Unit,
) {
    private class Reply(val ok: Boolean, val result: String?, val code: String?, val message: String?)

    private val thread = HandlerThread("rb-ipc").apply { start() }
    private val incoming = Messenger(object : Handler(thread.looper) {
        override fun handleMessage(msg: Message) {
            val d = msg.data ?: return
            when (msg.what) {
                Ipc.MSG_REPLY -> pending.remove(d.getInt(Ipc.KEY_ID))?.complete(
                    Reply(d.getBoolean(Ipc.KEY_OK), d.getString(Ipc.KEY_RESULT), d.getString(Ipc.KEY_CODE), d.getString(Ipc.KEY_MESSAGE)),
                )
                Ipc.MSG_EVENT -> onEvent(d.getString(Ipc.KEY_EVENT).orEmpty(), d.getString(Ipc.KEY_JSON).orEmpty())
            }
        }
    })
    private val ids = AtomicInteger((System.nanoTime() and 0x3FFFFFFF).toInt())
    private val pending = ConcurrentHashMap<Int, CompletableDeferred<Reply>>()

    @Volatile
    private var service: Messenger? = null

    @Volatile
    private var bound = false
    private var connecting: CompletableDeferred<Messenger>? = null

    @Volatile
    private var wantLive = false

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder) {
            val m = Messenger(binder)
            service = m
            send(m, Ipc.MSG_REGISTER)
            if (wantLive) send(m, Ipc.MSG_LIVE_SUBSCRIBE, arg1 = 1)
            try {
                binder.linkToDeath({ lost() }, 0)
            } catch (e: RemoteException) {
                lost()
                return
            }
            synchronized(this@EngineClient) { connecting?.complete(m) }
        }

        override fun onServiceDisconnected(name: ComponentName?) = lost()

        override fun onBindingDied(name: ComponentName?) {
            lost()
            unbindQuietly()
        }

        override fun onNullBinding(name: ComponentName?) {
            synchronized(this@EngineClient) {
                connecting?.completeExceptionally(EngineException(ErrorCode.ENGINE_UNAVAILABLE, "the engine refused the connection"))
                connecting = null
            }
        }
    }

    private fun lost() {
        if (service == null && pending.isEmpty()) return
        service = null
        val failed = EngineException(ErrorCode.ENGINE_UNAVAILABLE, "the recording engine stopped unexpectedly")
        for (id in pending.keys.toList()) pending.remove(id)?.completeExceptionally(failed)
        synchronized(this) { connecting = null }
        onDisconnected()
    }

    private fun send(to: Messenger, what: Int, data: Bundle? = null, arg1: Int = 0) {
        val m = Message.obtain(null, what)
        m.arg1 = arg1
        m.replyTo = incoming
        if (data != null) m.data = data
        to.send(m)
    }

    /** The bound service, binding first if needed (3 tries, 5 s each). */
    private suspend fun connect(): Messenger {
        service?.let { return it }
        var last: Exception? = null
        repeat(3) {
            val wait = synchronized(this) {
                connecting ?: CompletableDeferred<Messenger>().also { d ->
                    connecting = d
                    if (!bound) {
                        bound = context.bindService(Intent(context, RideRecordingService::class.java), connection, Context.BIND_AUTO_CREATE)
                        if (!bound) d.completeExceptionally(EngineException(ErrorCode.ENGINE_UNAVAILABLE, "could not bind the engine service"))
                    }
                }
            }
            try {
                return withTimeout(5_000) { wait.await() }.also { synchronized(this) { connecting = null } }
            } catch (e: TimeoutCancellationException) {
                last = e
                synchronized(this) { connecting = null }
                unbindQuietly()
            } catch (e: EngineException) {
                last = e
                unbindQuietly()
            }
        }
        throw EngineException(ErrorCode.ENGINE_UNAVAILABLE, "the recording engine is not reachable", cause = last)
    }

    private fun unbindQuietly() {
        if (!bound) return
        bound = false
        try {
            context.unbindService(connection)
        } catch (e: IllegalArgumentException) {
            // not bound
        }
    }

    /** Sends [op] and returns the reply's result string (null for "nothing"); throws the reply's error. */
    suspend fun request(op: String, arg: String? = null, arg2: String? = null, timeoutMs: Long = Ipc.TIMEOUT_MS, arg3: String? = null): String? {
        val m = connect()
        val id = ids.incrementAndGet()
        val d = CompletableDeferred<Reply>()
        pending[id] = d
        try {
            send(m, Ipc.MSG_REQUEST, Bundle().apply {
                putInt(Ipc.KEY_ID, id)
                putString(Ipc.KEY_OP, op)
                putString(Ipc.KEY_ARG, arg)
                putString(Ipc.KEY_ARG2, arg2)
                if (arg3 != null) putString(Ipc.KEY_ARG3, arg3)
            })
        } catch (e: RemoteException) {
            pending.remove(id)
            lost()
            throw EngineException(ErrorCode.ENGINE_UNAVAILABLE, "the recording engine stopped unexpectedly", cause = e)
        }
        return await(id, d, timeoutMs)
    }

    /**
     * Starts the service with [action] (start or resume a ride) from the visible app, then waits for the reply the
     * service sends for [Ipc.EXTRA_REQUEST_ID]. Binding first makes sure the reply has somewhere to go.
     */
    suspend fun startAndAwait(action: String, extras: Bundle, timeoutMs: Long = Ipc.TIMEOUT_MS): String? {
        connect()
        val id = ids.incrementAndGet()
        val d = CompletableDeferred<Reply>()
        pending[id] = d
        val intent = Intent(context, RideRecordingService::class.java).setAction(action).putExtras(extras).putExtra(Ipc.EXTRA_REQUEST_ID, id)
        try {
            context.startForegroundService(intent)
        } catch (e: IllegalStateException) {
            pending.remove(id)
            throw EngineException(ErrorCode.FGS_START_NOT_ALLOWED, "the ride can only start while Ride Buddy is open", cause = e)
        } catch (e: SecurityException) {
            pending.remove(id)
            throw EngineException(ErrorCode.PERMISSION_DENIED, "missing permission to start recording", mapOf("permission" to "location"), e)
        }
        return await(id, d, timeoutMs)
    }

    /** Fire-and-forget service intent (e.g. [Ipc.ACTION_REFRESH] when the app comes back to the foreground). */
    fun startIntent(action: String) {
        try {
            context.startService(Intent(context, RideRecordingService::class.java).setAction(action))
        } catch (e: IllegalStateException) {
            // background start not allowed: nothing to refresh then
        }
    }

    private suspend fun await(id: Int, d: CompletableDeferred<Reply>, timeoutMs: Long): String? {
        val r = try {
            withTimeout(timeoutMs) { d.await() }
        } catch (e: TimeoutCancellationException) {
            pending.remove(id)
            throw EngineException(ErrorCode.ENGINE_UNAVAILABLE, "the recording engine did not answer in time")
        }
        if (r.ok) return r.result
        throw EngineException(ErrorCode.parse(r.code), r.message.orEmpty())
    }

    /** Asks the engine to send live metrics (only while JS observes `onLiveMetrics`). */
    fun setLive(on: Boolean) {
        wantLive = on
        val m = service ?: return
        try {
            send(m, Ipc.MSG_LIVE_SUBSCRIBE, arg1 = if (on) 1 else 0)
        } catch (e: RemoteException) {
            lost()
        }
    }

    /** True when bound right now (no binding is started by asking). */
    val isConnected: Boolean get() = service != null

    /** Unbinds (JS reload / module destroy); the service keeps recording. */
    fun close() {
        service?.let {
            try {
                send(it, Ipc.MSG_UNREGISTER)
            } catch (e: RemoteException) {
                // already gone
            }
        }
        service = null
        unbindQuietly()
        for (id in pending.keys.toList()) pending.remove(id)?.completeExceptionally(EngineException(ErrorCode.ENGINE_UNAVAILABLE, "module closed"))
        thread.quitSafely()
    }
}
