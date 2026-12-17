package com.hghubx.tv

import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject

class MainActivity : TauriActivity() {
  @Volatile private var pendingUpdateInstall = false
  private val deepLinkLock = Any()
  @Volatile private var pendingDeepLink: String? = null
  private var deepLinkGen = 0L
  private var deepLinkDeliveredGen = 0L
  private var deepLinkDeliveredWebView: WebView? = null
  private var mainWebView: WebView? = null
  private var webViewTimersPaused = false
  private lateinit var browserFetchClient: BrowserFetchClient

  private fun captureDeepLink(intent: Intent?) {
    try {
      if (intent == null || (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
      val raw = intent.dataString?.trim() ?: return
      if (raw.startsWith("hghubx://", ignoreCase = true)) {
        synchronized(deepLinkLock) {
          ++deepLinkGen
          pendingDeepLink = raw
        }
        deliverDeepLink()
      }
    } catch (_: Throwable) {}
  }

  private fun markDeepLinkHandled(gen: Long, link: String) {
    synchronized(deepLinkLock) {
      if (deepLinkGen == gen && pendingDeepLink == link) {
        pendingDeepLink = null
        ++deepLinkGen
      }
    }
  }

  private fun deliverDeepLink() {
    val wv = mainWebView ?: return
    val payload = synchronized(deepLinkLock) {
      val current = pendingDeepLink ?: return@synchronized null
      if (deepLinkDeliveredGen == deepLinkGen && deepLinkDeliveredWebView === wv) return@synchronized null
      deepLinkDeliveredGen = deepLinkGen
      deepLinkDeliveredWebView = wv
      current to deepLinkGen
    } ?: return
    val (link, gen) = payload
    try {
      val quoted = JSONObject.quote(link)
      val js = "(function(){if(window.__HG_DEEP_LINK_HANDLED__===" + quoted + ")return true;" +
        "window.__HG_DEEP_LINK__=" + quoted +
        ";window.dispatchEvent(new CustomEvent('hg:deep-link',{detail:" + quoted + "}));" +
        "return window.__HG_DEEP_LINK_HANDLED__===" + quoted + ";})();"
      val evaluate = Runnable {
        if (isFinishing || isDestroyed) return@Runnable
        val stillCurrent = synchronized(deepLinkLock) { deepLinkGen == gen && pendingDeepLink == link }
        if (!stillCurrent) return@Runnable
        try {
          wv.evaluateJavascript(js) { handled ->
            if (handled == "true") {
              markDeepLinkHandled(gen, link)
            }
          }
        } catch (_: Throwable) {}
      }
      wv.post(evaluate)
      for (delay in longArrayOf(400L, 1400L)) {
        wv.postDelayed(evaluate, delay)
      }
    } catch (_: Throwable) {}
  }

  private fun cachedUpdateFile(): File? {
    val canonicalDir = File(cacheDir.canonicalFile, "updates").canonicalFile
    if (!canonicalDir.isDirectory) return null
    val candidates = canonicalDir.listFiles { entry ->
      entry.isFile &&
        entry.name.startsWith("hghubx-tv-update") &&
        entry.name.endsWith(".apk")
    } ?: return null
    return candidates
      .map { it.canonicalFile }
      .filter { it.parentFile == canonicalDir && it.isFile }
      .sortedByDescending { it.lastModified() }
      .firstOrNull()
  }

  private fun canRequestInstall(): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()

  private fun launchPackageInstaller(apk: File): String {
    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apk)
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, "application/vnd.android.package-archive")
      clipData = ClipData.newRawUri(apk.name, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    try {
      for (info in packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)) {
        val pkg = info.activityInfo?.packageName ?: continue
        grantUriPermission(pkg, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    } catch (_: Throwable) {}
    startActivity(intent)
    return "launched"
  }

  private fun installOnUiThread(): String {
    val apk = cachedUpdateFile() ?: return "missing"
    if (!apk.isFile || apk.length() <= 4L) return "missing"
    if (!canRequestInstall()) {
      pendingUpdateInstall = true
      try {
        startActivity(
          Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:$packageName")
          )
        )
        return "permission_requested"
      } catch (_: Exception) {
        pendingUpdateInstall = false
      }
    }
    return try {
      launchPackageInstaller(apk)
    } catch (_: Exception) {
      "failed"
    }
  }

  inner class TvApkInstaller {
    @JavascriptInterface
    fun canInstall(): Boolean = canRequestInstall()

    @JavascriptInterface
    fun hasCachedUpdate(): Boolean {
      val apk = cachedUpdateFile() ?: return false
      return apk.isFile && apk.length() > 4L
    }

    @JavascriptInterface
    fun installCachedUpdate(): String {
      if (Looper.myLooper() == Looper.getMainLooper()) {
        return installOnUiThread()
      }
      var outcome = "failed"
      val latch = CountDownLatch(1)
      runOnUiThread {
        try {
          outcome = installOnUiThread()
        } finally {
          latch.countDown()
        }
      }
      latch.await(3, TimeUnit.SECONDS)
      return outcome
    }
  }

  inner class TvCacheBridge(private val webView: WebView) {
    @JavascriptInterface
    fun clearWebCache(): Long {
      return try {
        webView.post {
          try {
            webView.clearCache(true)
          } catch (_: Throwable) {}
        }
        0L
      } catch (_: Throwable) {
        -1L
      }
    }
  }

  inner class TvAppBridge {
    @JavascriptInterface
    fun moveToBackground(): Boolean {
      if (isFinishing || isDestroyed) return false
      runOnUiThread {
        try {
          if (!isFinishing && !isDestroyed) moveTaskToBack(true)
        } catch (_: Throwable) {}
      }
      return true
    }

    @JavascriptInterface
    fun browserFetch(payloadJson: String): Boolean {
      if (isFinishing || isDestroyed || !::browserFetchClient.isInitialized) return false
      return browserFetchClient.browserFetch(payloadJson)
    }

    @JavascriptInterface
    fun clearBrowserFetch(sourceId: String) {
      if (isFinishing || isDestroyed || !::browserFetchClient.isInitialized) return
      browserFetchClient.clearBrowserFetch(sourceId)
    }

    @JavascriptInterface
    fun getLanInterfacesJson(): String {
      if (isFinishing || isDestroyed) return "[]"
      return LanNetworkBridge.getLanInterfacesJson(this@MainActivity)
    }

    @JavascriptInterface
    fun takeDeepLink(): String? {
      if (isFinishing || isDestroyed) return null
      return synchronized(deepLinkLock) {
        val link = pendingDeepLink ?: return@synchronized null
        pendingDeepLink = null
        ++deepLinkGen
        link
      }
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
      } catch (_: Throwable) {}
    }
    mainWebView = webView
    webViewTimersPaused = false
    try { webView.resumeTimers() } catch (_: Throwable) {}
    webView.addJavascriptInterface(TvApkInstaller(), "HGhubXTvInstaller")
    webView.addJavascriptInterface(TvCacheBridge(webView), "__HG_CACHE__")
    webView.addJavascriptInterface(TvAppBridge(), "__HG_ANDROID__")
    deliverDeepLink()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    captureDeepLink(intent)
  }

