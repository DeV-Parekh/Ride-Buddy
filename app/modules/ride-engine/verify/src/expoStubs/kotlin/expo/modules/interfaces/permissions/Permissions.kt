package expo.modules.interfaces.permissions

/** Stubs of the Java permission interfaces in `expo.modules.interfaces.permissions`. */
interface Permissions {
    fun getPermissions(response: PermissionsResponseListener, vararg permissions: String)
    fun askForPermissions(response: PermissionsResponseListener, vararg permissions: String)
}

fun interface PermissionsResponseListener {
    fun onResult(result: Map<String, PermissionsResponse>)
}

data class PermissionsResponse(val status: PermissionsStatus, val canAskAgain: Boolean = true)

enum class PermissionsStatus(val status: String) { GRANTED("granted"), UNDETERMINED("undetermined"), DENIED("denied") }
