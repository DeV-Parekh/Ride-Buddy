package app.ridebuddy.engine.obd.ble

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.os.Build
import app.ridebuddy.engine.logic.EngineException
import app.ridebuddy.engine.logic.ErrorCode
import app.ridebuddy.engine.obd.ElmLink
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * ELM327 over BLE GATT (research §7.1): known UART-like service pairs (FFF0/FFF1+FFF2, 18F0, FFE0/FFE1) or the first
 * writable + notifying characteristic; MTU 247 requested, writes chunked to MTU−3; replies framed on the `>` prompt.
 * Blocking calls: run on the OBD worker thread. Callers must hold BLUETOOTH_CONNECT (API 31+).
 */
@SuppressLint("MissingPermission")
class BleElmTransport(private val context: Context, private val address: String, private val log: (String) -> Unit) : ElmLink {
    private var gatt: BluetoothGatt? = null
    private var writeChar: BluetoothGattCharacteristic? = null
    private var notifyChar: BluetoothGattCharacteristic? = null
    private var mtu = 23
    private val rx = StringBuilder()
    private val lock = Object()

    @Volatile
    private var connected = false
    private var step: CountDownLatch? = null

    private val callback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            connected = newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS
            if (!connected) synchronized(lock) { lock.notifyAll() }
            step?.countDown()
        }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            step?.countDown()
        }

        override fun onMtuChanged(g: BluetoothGatt, newMtu: Int, status: Int) {
            if (status == BluetoothGatt.GATT_SUCCESS) mtu = newMtu
            step?.countDown()
        }

        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
            step?.countDown()
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
            step?.countDown()
        }

        @Suppress("OVERRIDE_DEPRECATION")
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
            @Suppress("DEPRECATION")
            received(c.value ?: return)
        }

        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray) = received(value)
    }

    private fun received(bytes: ByteArray) {
        synchronized(lock) {
            rx.append(String(bytes, Charsets.ISO_8859_1))
            if ('>' in rx) lock.notifyAll()
        }
    }

    private fun await(timeoutMs: Long, what: String, block: () -> Boolean) {
        val latch = CountDownLatch(1)
        step = latch
        if (!block()) throw EngineException(ErrorCode.OBD_NOT_CONNECTED, "$what could not start")
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) throw EngineException(ErrorCode.OBD_TIMEOUT, "$what timed out")
        step = null
    }

    /** Connects (3 tries with back-off for the common GATT 133), discovers the UART pair and enables notifications. */
    fun connect() {
        val adapter = context.getSystemService(android.bluetooth.BluetoothManager::class.java)?.adapter
            ?: throw EngineException(ErrorCode.BLUETOOTH_UNAVAILABLE, "no Bluetooth adapter")
        if (!adapter.isEnabled) throw EngineException(ErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth is off")
        if (!BluetoothAdapter.checkBluetoothAddress(address)) throw EngineException(ErrorCode.INVALID_ARGUMENT, "bad adapter address")
        val device: BluetoothDevice = adapter.getRemoteDevice(address)
        var lastError: Exception? = null
        for (attempt in 1..3) {
            try {
                await(15_000, "connect") {
                    gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
                    gatt != null
                }
                if (!connected) throw EngineException(ErrorCode.OBD_NOT_CONNECTED, "GATT connection refused")
                break
            } catch (e: Exception) {
                lastError = e
                gatt?.close()
                gatt = null
                Thread.sleep(500L * attempt)
            }
        }
        val g = gatt ?: throw (lastError ?: EngineException(ErrorCode.OBD_NOT_CONNECTED, "GATT connection failed"))
        await(10_000, "discover") { g.discoverServices() }
        pickCharacteristics(g)
        try {
            await(3_000, "mtu") { g.requestMtu(247) }
        } catch (e: EngineException) {
            log("mtu request ignored: ${e.message}")
        }
        g.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH)
        val n = notifyChar!!
        g.setCharacteristicNotification(n, true)
        n.getDescriptor(CCCD)?.let { d ->
            await(3_000, "notify") {
                if (Build.VERSION.SDK_INT >= 33) {
                    g.writeDescriptor(d, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) == BluetoothGatt.GATT_SUCCESS
                } else {
                    @Suppress("DEPRECATION")
                    d.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    @Suppress("DEPRECATION")
                    g.writeDescriptor(d)
                }
            }
        }
        log("connected ${g.device.address}, mtu=$mtu, write=${writeChar?.uuid}, notify=${n.uuid}")
    }

    private fun pickCharacteristics(g: BluetoothGatt) {
        for ((svc, notify, write) in KNOWN) {
            val s = g.getService(svc) ?: continue
            val n = s.getCharacteristic(notify)
            val w = s.getCharacteristic(write)
            if (n != null && w != null) {
                notifyChar = n
                writeChar = w
                return
            }
        }
        for (s in g.services) {
            if (s.uuid in GENERIC_SERVICES) continue
            val w = s.characteristics.firstOrNull {
                it.properties and (BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
            }
            val n = s.characteristics.firstOrNull {
                it.properties and (BluetoothGattCharacteristic.PROPERTY_NOTIFY or BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0
            }
            if (w != null && n != null) {
                writeChar = w
                notifyChar = n
                return
            }
        }
        throw EngineException(ErrorCode.OBD_PROTOCOL_ERROR, "no ELM327 UART service on this adapter")
    }

    override fun exchange(command: String, timeoutMs: Long): String {
        val g = gatt ?: throw EngineException(ErrorCode.OBD_NOT_CONNECTED, "not connected")
        val w = writeChar ?: throw EngineException(ErrorCode.OBD_NOT_CONNECTED, "not connected")
        synchronized(lock) { rx.setLength(0) }
        val noResponse = w.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0
        val type = if (noResponse) BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE else BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        val payload = (command + "\r").toByteArray(Charsets.ISO_8859_1)
        for (chunk in payload.toList().chunked(maxOf(20, mtu - 3))) {
            val bytes = chunk.toByteArray()
            await(2_000, "write") {
                if (Build.VERSION.SDK_INT >= 33) {
                    g.writeCharacteristic(w, bytes, type) == BluetoothGatt.GATT_SUCCESS
                } else {
                    @Suppress("DEPRECATION")
                    w.writeType = type
                    @Suppress("DEPRECATION")
                    w.value = bytes
                    @Suppress("DEPRECATION")
                    g.writeCharacteristic(w)
                }
            }
        }
        val deadline = System.currentTimeMillis() + timeoutMs
        synchronized(lock) {
            while ('>' !in rx) {
                if (!connected) throw EngineException(ErrorCode.OBD_NOT_CONNECTED, "adapter disconnected")
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) throw EngineException(ErrorCode.OBD_TIMEOUT, "no reply to $command")
                lock.wait(left)
            }
            return rx.substring(0, rx.indexOf('>') + 1)
        }
    }

    fun close() {
        connected = false
        gatt?.let {
            it.disconnect()
            it.close()
        }
        gatt = null
        synchronized(lock) { lock.notifyAll() }
    }

    val isConnected: Boolean get() = connected

    companion object {
        private fun u16(x: Int): UUID = UUID.fromString("%08x-0000-1000-8000-00805f9b34fb".format(x))
        private val CCCD = u16(0x2902)
        private val KNOWN = listOf(
            Triple(u16(0xFFF0), u16(0xFFF1), u16(0xFFF2)),
            Triple(u16(0x18F0), u16(0x2AF0), u16(0x2AF1)),
            Triple(u16(0xFFE0), u16(0xFFE1), u16(0xFFE1)),
        )
        private val GENERIC_SERVICES = setOf(u16(0x1800), u16(0x1801), u16(0x180A), u16(0x180F))

        /** Name patterns of OBD adapters (many do not advertise their service UUID). */
        val NAME_PATTERNS = listOf("OBD", "OBDII", "V-LINK", "VLINK", "VGATE", "IOS-VLINK", "OBDLINK", "VEEPEAK", "ELM327", "KONNWEI", "VIECAR")
    }
}
