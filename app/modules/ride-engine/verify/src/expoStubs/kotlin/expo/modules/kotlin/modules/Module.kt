package expo.modules.kotlin.modules

import android.os.Bundle
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.functions.AsyncFunctionBuilder

/** Stub of `expo.modules.kotlin.modules.Module`. */
abstract class Module {
    val appContext: AppContext get() = AppContext()

    fun sendEvent(name: String, body: Bundle? = Bundle.EMPTY) {}

    fun sendEvent(name: String, body: Map<String, Any?>) {}

    abstract fun definition(): ModuleDefinitionData
}

class ModuleDefinitionData

/** Stub of `ModuleDefinitionBuilder` (lifecycle, events and async functions). */
class ModuleDefinitionBuilder(module: Module? = null) {
    fun Name(name: String) {}
    fun Events(vararg events: String) {}
    fun OnStartObserving(eventName: String, body: () -> Unit) {}
    fun OnStopObserving(eventName: String, body: () -> Unit) {}
    inline fun OnCreate(crossinline body: () -> Unit) {}
    inline fun OnDestroy(crossinline body: () -> Unit) {}
    inline fun OnActivityEntersForeground(crossinline body: () -> Unit) {}
    inline fun OnActivityEntersBackground(crossinline body: () -> Unit) {}
    fun AsyncFunction(name: String) = AsyncFunctionBuilder(name)
    fun buildModule() = ModuleDefinitionData()
}

@Suppress("FunctionName")
inline fun Module.ModuleDefinition(crossinline block: ModuleDefinitionBuilder.() -> Unit): ModuleDefinitionData =
    ModuleDefinitionBuilder(this).also(block).buildModule()
