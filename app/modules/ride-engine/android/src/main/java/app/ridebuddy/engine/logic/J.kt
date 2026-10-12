package app.ridebuddy.engine.logic

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Small JSON toolkit for the engine's own payloads (journal, IPC replies, events). The engine module does not apply
 * the serialization compiler plugin (the `verify/` build compiles it with plain Kotlin), so its non-contract JSON is
 * built and read by hand here. Contract payloads always come from core's `WireJson`.
 */
object J {
    val json: Json = Json { ignoreUnknownKeys = true }

    /** A JSON object from pairs; values may be null, String, Number, Boolean, JsonElement, Map, List or Array. */
    fun obj(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(linkedMapOf(*pairs.map { it.first to el(it.second) }.toTypedArray()))

    fun obj(map: Map<String, Any?>): JsonObject = JsonObject(map.entries.associateTo(LinkedHashMap()) { it.key to el(it.value) })

    fun arr(items: Iterable<Any?>): JsonArray = JsonArray(items.map(::el))

    fun el(v: Any?): JsonElement = when (v) {
        null -> JsonNull
        is JsonElement -> v
        is String -> JsonPrimitive(v)
        is Boolean -> JsonPrimitive(v)
        is Double -> if (v.isFinite()) JsonPrimitive(v) else JsonNull
        is Float -> if (v.isFinite()) JsonPrimitive(v) else JsonNull
        is Number -> JsonPrimitive(v)
        is Enum<*> -> JsonPrimitive(v.name)
        is Map<*, *> -> JsonObject(v.entries.associateTo(LinkedHashMap()) { it.key.toString() to el(it.value) })
        is Iterable<*> -> JsonArray(v.map(::el))
        is Array<*> -> JsonArray(v.map(::el))
        else -> throw IllegalArgumentException("not JSON-encodable: ${v::class.simpleName}")
    }

    fun parse(text: String): JsonElement = json.parseToJsonElement(text)

    /** Parses [text] as a JSON object; throws [IllegalArgumentException] for anything else. */
    fun parseObject(text: String): JsonObject =
        parse(text) as? JsonObject ?: throw IllegalArgumentException("expected a JSON object")

    fun parseArray(text: String): JsonArray =
        parse(text) as? JsonArray ?: throw IllegalArgumentException("expected a JSON array")
}

// Typed reads. `null` for a missing key, a JSON null or a value of another type.
fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.let { it.longOrNull ?: it.doubleOrNull?.takeIf { d -> d % 1.0 == 0.0 }?.toLong() }
fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
fun JsonObject.double(key: String): Double? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject
fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray
fun JsonObject.has(key: String): Boolean = containsKey(key)
