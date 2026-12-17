package com.hghubx.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper

/**
 * Lightweight transparent trampoline for external VIEW / SEND JSON file opens and
 * `hghubx://import` deep links.
 *
 * External apps such as Telegram invoke `ACTION_VIEW` with `startActivityForResult`.
 * Even when `MainActivity` declares `launchMode="singleTask"`, Android instantiates a
 * second `MainActivity` inside the caller's task to satisfy `resultTo`. Tauri / Wry only
 * mounts `RustWebView` once per process via `ProcessLifecycleOwner`, leaving that duplicate
 * `MainActivity` permanently stuck on the `#071218` window background while trapping the
 * caller's task.
 *
 * This Activity does not extend `WryActivity`: it holds any transient
 * `FLAG_GRANT_READ_URI_PERMISSION` long enough for [SourceFileImports.capture] to finish
 * reading and staging the payload, brings the single [MainActivity] task to the foreground
 * without `ForResult`, notifies its live WebView, and finishes cleanly.
 */
class SourceImportProxyActivity : Activity() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var launchedMain = false
  private val safetyFinish = Runnable { finishQuietly() }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    handleIncomingIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  override fun onRestart() {
    super.onRestart()
    if (launchedMain && !isFinishing && !isDestroyed) {
      finishQuietly()
    }
  }

  override fun onDestroy() {
    mainHandler.removeCallbacks(safetyFinish)
    super.onDestroy()
  }

  private fun handleIncomingIntent(incoming: Intent?) {
    val deepLink = extractDeepLink(incoming)
    val stagingAsync = SourceFileImports.capture(applicationContext, incoming) {
      mainHandler.post {
        MainActivity.dispatchSourceFileEvent()
        finishQuietly()
      }
    }

    launchedMain = true
    launchMain(deepLink)

    if (stagingAsync) {
      // Guard against a stalled third-party ContentProvider leaving this proxy alive.
      mainHandler.removeCallbacks(safetyFinish)
      mainHandler.postDelayed(safetyFinish, 15_000L)
    } else {
      MainActivity.dispatchSourceFileEvent()
      finishQuietly()
    }
  }

  private fun extractDeepLink(incoming: Intent?): String? {
    val raw = incoming?.dataString?.trim() ?: return null
    return raw.takeIf { it.startsWith("hghubx://", ignoreCase = true) }
  }

  private fun launchMain(deepLink: String?) {
    val flags = Intent.FLAG_ACTIVITY_NEW_TASK or
      Intent.FLAG_ACTIVITY_SINGLE_TOP or
      Intent.FLAG_ACTIVITY_CLEAR_TOP or
      Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
    val launcherIntent = Intent(this, MainActivity::class.java).apply {
      action = Intent.ACTION_MAIN
      addCategory(Intent.CATEGORY_LAUNCHER)
      addFlags(flags)
      if (deepLink != null) {
        putExtra(MainActivity.EXTRA_FORWARDED_DEEP_LINK, deepLink)
      }
    }
    try {
      startActivity(launcherIntent)
    } catch (_: Throwable) {
      try {
        startActivity(
          Intent(this, MainActivity::class.java).apply {
            addFlags(flags)
            if (deepLink != null) {
              putExtra(MainActivity.EXTRA_FORWARDED_DEEP_LINK, deepLink)
            }
          },
        )
      } catch (_: Throwable) {}
    }
  }

  @Suppress("DEPRECATION")
  private fun finishQuietly() {
    mainHandler.removeCallbacks(safetyFinish)
    if (isFinishing || isDestroyed) return
    finish()
    overridePendingTransition(0, 0)
  }
}
