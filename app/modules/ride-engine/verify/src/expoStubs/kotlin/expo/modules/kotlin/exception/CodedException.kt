package expo.modules.kotlin.exception

/** Stub of `expo.modules.kotlin.exception.CodedException`. */
open class CodedException(message: String?, cause: Throwable? = null) : Exception(message, cause) {
    private var providedCode: String? = null
    val code: String get() = providedCode ?: "ERR_UNKNOWN"

    constructor(code: String?, message: String?, cause: Throwable?) : this(message = message, cause = cause) {
        providedCode = code
    }
}
