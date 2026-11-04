package app.ridebuddy.engine.record

import app.ridebuddy.engine.logic.SosConfig
import java.io.File

/**
 * `<filesDir>/ridebuddy/engine/sos.json`: the emergency contacts and consent (d) (docs/research/engine.md §15). Written
 * atomically by the UI process (`setEmergencyContacts`), read by the `:engine` service when it arms a ride and when an
 * alarm expires. Deleted by "Delete all data" (the app sends an empty, unconsented config).
 */
class SosStore(root: File) {
    private val file = File(File(root, "engine"), "sos.json")

    fun read(): SosConfig = SosConfig.fromStored(AtomicFile.readText(file))

    fun write(c: SosConfig) {
        if (c.contacts.isEmpty() && !c.consentGranted && c.riderName == null) {
            file.delete()
            return
        }
        AtomicFile.writeText(file, c.toJson().toString())
    }
}
