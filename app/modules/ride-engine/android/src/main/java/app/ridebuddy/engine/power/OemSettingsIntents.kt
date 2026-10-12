package app.ridebuddy.engine.power

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import app.ridebuddy.engine.logic.RomFamily

/**
 * Battery-guide deep links (PHASE2_PLAN §2.7, research §2.2). OEM component names are community-sourced and unverified on
 * current builds: each candidate is tried in order and the first that opens wins; everything falls back to the app's
 * details screen. Returns the component or action used (`intentUsed`) so the guide can say what was opened.
 */
object OemSettingsIntents {
    enum class Target { REQUEST_IGNORE_OPTIMIZATIONS, BATTERY_OPTIMIZATION_LIST, OEM_AUTOSTART, OEM_BATTERY, APP_DETAILS, LOCATION_SOURCE, NOTIFICATION_SETTINGS }

    private fun component(pkg: String, cls: String) = Intent().setComponent(ComponentName(pkg, cls))

    private val AUTOSTART: Map<RomFamily, List<Pair<String, String>>> = mapOf(
        RomFamily.HYPEROS to listOf("com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity"),
        RomFamily.MIUI to listOf("com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity"),
        RomFamily.COLOROS to listOf(
            "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
            "com.oppo.safe" to "com.oppo.safe.permission.startup.StartupAppListActivity",
            "com.oneplus.security" to "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity",
        ),
        RomFamily.FUNTOUCH to listOf(
            "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
            "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
            "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
        ),
    )

    private val BATTERY: Map<RomFamily, List<Pair<String, String>>> = mapOf(
        RomFamily.HYPEROS to listOf(
            "com.miui.powerkeeper" to "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
            "com.miui.securitycenter" to "com.miui.powercenter.PowerSettings",
        ),
        RomFamily.MIUI to listOf(
            "com.miui.powerkeeper" to "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
            "com.miui.securitycenter" to "com.miui.powercenter.PowerSettings",
        ),
        RomFamily.ONEUI to listOf(
            "com.samsung.android.lool" to "com.samsung.android.sm.ui.battery.BatteryActivity",
            "com.samsung.android.sm" to "com.samsung.android.sm.ui.battery.BatteryActivity",
            "com.samsung.android.lool" to "com.samsung.android.sm.battery.ui.BatteryActivity",
        ),
        RomFamily.COLOROS to listOf("com.coloros.oppoguardelf" to "com.coloros.powermanager.fuelga498.PowerUsageModelActivity"),
        RomFamily.FUNTOUCH to listOf("com.vivo.abe" to "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity"),
    )

    /** Candidate intents for [target] in the order they are tried (without the final app-details fallback). */
    fun candidates(context: Context, target: Target, rom: RomFamily): List<Intent> {
        val pkg = context.packageName
        val label = context.applicationInfo.loadLabel(context.packageManager).toString()
        return when (target) {
            Target.REQUEST_IGNORE_OPTIMIZATIONS -> listOf(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$pkg")),
                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
            )
            Target.BATTERY_OPTIMIZATION_LIST -> listOf(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            Target.OEM_AUTOSTART -> AUTOSTART[rom].orEmpty().map { (p, c) -> component(p, c) }
            Target.OEM_BATTERY -> BATTERY[rom].orEmpty().map { (p, c) ->
                component(p, c).putExtra("package_name", pkg).putExtra("package_label", label)
            } + Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$pkg"))
            Target.APP_DETAILS -> emptyList()
            Target.LOCATION_SOURCE -> listOf(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
            Target.NOTIFICATION_SETTINGS -> listOf(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg))
        }
    }

    fun appDetails(context: Context): Intent =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))

    /**
     * Opens the first candidate that launches (from [launcher], an Activity when one is visible). Returns
     * (opened, intentUsed); `intentUsed` is a component name or an action.
     */
    fun open(context: Context, target: Target, rom: RomFamily, launcher: Context = context): Pair<Boolean, String?> {
        for (intent in candidates(context, target, rom) + appDetails(context)) {
            if (launcher === context || launcher !is android.app.Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                if (intent.component == null && intent.resolveActivity(context.packageManager) == null) continue
                launcher.startActivity(intent)
                return true to (intent.component?.flattenToShortString() ?: intent.action)
            } catch (e: ActivityNotFoundException) {
                continue
            } catch (e: SecurityException) {
                continue // OEM activity exists but is not exported (research pitfall 12)
            }
        }
        return false to null
    }
}
