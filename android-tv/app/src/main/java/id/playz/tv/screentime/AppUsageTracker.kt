package id.playz.tv.screentime

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

data class AppUsageEntry(
    val packageName: String,
    val appName: String,
    val secondsUsed: Int
)

object AppUsageTracker {
    fun hasUsagePermission(context: Context): Boolean {
        val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName
            )
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun getTodayDateString(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        return fmt.format(Calendar.getInstance().time)
    }

    fun getTodayUsage(context: Context): List<AppUsageEntry> {
        if (!hasUsagePermission(context)) return emptyList()
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return emptyList()

        val cal = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val startMs = cal.timeInMillis
        val endMs = System.currentTimeMillis()
        if (endMs <= startMs) return emptyList()

        val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, startMs, endMs) ?: return emptyList()
        val pm = context.packageManager
        val totals = HashMap<String, Long>()

        for (item in stats) {
            val pkg = item.packageName ?: continue
            if (pkg == context.packageName) continue
            if (pkg == "android" || pkg.startsWith("com.android.systemui") || pkg.contains("launcher", ignoreCase = true)) {
                continue
            }
            val fgMs = item.totalTimeInForeground
            if (fgMs >= 5_000L) {
                totals[pkg] = (totals[pkg] ?: 0L) + fgMs
            }
        }

        return totals.entries
            .map { (pkg, ms) ->
                val label = resolveAppLabel(pm, pkg)
                AppUsageEntry(
                    packageName = pkg,
                    appName = label,
                    secondsUsed = (ms / 1000L).toInt().coerceAtLeast(1)
                )
            }
            .sortedByDescending { it.secondsUsed }
            .take(15)
    }

    private val SETTINGS_GUARD_PACKAGES = setOf(
        "com.android.settings",
        "com.android.tv.settings",
        "com.android.vending",
        "com.google.android.packageinstaller",
        "com.android.packageinstaller"
    )

    fun getForegroundPackage(context: Context): String? {
        if (!hasUsagePermission(context)) return null
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return null
        val endMs = System.currentTimeMillis()
        val startMs = endMs - 10_000L
        val events = usm.queryEvents(startMs, endMs) ?: return null
        val event = UsageEvents.Event()
        var latestPkg: String? = null
        while (events.hasNextEvent()) {
            events.getNextEvent(event)
            @Suppress("DEPRECATION")
            val isResume = event.eventType == UsageEvents.Event.ACTIVITY_RESUMED ||
                event.eventType == UsageEvents.Event.MOVE_TO_FOREGROUND
            if (isResume && !event.packageName.isNullOrBlank()) {
                latestPkg = event.packageName
            }
        }
        return latestPkg
    }

    fun getPackageSecondsToday(context: Context, packageName: String): Int {
        if (!hasUsagePermission(context)) return 0
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return 0
        val cal = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, cal.timeInMillis, System.currentTimeMillis())
            ?: return 0
        var totalMs = 0L
        for (item in stats) {
            if (item.packageName == packageName) {
                totalMs += item.totalTimeInForeground
            }
        }
        return (totalMs / 1000L).toInt()
    }

    fun isPackageBlockedNow(context: Context, state: TvLockState, packageName: String?): Boolean {
        if (packageName.isNullOrBlank() || packageName == context.packageName) return false
        if (state.guardSettingsApps && packageName in SETTINGS_GUARD_PACKAGES) return true
        if (packageName in state.blockedApps) return true
        val limitMin = state.appLimits[packageName] ?: return false
        if (limitMin <= 0) return false
        return getPackageSecondsToday(context, packageName) >= limitMin * 60
    }

    private fun resolveAppLabel(pm: PackageManager, packageName: String): String {
        return try {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getApplicationInfo(packageName, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(packageName, 0)
            }
            pm.getApplicationLabel(info).toString().ifBlank { packageName }
        } catch (_: Exception) {
            packageName
        }
    }
}