  override fun onStart() {
    super.onStart()
    if (webViewTimersPaused) {
      webViewTimersPaused = false
      try { mainWebView?.resumeTimers() } catch (_: Throwable) {}
    }
  }

  override fun onResume() {
    super.onResume()
    if (webViewTimersPaused) {
      webViewTimersPaused = false
      try { mainWebView?.resumeTimers() } catch (_: Throwable) {}
    }
    if (pendingUpdateInstall) {
      pendingUpdateInstall = false
      if (canRequestInstall()) {
        val apk = cachedUpdateFile()
        if (apk != null && apk.isFile && apk.length() > 4L) {
          try {
            launchPackageInstaller(apk)
          } catch (_: Exception) {}
        }
      }
    }
  }

  override fun onStop() {
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.pauseIdleSessions()
    }
    if (!isFinishing && !isDestroyed) {
      mainWebView?.let { wv ->
        try { wv.onPause() } catch (_: Throwable) {}
        if (!webViewTimersPaused) {
          webViewTimersPaused = true
          try { wv.pauseTimers() } catch (_: Throwable) {}
        }
      }
    }
    super.onStop()
  }

  override fun onDestroy() {
    synchronized(deepLinkLock) {
      ++deepLinkGen
      pendingDeepLink = null
      deepLinkDeliveredWebView = null
    }
    webViewTimersPaused = false
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.destroy()
    }
    mainWebView = null
    super.onDestroy()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    browserFetchClient = BrowserFetchClient(
      activity = this,
      webViewProvider = { mainWebView },
      allowInteractive = false,
    )
    captureDeepLink(intent)

    try {
      // Android 15/16 can enforce edge-to-edge. Give the native content container
      // sole ownership of reported system-bar, cutout and keyboard insets instead
      // of relying on decor fitting or interpreting a zero cutout as no bars.
      WindowCompat.setDecorFitsSystemWindows(window, false)
      val content = findViewById<View>(android.R.id.content) ?: return
      content.fitsSystemWindows = false
      ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
        val safe = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or
            WindowInsetsCompat.Type.displayCutout() or
            WindowInsetsCompat.Type.ime()
        )
        view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
        // The WebView already occupies the fitted content area. Do not expose the
        // same insets again as CSS safe-area padding inside that smaller viewport.
        WindowInsetsCompat.CONSUMED
      }
      ViewCompat.requestApplyInsets(content)
    } catch (_: Throwable) {}
  }
}
