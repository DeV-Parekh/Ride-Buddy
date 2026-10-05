package expo.modules.kotlin.functions

/** Stub of `expo.modules.kotlin.functions.AsyncFunctionBuilder` with the `Coroutine` infix builders (0–3 args). */
class AsyncFunctionBuilder(val name: String) {
    fun <R> SuspendBody(block: suspend () -> R): Any = block
    fun <R, P0> SuspendBody(block: suspend (P0) -> R): Any = block
    fun <R, P0, P1> SuspendBody(block: suspend (P0, P1) -> R): Any = block
    fun <R, P0, P1, P2> SuspendBody(block: suspend (P0, P1, P2) -> R): Any = block
}

inline infix fun <reified R> AsyncFunctionBuilder.Coroutine(crossinline block: suspend () -> R) = SuspendBody<R> { block() }
inline infix fun <reified R, reified P0> AsyncFunctionBuilder.Coroutine(crossinline block: suspend (P0) -> R) =
    SuspendBody<R, P0> { p0 -> block(p0) }
inline infix fun <reified R, reified P0, reified P1> AsyncFunctionBuilder.Coroutine(crossinline block: suspend (P0, P1) -> R) =
    SuspendBody<R, P0, P1> { p0, p1 -> block(p0, p1) }
inline infix fun <reified R, reified P0, reified P1, reified P2> AsyncFunctionBuilder.Coroutine(crossinline block: suspend (P0, P1, P2) -> R) =
    SuspendBody<R, P0, P1, P2> { p0, p1, p2 -> block(p0, p1, p2) }
