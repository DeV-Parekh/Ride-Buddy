package app.ridebuddy.engine.obd.ble

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import app.ridebuddy.core.sensor.ObdSample
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.logic.J
import app.ridebuddy.engine.obd.ObdClient
import app.ridebuddy.engine.obd.ObdLiveSnapshot
import app.ridebuddy.engine.obd.ObdPoller
import app.ridebuddy.engine.obd.ObdSessionInfo
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Bike Health over a BLE ELM327 adapter (PHASE2_PLAN §1.8, flag `obd_bike_health`, default off): scan, connect +
 * initialize, poll in the background while connected and hand samples to the ride session, read DTCs (read-only).
 * Runs its blocking work on its own `rb-obd` thread. Every entry point rejects `FEATURE_DISABLED` while the flag is off.
 */
@SuppressLint("MissingPermission")
class ObdManager(
    private val context: Context,
    private val enabled: () -> Boolean,
    private val onSample: (ObdSample) -> Unit,
    private val onStatus: (JsonObject) -> Unit,
    private val log: (String) -> Unit,
) {
    enum class State { DISABLED, IDLE, SCANNING, CONNECTING, INITIALIZING, POLLING, ERROR }

    private val worker = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "rb-obd").apply { isDaemon = true } }

    @Volatile
    private var state = State.IDLE
    private var transport: BleElmTransport? = null
    private var client: ObdClient? = null
    private var info: ObdSessionInfo? = null
    private var lastError: ErrorCode? = null
    private var adapterName: String? = null

    @Volatile
    private var polling = false

    /** Newest values for `obdGetLive` (the Bike Health screen outside a ride; research engine.md §16). */
    private val live = ObdLiveSnapshot()
    private var lastVoltsMs = 0L

    private fun checkEnabled() {
        if (!enabled()) throw EngineException(ErrorCode.FEATURE_DISABLED, "Bike Health is not enabled")
    }

    private fun checkPermission(name: String) {
        if (Build.VERSION.SDK_INT >= 31 && context.checkSelfPermission(name) != PackageManager.PERMISSION_GRANTED) {
            throw EngineException(ErrorCode.PERMISSION_DENIED, "Bluetooth permission missing", mapOf("permission" to "bluetooth"))
        }
    }

    fun status(): JsonObject {
        val s = if (!enabled()) State.DISABLED else state
        return J.obj(
            "state" to s.name,
            "adapter" to info?.let { J.obj("name" to adapterName, "elmVersion" to it.elmVersion, "isStn" to it.isStn) },
            "protocol" to info?.protocol?.number?.toString(),
            "supportedSignals" to (info?.supportedSignals ?: emptyList()),
            "lastError" to lastError?.name,
        )
    }

    private fun set(s: State, error: ErrorCode? = lastError) {
        state = s
        lastError = error
        onStatus(status())
    }

    /** Scans for [timeoutMs] and returns adapters whose name looks like an OBD dongle (strongest first). Blocking. */
    fun scan(timeoutMs: Long): List<JsonObject> {
        checkEnabled()
        checkPermission(Manifest.permission.BLUETOOTH_SCAN)
        val scanner = context.getSystemService(BluetoothManager::class.java)?.adapter?.takeIf { it.isEnabled }?.bluetoothLeScanner
            ?: throw EngineException(ErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth is off or missing")
        val found = LinkedHashMap<String, JsonObject>()
        val cb = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val name = result.scanRecord?.deviceName ?: result.device.name
                val upper = name?.uppercase() ?: return
                if (BleElmTransport.NAME_PATTERNS.none { it in upper }) return
                synchronized(found) { found[result.device.address] = J.obj("address" to result.device.address, "name" to name, "rssi" to result.rssi) }
            }
        }
        set(State.SCANNING)
        scanner.startScan(null, ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), cb)
        try {
            Thread.sleep(timeoutMs.coerceIn(1_000, 30_000))
        } finally {
            scanner.stopScan(cb)
            set(if (client != null) State.POLLING else State.IDLE)
        }
        return synchronized(found) { found.values.sortedByDescending { (it["rssi"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toIntOrNull() ?: -999 } }
    }

    /** Connects, initializes the ELM327 and starts polling. Blocking (up to ~40 s for a K-line init). */
    fun connect(address: String, name: String? = null) {
        checkEnabled()
        checkPermission(Manifest.permission.BLUETOOTH_CONNECT)
        disconnect()
        adapterName = name
        try {
            set(State.CONNECTING, null)
            val t = BleElmTransport(context, address, log).also { it.connect() }
            transport = t
            set(State.INITIALIZING)
            val c = ObdClient(t, log)
            info = c.initialize()
            live.clear()
            live.onAdapterVoltage(info?.batteryVoltage, SystemClock.elapsedRealtime())
            lastVoltsMs = SystemClock.elapsedRealtime()
            client = c
            set(State.POLLING)
            startPolling(c, info!!)
        } catch (e: EngineException) {
            transport?.close()
            transport = null
            set(State.ERROR, e.code)
            throw e
        }
    }

    private fun startPolling(c: ObdClient, i: ObdSessionInfo) {
        polling = true
        val poller = ObdPoller(i.supportedPids, if (i.protocol.isCan) 6 else 1)
        worker.execute(object : Runnable {
            override fun run() {
                if (!polling) return
                val now = SystemClock.elapsedRealtime()
                val due = poller.due(now)
                if (due.isNotEmpty()) {
                    try {
                        val values = c.read(due)
                        val t = SystemClock.elapsedRealtimeNanos()
                        for (pid in due) {
                            val v = values[pid]
                            poller.onResult(pid, v != null, now)
                            v?.forEach { (signal, value) ->
                                live.onSample(signal, value, now)
                                onSample(ObdSample(t, signal, value))
                            }
                        }
                        if (now - lastVoltsMs >= VOLTS_EVERY_MS) {
                            lastVoltsMs = now
                            live.onAdapterVoltage(c.readAdapterVoltage(), now)
                        }
                    } catch (e: EngineException) {
                        log("poll failed: ${e.code}")
                        if (e.code == ErrorCode.OBD_NOT_CONNECTED || transport?.isConnected != true) {
                            polling = false
                            set(State.ERROR, ErrorCode.OBD_NOT_CONNECTED)
                            return
                        }
                    }
                }
                val wait = poller.waitMs(SystemClock.elapsedRealtime()) ?: return
                worker.schedule(this, maxOf(wait, 20), TimeUnit.MILLISECONDS)
            }
        })
    }

    /** The newest values (CONTRACTS §4 `ObdLive` names + `adapterVoltageV`, `ageMs`); every value null when stale. */
    fun liveSnapshot(): JsonObject {
        checkEnabled()
        return live.toJson(SystemClock.elapsedRealtime(), connected, info?.supportedSignals ?: emptyList())
    }

    /** Stored and pending DTCs (Mode 03 / 07). Pauses polling while reading. */
    fun readDtcs(): Pair<List<String>, List<String>> {
        checkEnabled()
        val c = client ?: throw EngineException(ErrorCode.OBD_NOT_CONNECTED, "no adapter connected")
        return worker.submit<Pair<List<String>, List<String>>> { c.readDtcs() }.get(30, TimeUnit.SECONDS)
    }

    fun disconnect() {
        polling = false
        transport?.close()
        transport = null
        client = null
        info = null
        live.clear()
        if (state != State.IDLE) set(State.IDLE, null)
    }

    fun shutdown() {
        disconnect()
        worker.shutdownNow()
    }

    val connected: Boolean get() = transport?.isConnected == true

    private companion object {
        /** `ATRV` (adapter voltage) at most this often, between PID polls. */
        const val VOLTS_EVERY_MS = 10_000L
    }
}
