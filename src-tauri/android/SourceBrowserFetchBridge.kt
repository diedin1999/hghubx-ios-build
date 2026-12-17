package com.hghubx.app

import android.app.Activity
import android.app.Application
import android.app.Service
import android.app.UiModeManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.MutableContextWrapper
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Parcelable
import android.os.ResultReceiver
import android.os.SystemClock
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

internal object BrowserFetchPolicy {
  private const val FETCH_PROCESS_SUFFIX = ":source_browser_fetch"
  private const val FETCH_DATA_DIR_SUFFIX = "source_browser_fetch"
  const val INLINE_RESULT_LIMIT_BYTES = 64 * 1024
  const val MAX_FD_RESULT_BYTES = 4 * 1024 * 1024

  @Volatile private var dataDirInitialized = false
  @Volatile private var isolatedDirApplied = false

  fun ensureIsolatedDataDir(): Boolean {
    if (dataDirInitialized) return isolatedDirApplied
    synchronized(this) {
      if (dataDirInitialized) return isolatedDirApplied
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        val procName = runCatching { Application.getProcessName() }.getOrDefault("")
        if (procName.endsWith(FETCH_PROCESS_SUFFIX)) {
          try {
            WebView.setDataDirectorySuffix(FETCH_DATA_DIR_SUFFIX)
            isolatedDirApplied = true
          } catch (_: Throwable) {
            isolatedDirApplied = false
          }
        }
      }
      dataDirInitialized = true
      return isolatedDirApplied
    }
  }

  fun isIsolatedDirApplied(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && isolatedDirApplied

  fun isTvDevice(context: Context): Boolean {
    val uiMode = context.getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
    if (uiMode != null && uiMode.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION) {
      return true
    }
    return context.packageManager?.hasSystemFeature(PackageManager.FEATURE_LEANBACK) == true
  }

  fun isBlockedHost(rawHost: String?): Boolean {
    val host = rawHost?.trim()?.lowercase()?.trimEnd('.') ?: return true
    if (host.isEmpty()) return true
    if (host == "localhost" || host.endsWith(".localhost") ||
      host == "local" || host.endsWith(".local") ||
      host == "internal" || host.endsWith(".internal") ||
      host == "home.arpa" || host.endsWith(".home.arpa") ||
      host.contains(':') || host.contains('\\') || host.any(Char::isWhitespace)
    ) {
      return true
    }
    if (!host.contains('.')) {
      return true
    }
    val parts = host.split('.')
    if (parts.size == 4 && parts.all { it.isNotEmpty() && it.length <= 4 && it.all(Char::isDigit) }) {
      if (parts.any { it.length > 1 && it.startsWith('0') }) return true
      val o = parts.map { it.toIntOrNull() ?: return true }
      if (o.any { it !in 0..255 }) return true
      // Allow FakeIP range (198.18.0.0/15) per Invariant 6.
      if (o[0] == 198 && (o[1] == 18 || o[1] == 19)) return false
      if (o[0] == 0 || o[0] == 10 || o[0] == 127) return true
      if (o[0] == 169 && o[1] == 254) return true
      if (o[0] == 172 && o[1] in 16..31) return true
      if (o[0] == 192 && o[1] == 168) return true
      if (o[0] == 100 && o[1] in 64..127) return true
      if (o[0] >= 224) return true
    }
    return false
  }

  private fun hasBackslashInAuthority(rawUrl: String): Boolean {
    val schemeEnd = rawUrl.indexOf("://")
    if (schemeEnd < 0) return false
    val rest = rawUrl.substring(schemeEnd + 3)
    val slashIdx = rest.indexOfAny(charArrayOf('/', '?', '#'))
    val authority = if (slashIdx >= 0) rest.substring(0, slashIdx) else rest
    return authority.contains('\\')
  }

  fun isSafeHttpsUrl(rawUrl: String?): Boolean {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed.isEmpty() || hasBackslashInAuthority(trimmed)) return false
    val uri = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return false
    if (!uri.scheme.equals("https", ignoreCase = true)) return false
    if (!uri.userInfo.isNullOrEmpty()) return false
    return !isBlockedHost(uri.host)
  }

  private fun originMatches(uri: Uri, entry: String): Boolean {
    val trimmed = entry.trim().trimEnd('/')
    if (trimmed.isEmpty()) return false
    val lower = trimmed.lowercase()
    val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
    if (host.isEmpty()) return false
    if (lower.startsWith("https://*.")) {
      if (uri.port != -1 && uri.port != 443) return false
      val base = lower.removePrefix("https://*.").trimEnd('.')
      if (base.isEmpty()) return false
      val suffix = ".$base"
      if (host.length <= suffix.length || !host.endsWith(suffix)) return false
      val sub = host.substring(0, host.length - suffix.length)
      return sub.isNotEmpty() && !sub.startsWith('.') && !sub.endsWith('.')
    }
    val allowed = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return false
    if (!allowed.scheme.equals("https", ignoreCase = true)) return false
    val allowedHost = allowed.host?.lowercase()?.trimEnd('.') ?: return false
    if (host != allowedHost) return false
    val targetPort = if (uri.port == -1) 443 else uri.port
    val allowedPort = if (allowed.port == -1) 443 else allowed.port
    return targetPort == allowedPort
  }

  private fun isAllowedAboutUrl(trimmed: String): Boolean {
    val lower = trimmed.lowercase()
    return lower == "about:blank" ||
      lower.startsWith("about:blank#") ||
      lower.startsWith("about:blank?") ||
      lower == "about:srcdoc" ||
      lower.startsWith("about:srcdoc#") ||
      lower.startsWith("about:srcdoc?")
  }

  private fun isChallengeSubframeUrl(uri: Uri): Boolean {
    if (uri.port != -1 && uri.port != 443) return false
    val lowerHost = uri.host?.lowercase()?.trimEnd('.').orEmpty()
    if (lowerHost == "challenges.cloudflare.com" || lowerHost.endsWith(".challenges.cloudflare.com")) {
      return true
    }
    if (lowerHost == "newassets.hcaptcha.com" ||
      lowerHost == "assets.hcaptcha.com" ||
      lowerHost == "js.hcaptcha.com" ||
      lowerHost == "hcaptcha.com"
    ) {
      return true
    }
    val path = uri.path.orEmpty()
    return (lowerHost == "www.google.com" ||
      lowerHost == "www.recaptcha.net" ||
      lowerHost == "www.gstatic.com") &&
      (path == "/recaptcha" || path.startsWith("/recaptcha/"))
  }

  fun safeHost(rawUrl: String?): String {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed == "about:blank") return ""
    val uri = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return ""
    val scheme = uri.scheme?.lowercase().orEmpty()
    if (scheme != "https" && scheme != "http") return ""
    return uri.host.orEmpty()
  }

  fun isUrlAllowed(
    rawUrl: String?,
    origins: List<String>,
    isMainFrame: Boolean,
    allowAnyHttpsNav: Boolean = false,
  ): Boolean {
    val trimmed = rawUrl?.trim().orEmpty()
    if (isAllowedAboutUrl(trimmed)) return true
    if (!isMainFrame && trimmed.lowercase().startsWith("blob:")) {
      val inner = trimmed.substring(5)
      if (inner.startsWith("null/")) return true
      val innerUri = runCatching { Uri.parse(inner) }.getOrNull() ?: return false
      if (!innerUri.scheme.equals("https", ignoreCase = true)) return false
      return isUrlAllowed(inner, origins, false, allowAnyHttpsNav)
    }
    if (hasBackslashInAuthority(trimmed)) return false
    val uri = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return false
    if (!uri.scheme.equals("https", ignoreCase = true)) return false
    if (!uri.userInfo.isNullOrEmpty()) return false
    if (isBlockedHost(uri.host)) return false
    if (allowAnyHttpsNav) {
      return true
    }
    if (!isMainFrame && isChallengeSubframeUrl(uri)) {
      return true
    }
    return origins.any { originMatches(uri, it) }
  }

  fun parseOrigins(arr: JSONArray?): List<String> {
    if (arr == null || arr.length() == 0) return emptyList()
    val out = ArrayList<String>(arr.length())
    for (i in 0 until arr.length()) {
      val item = arr.optString(i, "").trim()
      if (item.isNotEmpty()) out.add(item)
    }
    return out
  }

  fun unwrapEvalValue(raw: String?): String? {
    if (raw.isNullOrEmpty() || raw == "null" || raw == "undefined") return null
    return try {
      when (val parsed = JSONTokener(raw).nextValue()) {
        null, JSONObject.NULL -> null
        is String -> parsed
        else -> raw
      }
    } catch (_: Throwable) {
      raw
    }
  }

  fun readCookiesObject(url: String): JSONObject {
    val out = JSONObject()
    val raw = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull() ?: return out
    for (part in raw.split(';')) {
      val item = part.trim()
      val eq = item.indexOf('=')
      if (eq <= 0) continue
      val name = item.substring(0, eq).trim()
      val value = item.substring(eq + 1).trim()
      if (name.isNotEmpty() && value.isNotEmpty()) {
        out.put(name, value)
      }
    }
    return out
  }

  fun injectCookies(url: String, cookiesObj: JSONObject?) {
    if (cookiesObj == null || cookiesObj.length() == 0) return
    val cm = runCatching { CookieManager.getInstance() }.getOrNull() ?: return
    val isHttps = runCatching { Uri.parse(url).scheme.equals("https", ignoreCase = true) }.getOrDefault(true)
    val suffix = if (isHttps) "; Path=/; Secure" else "; Path=/"
    cm.setAcceptCookie(true)
    val keys = cookiesObj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      val v = cookiesObj.optString(k, "")
      if (k.isEmpty() || v.isEmpty()) continue
      if (k.any { it == ';' || it == '=' || it == '\r' || it == '\n' }) continue
      if (v.any { it == ';' || it == '\r' || it == '\n' }) continue
      cm.setCookie(url, "$k=$v$suffix")
    }
    runCatching { cm.flush() }
  }

  fun configureWebView(wv: WebView) {
    wv.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      databaseEnabled = false
      allowFileAccess = false
      allowContentAccess = false
      setGeolocationEnabled(false)
      setSupportMultipleWindows(false)
      javaScriptCanOpenWindowsAutomatically = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      mediaPlaybackRequiresUserGesture = true
      useWideViewPort = true
      loadWithOverviewMode = true
    }
    runCatching {
      CookieManager.getInstance().setAcceptCookie(true)
      CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)
    }
  }

  fun buildResultJson(
    ok: Boolean,
    status: Int = 0,
    url: String = "",
    value: String? = null,
    loadSeq: Long = 0L,
    userCancelled: Boolean = false,
    userConfirmed: Boolean = false,
    hiddenOnNav: Boolean = false,
    cookies: JSONObject = JSONObject(),
    error: String? = null,
  ): String {
    val obj = JSONObject()
    obj.put("ok", ok)
    obj.put("status", status)
    obj.put("url", url)
    obj.put("value", value ?: JSONObject.NULL)
    obj.put("loadSeq", loadSeq)
    obj.put("userCancelled", userCancelled)
    obj.put("userConfirmed", userConfirmed)
    obj.put("hiddenOnNav", hiddenOnNav)
    obj.put("cookies", cookies)
    obj.put("error", error ?: JSONObject.NULL)
    return obj.toString()
  }

  fun <T : Parcelable> getBundleParcelable(
    bundle: Bundle?,
    key: String,
    clazz: Class<T>,
  ): T? {
    if (bundle == null) return null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      return bundle.getParcelable(key, clazz)
    }
    @Suppress("DEPRECATION")
    return bundle.getParcelable<T>(key)
  }

  fun toIpcResultReceiver(receiver: ResultReceiver): ResultReceiver {
    val parcel = Parcel.obtain()
    return try {
      receiver.writeToParcel(parcel, 0)
      parcel.setDataPosition(0)
      ResultReceiver.CREATOR.createFromParcel(parcel)
    } finally {
      parcel.recycle()
    }
  }

  fun blockedSubresourceResponse(): WebResourceResponse {
    return WebResourceResponse(
      "text/plain",
      "utf-8",
      403,
      "Forbidden",
      emptyMap(),
      ByteArrayInputStream(ByteArray(0)),
    )
  }
}

internal class BrowserFetchClient(
  activity: Activity,
  private val webViewProvider: () -> WebView?,
  private val allowInteractive: Boolean = true,
  private val onInteractiveHidden: (() -> Unit)? = null,
) {
  private class PendingCommand(
    val what: Int,
    val data: Bundle,
    val requestId: String?,
    var retried: Boolean = false,
  )

  // Static nested ResultReceiver holding only a WeakReference so MainActivity never leaks across Binder.
  private class BridgeResultReceiver(
    handler: Handler,
    private val clientRef: WeakReference<BrowserFetchClient>,
    private val requestId: String,
  ) : ResultReceiver(handler) {
    override fun onReceiveResult(resultCode: Int, resultData: Bundle?) {
      clientRef.get()?.onServiceReply(requestId, resultData)
    }
  }

  private val appContext: Context = activity.applicationContext
  private val activityRef = WeakReference(activity)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val pendingQueue = ArrayDeque<PendingCommand>()
  private val inFlightRequestIds = HashSet<String>()

  @Volatile private var destroyed = false
  @Volatile private var interactiveVisible = false

  private var serviceMessenger: Messenger? = null
  private var bound = false
  private var binding = false
  private var showSeq = 0L

  private val interactiveHidePauseRunnable = Runnable {
    if (destroyed || interactiveVisible) return@Runnable
    onInteractiveHidden?.invoke()
  }

  private val bindTimeoutRunnable = Runnable {
    if (destroyed || !binding || serviceMessenger != null) return@Runnable
    binding = false
    bound = false
    unbindQuietly()
    failPendingCommands("error.sourceBrowserFetchUnavailable")
  }

  private val serviceConnection = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
      mainHandler.removeCallbacks(bindTimeoutRunnable)
      if (destroyed || service == null) {
        binding = false
        bound = false
        serviceMessenger = null
        unbindQuietly()
        return
      }
      binding = false
      bound = true
      serviceMessenger = Messenger(service)
      drainQueue()
    }

    override fun onServiceDisconnected(name: ComponentName?) {
      mainHandler.removeCallbacks(bindTimeoutRunnable)
      serviceMessenger = null
      bound = false
      binding = false
      if (interactiveVisible) {
        interactiveVisible = false
        scheduleInteractiveHideCallback()
      }
      unbindQuietly()
      failInFlightRequests("error.sourceBrowserFetchUnavailable")
    }

    override fun onBindingDied(name: ComponentName?) {
      mainHandler.removeCallbacks(bindTimeoutRunnable)
      serviceMessenger = null
      bound = false
      binding = false
      if (interactiveVisible) {
        interactiveVisible = false
        scheduleInteractiveHideCallback()
      }
      unbindQuietly()
      failInFlightRequests("error.sourceBrowserFetchUnavailable")
      failPendingCommands("error.sourceBrowserFetchUnavailable")
    }

    override fun onNullBinding(name: ComponentName?) {
      mainHandler.removeCallbacks(bindTimeoutRunnable)
      serviceMessenger = null
      bound = false
      binding = false
      if (interactiveVisible) {
        interactiveVisible = false
        scheduleInteractiveHideCallback()
      }
      unbindQuietly()
      failPendingCommands("error.sourceBrowserFetchUnavailable")
    }
  }

  private fun scheduleInteractiveHideCallback() {
    if (onInteractiveHidden == null || destroyed) return
    mainHandler.removeCallbacks(interactiveHidePauseRunnable)
    mainHandler.postDelayed(interactiveHidePauseRunnable, INTERACTIVE_HIDE_PAUSE_DELAY_MS)
  }

  fun isInteractiveVisible(): Boolean = interactiveVisible

  fun onHostResumed() {
    interactiveVisible = false
    mainHandler.removeCallbacks(interactiveHidePauseRunnable)
  }

  fun pauseIdleSessions() {
    if (destroyed) return
    mainHandler.post {
      if (destroyed || interactiveVisible) return@post
      val messenger = serviceMessenger ?: return@post
      val msg = Message.obtain(null, SourceBrowserFetchService.MSG_PAUSE_IDLE)
      try {
        messenger.send(msg)
      } catch (_: Throwable) {}
    }
  }

  fun browserFetch(payloadJson: String): Boolean {
    if (destroyed) return false
    val obj = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return false
    val requestId = obj.optString("requestId", "").trim()
    val op = obj.optString("op", "").trim()
    if (requestId.isEmpty() || op.isEmpty()) return false
    val sourceId = obj.optString("sourceId", "").trim()
    mainHandler.post {
      if (destroyed) return@post
      handleOpOnMain(requestId, op, sourceId, obj, payloadJson)
    }
    return true
  }

  fun clearBrowserFetch(sourceId: String) {
    if (destroyed) return
    val cleanSourceId = sourceId.trim()
    mainHandler.post {
      if (destroyed) return@post
      val wasInteractive = interactiveVisible
      interactiveVisible = false
      if (wasInteractive) scheduleInteractiveHideCallback()
      val hideToken = showSeq
      val data = Bundle().apply {
        putString(SourceBrowserFetchService.EXTRA_SOURCE_ID, cleanSourceId)
        putLong(SourceBrowserFetchService.EXTRA_HIDE_TOKEN, hideToken)
      }
      enqueueOrSend(PendingCommand(SourceBrowserFetchService.MSG_CLEAR, data, requestId = null))
    }
  }

  fun destroy() {
    destroyed = true
    interactiveVisible = false
    mainHandler.removeCallbacks(interactiveHidePauseRunnable)
    mainHandler.removeCallbacks(bindTimeoutRunnable)
    pendingQueue.clear()
    inFlightRequestIds.clear()
    serviceMessenger = null
    binding = false
    if (bound) {
      bound = false
      unbindQuietly()
    }
  }

  private fun handleOpOnMain(
    requestId: String,
    op: String,
    sourceId: String,
    obj: JSONObject,
    payloadJson: String,
  ) {
    if (op == "setVisible") {
      val visible = obj.optBoolean("visible", false)
      val title = obj.optString("title", "").trim()
      val dark = obj.optBoolean("dark", true)
      val manualCapture = obj.optBoolean("manualCapture", false)
      val saveLabel = obj.optString("saveLabel", "").trim()
      val reloadLabel = obj.optString("reloadLabel", "").trim()
      val cancelLabel = obj.optString("cancelLabel", "").trim()
      if (visible) {
        val act = activityRef.get()
        if (!allowInteractive || BrowserFetchPolicy.isTvDevice(act ?: appContext)) {
          deliverToJs(
            requestId,
            BrowserFetchPolicy.buildResultJson(
              ok = false,
              error = "error.sourceBrowserFetchInteractiveUnsupportedTv",
            ),
          )
          return
        }
        if (act == null || act.isFinishing || act.isDestroyed) {
          deliverToJs(
            requestId,
            BrowserFetchPolicy.buildResultJson(
              ok = false,
              error = "error.sourceBrowserFetchUnavailable",
            ),
          )
          return
        }
        val token = maxOf(showSeq + 1L, SystemClock.elapsedRealtimeNanos())
        showSeq = token
        mainHandler.removeCallbacks(interactiveHidePauseRunnable)
        interactiveVisible = true
        val intent = Intent(act, SourceBrowserFetchActivity::class.java).apply {
          addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
          putExtra(SourceBrowserFetchService.EXTRA_SOURCE_ID, sourceId.ifEmpty { "default" })
          putExtra(SourceBrowserFetchService.EXTRA_TITLE, title)
          putExtra(SourceBrowserFetchService.EXTRA_DARK, dark)
          putExtra(SourceBrowserFetchService.EXTRA_MANUAL_CAPTURE, manualCapture)
          putExtra(SourceBrowserFetchService.EXTRA_SAVE_LABEL, saveLabel)
          putExtra(SourceBrowserFetchService.EXTRA_RELOAD_LABEL, reloadLabel)
          putExtra(SourceBrowserFetchService.EXTRA_CANCEL_LABEL, cancelLabel)
          putExtra(SourceBrowserFetchService.EXTRA_SHOW_TOKEN, token)
        }
        try {
          act.startActivity(intent)
          deliverToJs(requestId, BrowserFetchPolicy.buildResultJson(ok = true))
        } catch (_: Throwable) {
          interactiveVisible = false
          deliverToJs(
            requestId,
            BrowserFetchPolicy.buildResultJson(
              ok = false,
              error = "error.sourceBrowserFetchUnavailable",
            ),
          )
        }
        return
      }
      // visible == false: close interactive host in `:source_browser_fetch`.
      val wasInteractive = interactiveVisible
      interactiveVisible = false
      if (wasInteractive) scheduleInteractiveHideCallback()
      val hideToken = showSeq
      if (serviceMessenger == null && !bound && !binding) {
        deliverToJs(requestId, BrowserFetchPolicy.buildResultJson(ok = true))
        return
      }
      val receiver = BrowserFetchPolicy.toIpcResultReceiver(
        BridgeResultReceiver(mainHandler, WeakReference(this), requestId),
      )
      val data = Bundle().apply {
        putString(SourceBrowserFetchService.EXTRA_PAYLOAD, payloadJson)
        putLong(SourceBrowserFetchService.EXTRA_HIDE_TOKEN, hideToken)
        putParcelable(SourceBrowserFetchService.EXTRA_RECEIVER, receiver)
      }
      inFlightRequestIds.add(requestId)
      enqueueOrSend(PendingCommand(SourceBrowserFetchService.MSG_OP, data, requestId))
      return
    }

    val receiver = BrowserFetchPolicy.toIpcResultReceiver(
      BridgeResultReceiver(mainHandler, WeakReference(this), requestId),
    )
    val data = Bundle().apply {
      putString(SourceBrowserFetchService.EXTRA_PAYLOAD, payloadJson)
      putParcelable(SourceBrowserFetchService.EXTRA_RECEIVER, receiver)
    }
    inFlightRequestIds.add(requestId)
    enqueueOrSend(PendingCommand(SourceBrowserFetchService.MSG_OP, data, requestId))
  }

  private fun enqueueOrSend(cmd: PendingCommand) {
    if (destroyed) return
    val messenger = serviceMessenger
    if (messenger != null) {
      sendNow(messenger, cmd)
      return
    }
    if (pendingQueue.size >= MAX_PENDING_COMMANDS) {
      val reqId = cmd.requestId
      if (reqId != null && inFlightRequestIds.remove(reqId)) {
        deliverToJs(
          reqId,
          BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchUnavailable"),
        )
      }
      return
    }
    pendingQueue.addLast(cmd)
    ensureBound()
  }

  private fun ensureBound() {
    if (destroyed || binding || serviceMessenger != null) return
    binding = true
    val intent = Intent(appContext, SourceBrowserFetchService::class.java)
    val ok = try {
      appContext.bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE)
    } catch (_: Throwable) {
      false
    }
    if (!ok) {
      binding = false
      bound = false
      failPendingCommands("error.sourceBrowserFetchUnavailable")
      return
    }
    bound = true
    mainHandler.removeCallbacks(bindTimeoutRunnable)
    mainHandler.postDelayed(bindTimeoutRunnable, BIND_TIMEOUT_MS)
  }

  private fun drainQueue() {
    val messenger = serviceMessenger ?: return
    while (pendingQueue.isNotEmpty() && serviceMessenger != null && !destroyed) {
      val cmd = pendingQueue.removeFirst()
      sendNow(messenger, cmd)
    }
  }

  private fun sendNow(messenger: Messenger, cmd: PendingCommand) {
    val msg = Message.obtain(null, cmd.what).apply {
      data = Bundle(cmd.data)
    }
    try {
      messenger.send(msg)
    } catch (_: Throwable) {
      serviceMessenger = null
      bound = false
      binding = false
      unbindQuietly()
      if (!cmd.retried && !destroyed) {
        cmd.retried = true
        pendingQueue.addFirst(cmd)
        ensureBound()
      } else {
        val reqId = cmd.requestId
        if (reqId != null && inFlightRequestIds.remove(reqId)) {
          deliverToJs(
            reqId,
            BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchUnavailable"),
          )
        }
      }
    }
  }

  private fun failPendingCommands(errorKey: String) {
    val snapshot = ArrayList(pendingQueue)
    pendingQueue.clear()
    for (cmd in snapshot) {
      val reqId = cmd.requestId ?: continue
      if (inFlightRequestIds.remove(reqId)) {
        deliverToJs(reqId, BrowserFetchPolicy.buildResultJson(ok = false, error = errorKey))
      }
    }
  }

  private fun failInFlightRequests(errorKey: String) {
    if (inFlightRequestIds.isEmpty()) return
    val queuedIds = pendingQueue.mapNotNull { it.requestId }.toHashSet()
    val deadIds = inFlightRequestIds.filterNot { queuedIds.contains(it) }
    for (reqId in deadIds) {
      inFlightRequestIds.remove(reqId)
      deliverToJs(reqId, BrowserFetchPolicy.buildResultJson(ok = false, error = errorKey))
    }
  }

  private fun unbindQuietly() {
    try {
      appContext.unbindService(serviceConnection)
    } catch (_: Throwable) {}
  }

  private fun closeResultFdQuietly(resultData: Bundle?) {
    if (resultData == null) return
    runCatching {
      resultData.classLoader = ParcelFileDescriptor::class.java.classLoader
      BrowserFetchPolicy.getBundleParcelable(
        resultData,
        SourceBrowserFetchService.EXTRA_RESULT_FD,
        ParcelFileDescriptor::class.java,
      )?.close()
    }
  }

  private fun onServiceReply(requestId: String, resultData: Bundle?) {
    if (destroyed || !inFlightRequestIds.remove(requestId)) {
      closeResultFdQuietly(resultData)
      return
    }
    val resultJson = readResultFromBundle(resultData)
    deliverToJs(requestId, resultJson)
  }

  private fun readResultFromBundle(resultData: Bundle?): String {
    if (resultData == null) {
      return BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed")
    }
    resultData.classLoader = ParcelFileDescriptor::class.java.classLoader
    val pfd = BrowserFetchPolicy.getBundleParcelable(
      resultData,
      SourceBrowserFetchService.EXTRA_RESULT_FD,
      ParcelFileDescriptor::class.java,
    )
    if (pfd != null) {
      return try {
        ParcelFileDescriptor.AutoCloseInputStream(pfd).use { input ->
          val out = ByteArrayOutputStream()
          val buf = ByteArray(16 * 1024)
          var total = 0
          while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            total += n
            if (total > BrowserFetchPolicy.MAX_FD_RESULT_BYTES) {
              return BrowserFetchPolicy.buildResultJson(
                ok = false,
                error = "error.sourceBrowserFetchFailed",
              )
            }
            out.write(buf, 0, n)
          }
          String(out.toByteArray(), Charsets.UTF_8)
        }
      } catch (_: Throwable) {
        BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed")
      }
    }
    return resultData.getString(SourceBrowserFetchService.EXTRA_RESULT_JSON)
      ?: BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed")
  }

  private fun deliverToJs(requestId: String, resultJson: String) {
    if (destroyed) return
    val act = activityRef.get()
    if (act == null || act.isFinishing || act.isDestroyed) return
    val wv = webViewProvider() ?: return
    val quotedId = JSONObject.quote(requestId)
    val quotedRes = JSONObject.quote(resultJson)
      .replace("\u2028", "\\u2028")
      .replace("\u2029", "\\u2029")
    val js = "window.__HG_ANDROID_BFETCH_CB__ && window.__HG_ANDROID_BFETCH_CB__($quotedId, $quotedRes);"
    try {
      wv.evaluateJavascript(js, null)
    } catch (_: Throwable) {}
  }

  companion object {
    private const val BIND_TIMEOUT_MS = 5000L
    private const val INTERACTIVE_HIDE_PAUSE_DELAY_MS = 350L
    private const val MAX_PENDING_COMMANDS = 64
  }
}

internal class FetchSession(
  val sourceId: String,
  val contextWrapper: MutableContextWrapper,
  val webView: WebView,
) {
  @Volatile var allowedOrigins: List<String> = emptyList()
  @Volatile var allowAnyHttpsNav: Boolean = false
  @Volatile var manualCapture: Boolean = false
  @Volatile var initialUrl: String = ""
  @Volatile var lastStatus: Int = 0
  @Volatile var loadSeq: Long = 0L
  @Volatile var loadError: String? = null
  @Volatile var userCancelled: Boolean = false
  @Volatile var userConfirmed: Boolean = false
  @Volatile var autoHiddenOnNav: Boolean = false
  @Volatile var destroyed: Boolean = false
  @Volatile var paused: Boolean = false
  var inFlightEvals: Int = 0
  var loadingMainFrame: Boolean = false
  var idlePauseRunnable: Runnable? = null
}

internal object BrowserFetchSessionPool {
  private const val MAX_SESSIONS = 4
  private const val IDLE_PAUSE_DELAY_MS = 5000L
  private const val NAV_FALLBACK_PAUSE_DELAY_MS = 15000L
  private val mainHandler = Handler(Looper.getMainLooper())
  private val sessions = LinkedHashMap<String, FetchSession>(4, 0.75f, true)
  private var activeActivity: SourceBrowserFetchActivity? = null
  private var hiddenUpToToken: Long = 0L

  fun get(sourceId: String): FetchSession? {
    val key = sourceId.ifEmpty { "default" }
    val session = sessions[key]
    return if (session != null && !session.destroyed) session else null
  }

  fun resumeSession(session: FetchSession) {
    if (session.destroyed) return
    session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
    session.idlePauseRunnable = null
    session.paused = false
    runCatching {
      session.webView.resumeTimers()
      session.webView.onResume()
    }
  }

  private fun pauseTimersIfAllIdle() {
    if (activeActivity != null) return
    val live = sessions.values.filter { !it.destroyed }
    if (live.isNotEmpty() && live.all { it.paused }) {
      runCatching { live.first().webView.pauseTimers() }
    }
  }

  fun pauseSessionIfIdle(session: FetchSession, forceImmediate: Boolean = false) {
    if (session.destroyed) return
    if (activeActivity?.currentSourceId == session.sourceId) return
    if (!forceImmediate && (session.inFlightEvals > 0 || session.loadingMainFrame)) return
    session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
    session.idlePauseRunnable = null
    if (!session.paused) {
      runCatching { session.webView.onPause() }
      session.paused = true
    }
    pauseTimersIfAllIdle()
  }

  fun scheduleIdlePause(session: FetchSession, delayMs: Long = IDLE_PAUSE_DELAY_MS) {
    session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
    session.idlePauseRunnable = null
    if (session.destroyed) return
    val runnable = Runnable {
      session.idlePauseRunnable = null
      pauseSessionIfIdle(session, forceImmediate = false)
    }
    session.idlePauseRunnable = runnable
    mainHandler.postDelayed(runnable, delayMs)
  }

  fun scheduleNavFallbackPause(session: FetchSession) {
    session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
    session.idlePauseRunnable = null
    if (session.destroyed) return
    val runnable = Runnable {
      session.idlePauseRunnable = null
      session.loadingMainFrame = false
      pauseSessionIfIdle(session, forceImmediate = false)
    }
    session.idlePauseRunnable = runnable
    mainHandler.postDelayed(runnable, NAV_FALLBACK_PAUSE_DELAY_MS)
  }

  fun pauseAllIdleSessions() {
    val activeId = activeActivity?.currentSourceId
    for (session in sessions.values) {
      if (session.destroyed || session.sourceId == activeId) continue
      session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
      session.idlePauseRunnable = null
      if (!session.paused) {
        runCatching { session.webView.onPause() }
        session.paused = true
      }
    }
    pauseTimersIfAllIdle()
  }

  fun pauseActivitySession(session: FetchSession) {
    if (session.destroyed) return
    session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
    session.idlePauseRunnable = null
    if (!session.paused) {
      runCatching { session.webView.onPause() }
      session.paused = true
    }
    val live = sessions.values.filter { !it.destroyed }
    if (live.isNotEmpty() && live.all { it.paused }) {
      runCatching { session.webView.pauseTimers() }
    }
  }

  fun getOrCreate(appContext: Context, sourceId: String): FetchSession {
    val key = sourceId.ifEmpty { "default" }
    sessions[key]?.takeIf { !it.destroyed }?.let { return it }

    evictOverflowIfNeeded()

    val wrapper = MutableContextWrapper(appContext.applicationContext)
    val wv = WebView(wrapper)
    BrowserFetchPolicy.configureWebView(wv)
    layoutHeadlessWebView(appContext, wv)

    val session = FetchSession(key, wrapper, wv)
    wv.webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
        session.lastStatus = 0
        session.loadError = null
        if (!url.isNullOrBlank() && url != "about:blank") {
          session.loadingMainFrame = true
          updateActiveHost(session, BrowserFetchPolicy.safeHost(url))
          if (!session.manualCapture) {
            autoHideOnNavigation(session)
          }
        }
      }

      override fun onPageFinished(view: WebView?, url: String?) {
        session.loadingMainFrame = false
        session.loadSeq += 1L
        if (!url.isNullOrBlank() && url != "about:blank") {
          updateActiveHost(session, BrowserFetchPolicy.safeHost(url))
        }
        scheduleIdlePause(session)
      }

      override fun onReceivedHttpError(
        view: WebView?,
        request: WebResourceRequest?,
        errorResponse: WebResourceResponse?,
      ) {
        if (request?.isForMainFrame == true && errorResponse != null) {
          session.lastStatus = errorResponse.statusCode
        }
      }

      override fun onReceivedError(
        view: WebView?,
        request: WebResourceRequest?,
        error: WebResourceError?,
      ) {
        if (request?.isForMainFrame == true) {
          session.loadingMainFrame = false
          session.loadError = "error.sourceBrowserFetchFailed"
          session.loadSeq += 1L
          scheduleIdlePause(session)
        }
      }

      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val target = request?.url?.toString()
        val isMain = request?.isForMainFrame ?: true
        return !BrowserFetchPolicy.isUrlAllowed(
          target,
          session.allowedOrigins,
          isMain,
          session.allowAnyHttpsNav,
        )
      }

      @Deprecated("Deprecated in Java")
      override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
        return !BrowserFetchPolicy.isUrlAllowed(
          url,
          session.allowedOrigins,
          true,
          session.allowAnyHttpsNav,
        )
      }

      override fun shouldInterceptRequest(
        view: WebView?,
        request: WebResourceRequest?,
      ): WebResourceResponse? {
        val uri = request?.url ?: return null
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme == "data" || scheme == "blob" || scheme == "about") {
          return null
        }
        if (scheme != "https") {
          return BrowserFetchPolicy.blockedSubresourceResponse()
        }
        if (!uri.userInfo.isNullOrEmpty() || BrowserFetchPolicy.isBlockedHost(uri.host)) {
          return BrowserFetchPolicy.blockedSubresourceResponse()
        }
        return null
      }
    }

    wv.webChromeClient = object : WebChromeClient() {
      override fun onJsAlert(
        view: WebView?,
        url: String?,
        message: String?,
        result: JsResult?,
      ): Boolean {
        result?.cancel()
        return true
      }

      override fun onJsConfirm(
        view: WebView?,
        url: String?,
        message: String?,
        result: JsResult?,
      ): Boolean {
        result?.cancel()
        return true
      }

      override fun onJsPrompt(
        view: WebView?,
        url: String?,
        message: String?,
        defaultValue: String?,
        result: JsPromptResult?,
      ): Boolean {
        result?.cancel()
        return true
      }

      override fun onJsBeforeUnload(
        view: WebView?,
        url: String?,
        message: String?,
        result: JsResult?,
      ): Boolean {
        result?.cancel()
        return true
      }

      override fun onPermissionRequest(request: PermissionRequest?) {
        request?.deny()
      }

      override fun onGeolocationPermissionsShowPrompt(
        origin: String?,
        callback: GeolocationPermissions.Callback?,
      ) {
        callback?.invoke(origin, false, false)
      }

      override fun onCreateWindow(
        view: WebView?,
        isDialog: Boolean,
        isUserGesture: Boolean,
        resultMsg: Message?,
      ): Boolean {
        return false
      }
    }

    sessions[key] = session
    return session
  }

  fun isShowTokenHidden(token: Long): Boolean = token > 0L && token <= hiddenUpToToken

  fun attachActivity(activity: SourceBrowserFetchActivity) {
    val previous = activeActivity
    if (previous != null && previous !== activity) {
      previous.detachAndFinish(markCancelled = false)
    }
    activeActivity = activity
  }

  fun onActivityDetached(activity: SourceBrowserFetchActivity) {
    if (activeActivity === activity) {
      activeActivity = null
    }
  }

  fun updateActiveHost(session: FetchSession, host: String) {
    val act = activeActivity ?: return
    if (act.currentSourceId == session.sourceId) {
      act.updateHost(host)
    }
  }

  fun autoHideOnNavigation(session: FetchSession) {
    val act = activeActivity ?: return
    if (act.currentSourceId == session.sourceId && !session.manualCapture) {
      session.autoHiddenOnNav = true
      act.hideSilentlyOnNavigation()
    }
  }

  fun detachAndFinishActivity(sourceId: String, hideToken: Long) {
    if (hideToken > hiddenUpToToken) {
      hiddenUpToToken = hideToken
    }
    val act = activeActivity ?: return
    if (sourceId.isEmpty() || act.currentSourceId == sourceId) {
      act.detachAndFinish(markCancelled = false)
    }
  }

  fun clear(sourceId: String, hideToken: Long) {
    if (hideToken > hiddenUpToToken) {
      hiddenUpToToken = hideToken
    }
    if (sourceId.isEmpty()) {
      activeActivity?.detachAndFinish(markCancelled = false)
      val all = ArrayList(sessions.values)
      sessions.clear()
      for (s in all) destroySession(s)
    } else {
      val act = activeActivity
      if (act != null && act.currentSourceId == sourceId) {
        act.detachAndFinish(markCancelled = false)
      }
      sessions.remove(sourceId)?.let { destroySession(it) }
    }
    clearIsolatedStorage()
  }

  fun destroyAllSessionsOnly() {
    hiddenUpToToken = 0L
    activeActivity?.detachAndFinish(markCancelled = false)
    val all = ArrayList(sessions.values)
    sessions.clear()
    for (s in all) destroySession(s)
  }

  private fun evictOverflowIfNeeded() {
    while (sessions.size >= MAX_SESSIONS) {
      val activeId = activeActivity?.currentSourceId
      val victimKey = sessions.keys.firstOrNull { it != activeId } ?: break
      sessions.remove(victimKey)?.let { destroySession(it) }
    }
  }

  private fun layoutHeadlessWebView(context: Context, wv: WebView) {
    val density = context.resources.displayMetrics.density.coerceAtLeast(1f)
    val w = (390f * density).toInt().coerceAtLeast(390)
    val h = (720f * density).toInt().coerceAtLeast(720)
    runCatching {
      wv.measure(
        View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY),
        View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY),
      )
      wv.layout(0, 0, w, h)
    }
  }

  private fun destroySession(session: FetchSession) {
    if (session.destroyed) return
    session.destroyed = true
    session.idlePauseRunnable?.let { mainHandler.removeCallbacks(it) }
    session.idlePauseRunnable = null
    session.loadingMainFrame = false
    session.inFlightEvals = 0
    val wv = session.webView
    runCatching {
      (wv.parent as? ViewGroup)?.removeView(wv)
      session.contextWrapper.baseContext = session.contextWrapper.applicationContext
      wv.stopLoading()
      wv.loadUrl("about:blank")
      wv.clearHistory()
      wv.clearCache(true)
      wv.onPause()
      wv.destroy()
    }
    pauseTimersIfAllIdle()
  }

  private fun clearIsolatedStorage() {
    if (BrowserFetchPolicy.isIsolatedDirApplied()) {
      runCatching {
        val cm = CookieManager.getInstance()
        cm.removeAllCookies {
          runCatching { cm.flush() }
        }
      }
      runCatching { WebStorage.getInstance().deleteAllData() }
    } else {
      // API 24-27 shares WebView data dir with the main process: NEVER wipe WebStorage!
      runCatching {
        val cm = CookieManager.getInstance()
        cm.removeSessionCookies {
          runCatching { cm.flush() }
        }
      }
    }
  }
}

class SourceBrowserFetchService : Service() {
  private class IncomingHandler(
    service: SourceBrowserFetchService,
  ) : Handler(Looper.getMainLooper()) {
    private val serviceRef = WeakReference(service)

    override fun handleMessage(msg: Message) {
      val svc = serviceRef.get() ?: return
      svc.handleIncomingMessage(msg)
    }
  }

  private lateinit var messenger: Messenger

  override fun onCreate() {
    BrowserFetchPolicy.ensureIsolatedDataDir()
    super.onCreate()
    messenger = Messenger(IncomingHandler(this))
  }

  override fun onBind(intent: Intent?): IBinder = messenger.binder

  override fun onDestroy() {
    BrowserFetchSessionPool.destroyAllSessionsOnly()
    super.onDestroy()
  }

  private fun handleIncomingMessage(msg: Message) {
    val data = msg.data
    when (msg.what) {
      MSG_CLEAR -> {
        val sourceId = data.getString(EXTRA_SOURCE_ID)?.trim().orEmpty()
        val hideToken = data.getLong(EXTRA_HIDE_TOKEN, 0L)
        BrowserFetchSessionPool.clear(sourceId, hideToken)
      }
      MSG_PAUSE_IDLE -> {
        BrowserFetchSessionPool.pauseAllIdleSessions()
      }
      MSG_OP -> {
        data.classLoader = ResultReceiver::class.java.classLoader
        val payloadJson = data.getString(EXTRA_PAYLOAD) ?: return
        val hideToken = data.getLong(EXTRA_HIDE_TOKEN, 0L)
        val receiver = BrowserFetchPolicy.getBundleParcelable(
          data,
          EXTRA_RECEIVER,
          ResultReceiver::class.java,
        ) ?: return
        handleOp(payloadJson, hideToken, receiver)
      }
    }
  }

  private fun handleOp(payloadJson: String, hideToken: Long, receiver: ResultReceiver) {
    val obj = runCatching { JSONObject(payloadJson) }.getOrNull()
    if (obj == null) {
      deliver(receiver, BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed"))
      return
    }
    val op = obj.optString("op", "").trim()
    val sourceId = obj.optString("sourceId", "").trim().ifEmpty { "default" }

    when (op) {
      "navigate" -> {
        val url = obj.optString("url", "").trim()
        val origins = BrowserFetchPolicy.parseOrigins(obj.optJSONArray("allowedOrigins"))
        val allowAnyHttpsNav = obj.optBoolean("allowAnyHttpsNav", false)
        if (url.isEmpty() || !BrowserFetchPolicy.isUrlAllowed(url, origins, true, allowAnyHttpsNav)) {
          deliver(
            receiver,
            BrowserFetchPolicy.buildResultJson(
              ok = false,
              url = url,
              error = "error.sourceBrowserFetchFailed",
            ),
          )
          return
        }
        val session = BrowserFetchSessionPool.getOrCreate(applicationContext, sourceId)
        val wv = session.webView
        runCatching { wv.stopLoading() }
        session.allowedOrigins = origins
        session.allowAnyHttpsNav = allowAnyHttpsNav
        session.manualCapture = false
        session.initialUrl = url
        session.lastStatus = 0
        session.loadError = null
        session.userCancelled = false
        session.userConfirmed = false
        session.autoHiddenOnNav = false
        val seqBefore = session.loadSeq
        BrowserFetchPolicy.injectCookies(url, obj.optJSONObject("cookies"))
        BrowserFetchSessionPool.resumeSession(session)
        session.loadingMainFrame = true
        wv.loadUrl(url)
        BrowserFetchSessionPool.scheduleNavFallbackPause(session)
        val nativeUrl = runCatching { wv.url.orEmpty() }.getOrDefault("")
        deliver(
          receiver,
          BrowserFetchPolicy.buildResultJson(
            ok = true,
            status = session.lastStatus,
            url = nativeUrl,
            loadSeq = seqBefore,
          ),
        )
      }

      "eval" -> {
        val script = obj.optString("script", "")
        val session = BrowserFetchSessionPool.get(sourceId)
        if (session == null || script.isEmpty()) {
          deliver(
            receiver,
            BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed"),
          )
          return
        }
        if (session.userCancelled || session.userConfirmed) {
          val nativeUrl = runCatching { session.webView.url.orEmpty() }.getOrDefault("")
          deliver(
            receiver,
            BrowserFetchPolicy.buildResultJson(
              ok = true,
              status = session.lastStatus,
              url = nativeUrl,
              loadSeq = session.loadSeq,
              userCancelled = session.userCancelled,
              userConfirmed = session.userConfirmed,
              hiddenOnNav = session.autoHiddenOnNav,
              error = session.loadError,
            ),
          )
          return
        }
        BrowserFetchSessionPool.resumeSession(session)
        session.inFlightEvals += 1
        try {
          session.webView.evaluateJavascript(script) { raw ->
            session.inFlightEvals = (session.inFlightEvals - 1).coerceAtLeast(0)
            if (session.destroyed) {
              deliver(
                receiver,
                BrowserFetchPolicy.buildResultJson(
                  ok = false,
                  error = "error.sourceBrowserFetchCancelled",
                ),
              )
              return@evaluateJavascript
            }
            BrowserFetchSessionPool.scheduleIdlePause(session)
            val value = BrowserFetchPolicy.unwrapEvalValue(raw)
            val nativeUrl = runCatching { session.webView.url.orEmpty() }.getOrDefault("")
            deliver(
              receiver,
              BrowserFetchPolicy.buildResultJson(
                ok = true,
                status = session.lastStatus,
                url = nativeUrl,
                value = value,
                loadSeq = session.loadSeq,
                userCancelled = session.userCancelled,
                userConfirmed = session.userConfirmed,
                hiddenOnNav = session.autoHiddenOnNav,
                error = session.loadError,
              ),
            )
          }
        } catch (_: Throwable) {
          session.inFlightEvals = (session.inFlightEvals - 1).coerceAtLeast(0)
          BrowserFetchSessionPool.scheduleIdlePause(session)
          deliver(
            receiver,
            BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed"),
          )
        }
      }

      "setVisible" -> {
        val visible = obj.optBoolean("visible", false)
        if (visible) {
          val err = if (BrowserFetchPolicy.isTvDevice(applicationContext)) {
            "error.sourceBrowserFetchInteractiveUnsupportedTv"
          } else {
            "error.sourceBrowserFetchUnavailable"
          }
          deliver(receiver, BrowserFetchPolicy.buildResultJson(ok = false, error = err))
          return
        }
        BrowserFetchSessionPool.detachAndFinishActivity(sourceId, hideToken)
        deliver(receiver, BrowserFetchPolicy.buildResultJson(ok = true))
      }

      "cookies" -> {
        val url = obj.optString("url", "").trim()
        val session = BrowserFetchSessionPool.get(sourceId)
        val allowed = if (session != null && session.allowedOrigins.isNotEmpty()) {
          BrowserFetchPolicy.isUrlAllowed(url, session.allowedOrigins, true)
        } else {
          BrowserFetchPolicy.isSafeHttpsUrl(url)
        }
        if (url.isEmpty() || !allowed) {
          deliver(
            receiver,
            BrowserFetchPolicy.buildResultJson(
              ok = false,
              url = url,
              error = "error.sourceBrowserFetchFailed",
            ),
          )
          return
        }
        val cookies = BrowserFetchPolicy.readCookiesObject(url)
        deliver(
          receiver,
          BrowserFetchPolicy.buildResultJson(ok = true, url = url, cookies = cookies),
        )
      }

      else -> {
        deliver(
          receiver,
          BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed"),
        )
      }
    }
  }

  private fun deliver(receiver: ResultReceiver, resultJson: String) {
    val bytes = resultJson.toByteArray(Charsets.UTF_8)
    if (bytes.size <= BrowserFetchPolicy.INLINE_RESULT_LIMIT_BYTES) {
      val bundle = Bundle().apply { putString(EXTRA_RESULT_JSON, resultJson) }
      runCatching { receiver.send(RESULT_OK, bundle) }
      return
    }
    var pfd: ParcelFileDescriptor? = null
    var tmp: File? = null
    try {
      tmp = File.createTempFile("bfetch-", ".json", cacheDir)
      FileOutputStream(tmp).use { fos ->
        fos.write(bytes)
        fos.flush()
      }
      pfd = ParcelFileDescriptor.open(tmp, ParcelFileDescriptor.MODE_READ_ONLY)
      tmp.delete()
      tmp = null
      val bundle = Bundle().apply { putParcelable(EXTRA_RESULT_FD, pfd) }
      receiver.send(RESULT_OK, bundle)
    } catch (_: Throwable) {
      runCatching { tmp?.delete() }
      val fallback = Bundle().apply {
        putString(
          EXTRA_RESULT_JSON,
          BrowserFetchPolicy.buildResultJson(ok = false, error = "error.sourceBrowserFetchFailed"),
        )
      }
      runCatching { receiver.send(RESULT_OK, fallback) }
    } finally {
      runCatching { pfd?.close() }
    }
  }

  companion object {
    const val MSG_OP = 1
    const val MSG_CLEAR = 2
    const val MSG_PAUSE_IDLE = 3
    const val EXTRA_PAYLOAD = "payload"
    const val EXTRA_RECEIVER = "receiver"
    const val EXTRA_RESULT_JSON = "resultJson"
    const val EXTRA_RESULT_FD = "resultFd"
    const val EXTRA_SOURCE_ID = "sourceId"
    const val EXTRA_TITLE = "title"
    const val EXTRA_DARK = "dark"
    const val EXTRA_MANUAL_CAPTURE = "manualCapture"
    const val EXTRA_SAVE_LABEL = "saveLabel"
    const val EXTRA_RELOAD_LABEL = "reloadLabel"
    const val EXTRA_CANCEL_LABEL = "cancelLabel"
    const val EXTRA_SHOW_TOKEN = "showToken"
    const val EXTRA_HIDE_TOKEN = "hideToken"
    const val RESULT_OK = 1
  }
}

class SourceBrowserFetchActivity : AppCompatActivity() {
  internal var currentSourceId: String = ""
    private set
  private var attachedSession: FetchSession? = null
  private var detached = false
  private var darkTheme = true
  private var manualCapture = false
  private var saveLabel = ""
  private var reloadLabel = ""
  private var cancelLabel = ""
  private var backdrop: FrameLayout? = null
  private var card: LinearLayout? = null
  private var topChromeView: LinearLayout? = null
  private var headerDividerView: View? = null
  private var titleView: TextView? = null
  private var hostView: TextView? = null
  private var reloadButtonView: TextView? = null
  private var closeButtonView: TextView? = null
  private var webSlotView: FrameLayout? = null
  private var webVeilView: FrameLayout? = null
  private var veilSpinnerView: ProgressBar? = null
  private var footerDividerView: View? = null
  private var footerView: LinearLayout? = null
  private var footerCancelButtonView: TextView? = null
  private var footerSaveButtonView: TextView? = null

  private fun applyCardSize(manual: Boolean) {
    val cardColumn = card ?: return
    val dm = resources.displayMetrics
    val cardWidth = if (manual) {
      minOf((dm.widthPixels - dp(24)).coerceAtLeast(dp(300)), dp(520))
    } else {
      minOf((dm.widthPixels - dp(32)).coerceAtLeast(dp(300)), dp(400))
    }
    val cardHeight = if (manual) {
      minOf((dm.heightPixels * 0.80f).toInt().coerceAtLeast(dp(380)), dp(620))
    } else {
      minOf((dm.heightPixels * 0.56f).toInt().coerceAtLeast(dp(320)), dp(420))
    }
    cardColumn.layoutParams = FrameLayout.LayoutParams(cardWidth, cardHeight, Gravity.CENTER)
  }

  private fun applyModeAndLabels(
    manual: Boolean,
    save: String,
    reload: String,
    cancel: String,
  ) {
    manualCapture = manual
    saveLabel = save
    reloadLabel = reload
    cancelLabel = cancel
    reloadButtonView?.contentDescription = reload.ifEmpty { "↻" }
    closeButtonView?.contentDescription = cancel.ifEmpty { "✕" }
    footerCancelButtonView?.text = cancel.ifEmpty { "✕" }
    footerSaveButtonView?.text = save.ifEmpty { "✓" }
    val footerVis = if (manual) View.VISIBLE else View.GONE
    footerDividerView?.visibility = footerVis
    footerView?.visibility = footerVis
    applyCardSize(manual)
  }

  internal fun updateHost(host: String) {
    val clean = host.trim()
    hostView?.let { tv ->
      tv.text = clean
      tv.visibility = if (clean.isEmpty()) View.GONE else View.VISIBLE
    }
  }

  private fun applyTheme(dark: Boolean) {
    darkTheme = dark
    // Match HGhubX `--ios-scrim`, `--p-bg`, `--p-s2`, `--p-on`, `--p-mut`, `--ios-edge`.
    val scrimColor = Color.parseColor(if (dark) "#8C000000" else "#4D1C1B18")
    val bgColor = Color.parseColor(if (dark) "#191919" else "#EEECE7")
    val surface2Color = Color.parseColor(if (dark) "#2A2A2A" else "#E1DED7")
    val fgColor = Color.parseColor(if (dark) "#F4F1EB" else "#25241F")
    val mutColor = Color.parseColor(if (dark) "#9E9990" else "#6E6A62")
    val edgeColor = Color.parseColor(if (dark) "#1FFFFFFF" else "#1F3C3830")
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = !dark
      isAppearanceLightNavigationBars = !dark
    }
    backdrop?.setBackgroundColor(scrimColor)
    card?.background = GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(22).toFloat()
      setColor(bgColor)
      setStroke(dp(1), edgeColor)
    }
    topChromeView?.setBackgroundColor(bgColor)
    headerDividerView?.setBackgroundColor(edgeColor)
    titleView?.setTextColor(fgColor)
    hostView?.setTextColor(mutColor)
    reloadButtonView?.setTextColor(mutColor)
    closeButtonView?.setTextColor(mutColor)
    webSlotView?.setBackgroundColor(bgColor)
    webVeilView?.setBackgroundColor(bgColor)
    veilSpinnerView?.indeterminateTintList = ColorStateList.valueOf(mutColor)
    footerDividerView?.setBackgroundColor(edgeColor)
    footerView?.setBackgroundColor(bgColor)
    footerCancelButtonView?.apply {
      setTextColor(fgColor)
      background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(12).toFloat()
        setColor(surface2Color)
      }
    }
    footerSaveButtonView?.apply {
      setTextColor(bgColor)
      background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(12).toFloat()
        setColor(fgColor)
      }
    }
    attachedSession?.webView?.setBackgroundColor(bgColor)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    BrowserFetchPolicy.ensureIsolatedDataDir()
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val showToken = intent?.getLongExtra(SourceBrowserFetchService.EXTRA_SHOW_TOKEN, 0L) ?: 0L
    val sourceId = intent?.getStringExtra(SourceBrowserFetchService.EXTRA_SOURCE_ID)?.trim().orEmpty()
    val title = intent?.getStringExtra(SourceBrowserFetchService.EXTRA_TITLE)?.trim().orEmpty()
    val initialDark = intent?.getBooleanExtra(SourceBrowserFetchService.EXTRA_DARK, true) ?: true
    val initialManual =
      intent?.getBooleanExtra(SourceBrowserFetchService.EXTRA_MANUAL_CAPTURE, false) ?: false
    val initialSave =
      intent?.getStringExtra(SourceBrowserFetchService.EXTRA_SAVE_LABEL)?.trim().orEmpty()
    val initialReload =
      intent?.getStringExtra(SourceBrowserFetchService.EXTRA_RELOAD_LABEL)?.trim().orEmpty()
    val initialCancel =
      intent?.getStringExtra(SourceBrowserFetchService.EXTRA_CANCEL_LABEL)?.trim().orEmpty()
    val session = if (BrowserFetchSessionPool.isShowTokenHidden(showToken)) {
      null
    } else {
      BrowserFetchSessionPool.get(sourceId)
    }
    if (session == null) {
      detached = true
      finish()
      return
    }

    val rootBackdrop = FrameLayout(this).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    backdrop = rootBackdrop

    val cardColumn = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      clipToOutline = true
      elevation = dp(14).toFloat()
    }
    card = cardColumn

    val topChrome = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(16), dp(8), dp(6), dp(8))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      )
    }
    topChromeView = topChrome

    val titleStack = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }

    val titleTv = TextView(this).apply {
      text = title
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }
    titleView = titleTv

    val hostTv = TextView(this).apply {
      text = ""
      visibility = View.GONE
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }
    hostView = hostTv
    titleStack.addView(titleTv)
    titleStack.addView(hostTv)

    val reloadBtn = TextView(this).apply {
      text = "↻"
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
      gravity = Gravity.CENTER
      minWidth = dp(40)
      minHeight = dp(40)
      setPadding(dp(8), dp(6), dp(8), dp(6))
      setOnClickListener { reloadCurrentPage() }
    }
    reloadButtonView = reloadBtn

    val closeBtn = TextView(this).apply {
      text = "✕"
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      gravity = Gravity.CENTER
      minWidth = dp(40)
      minHeight = dp(40)
      setPadding(dp(8), dp(6), dp(8), dp(6))
      setOnClickListener { detachAndFinish(markCancelled = true) }
    }
    closeButtonView = closeBtn

    val divider = View(this).apply {
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        dp(1),
      )
    }
    headerDividerView = divider

    val webSlot = FrameLayout(this).apply {
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        0,
        1f,
      )
    }
    webSlotView = webSlot

    val veil = FrameLayout(this).apply {
      visibility = View.GONE
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      )
    }
    val spinner = ProgressBar(this).apply {
      isIndeterminate = true
      layoutParams = FrameLayout.LayoutParams(dp(28), dp(28), Gravity.CENTER)
    }
    veil.addView(spinner)
    webSlot.addView(veil)
    webVeilView = veil
    veilSpinnerView = spinner

    val footerDiv = View(this).apply {
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        dp(1),
      )
    }
    footerDividerView = footerDiv

    val footer = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(14), dp(10), dp(14), dp(10))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      )
    }
    footerView = footer

    val footerCancelBtn = TextView(this).apply {
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      gravity = Gravity.CENTER
      minHeight = dp(40)
      setPadding(dp(16), dp(8), dp(16), dp(8))
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        dp(40),
      ).apply {
        marginEnd = dp(10)
      }
      setOnClickListener { detachAndFinish(markCancelled = true) }
    }
    footerCancelButtonView = footerCancelBtn

    val footerSaveBtn = TextView(this).apply {
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      gravity = Gravity.CENTER
      minHeight = dp(40)
      setPadding(dp(16), dp(8), dp(16), dp(8))
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(
        0,
        dp(40),
        1f,
      )
      setOnClickListener { confirmAndFinish() }
    }
    footerSaveButtonView = footerSaveBtn

    footer.addView(footerCancelBtn)
    footer.addView(footerSaveBtn)

    topChrome.addView(titleStack)
    topChrome.addView(reloadBtn)
    topChrome.addView(closeBtn)
    cardColumn.addView(topChrome)
    cardColumn.addView(divider)
    cardColumn.addView(webSlot)
    cardColumn.addView(footerDiv)
    cardColumn.addView(footer)
    rootBackdrop.addView(cardColumn)
    setContentView(rootBackdrop)
    applyModeAndLabels(initialManual, initialSave, initialReload, initialCancel)
    applyTheme(initialDark)

    ViewCompat.setOnApplyWindowInsetsListener(rootBackdrop) { _, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      rootBackdrop.setPadding(
        bars.left + dp(12),
        bars.top + dp(12),
        bars.right + dp(12),
        maxOf(bars.bottom, ime.bottom) + dp(12),
      )
      insets
    }

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        detachAndFinish(markCancelled = true)
      }
    })

    attachSession(session)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    val showToken = intent.getLongExtra(SourceBrowserFetchService.EXTRA_SHOW_TOKEN, 0L)
    if (BrowserFetchSessionPool.isShowTokenHidden(showToken)) {
      detachAndFinish(markCancelled = false)
      return
    }
    val nextSourceId = intent.getStringExtra(SourceBrowserFetchService.EXTRA_SOURCE_ID)
      ?.trim()
      .orEmpty()
      .ifEmpty { "default" }
    val nextTitle = intent.getStringExtra(SourceBrowserFetchService.EXTRA_TITLE)?.trim().orEmpty()
    val nextDark = intent.getBooleanExtra(SourceBrowserFetchService.EXTRA_DARK, darkTheme)
    val nextManual = intent.getBooleanExtra(SourceBrowserFetchService.EXTRA_MANUAL_CAPTURE, manualCapture)
    val nextSave = intent.getStringExtra(SourceBrowserFetchService.EXTRA_SAVE_LABEL)?.trim().orEmpty()
    val nextReload = intent.getStringExtra(SourceBrowserFetchService.EXTRA_RELOAD_LABEL)?.trim().orEmpty()
    val nextCancel = intent.getStringExtra(SourceBrowserFetchService.EXTRA_CANCEL_LABEL)?.trim().orEmpty()
    titleView?.text = nextTitle
    applyModeAndLabels(nextManual, nextSave, nextReload, nextCancel)
    applyTheme(nextDark)
    attachedSession?.manualCapture = nextManual
    if (nextSourceId != currentSourceId) {
      val nextSession = BrowserFetchSessionPool.get(nextSourceId)
      if (nextSession == null) {
        detachAndFinish(markCancelled = false)
        return
      }
      detachCurrentWebView(markCancelled = false, markConfirmed = false)
      detached = false
      attachSession(nextSession)
    }
  }

  private fun reloadCurrentPage() {
    val session = attachedSession ?: return
    if (session.destroyed) return
    val wv = session.webView
    val cur = runCatching { wv.url.orEmpty() }.getOrDefault("")
    if (cur.isNotEmpty() && cur != "about:blank") {
      runCatching { wv.reload() }
    } else if (session.initialUrl.isNotEmpty()) {
      runCatching { wv.loadUrl(session.initialUrl) }
    }
  }

  private fun confirmAndFinish() {
    if (detached) return
    detached = true
    BrowserFetchSessionPool.onActivityDetached(this)
    detachCurrentWebView(markCancelled = false, markConfirmed = true)
    if (!isFinishing && !isDestroyed) {
      finish()
    }
  }

  private fun attachSession(session: FetchSession) {
    val slot = webSlotView ?: return
    currentSourceId = session.sourceId
    attachedSession = session
    session.manualCapture = manualCapture
    session.userConfirmed = false
    session.autoHiddenOnNav = false
    BrowserFetchSessionPool.attachActivity(this)
    val wv = session.webView
    (wv.parent as? ViewGroup)?.removeView(wv)
    session.contextWrapper.baseContext = this
    wv.setBackgroundColor(Color.parseColor(if (darkTheme) "#191919" else "#EEECE7"))
    wv.layoutParams = FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.MATCH_PARENT,
    )
    val initialHost = BrowserFetchPolicy.safeHost(runCatching { wv.url }.getOrNull() ?: session.initialUrl)
    updateHost(initialHost)
    webVeilView?.visibility = View.GONE
    slot.addView(wv, 0)
    BrowserFetchSessionPool.resumeSession(session)
  }

  internal fun hideSilentlyOnNavigation() {
    webVeilView?.let {
      it.visibility = View.VISIBLE
      it.bringToFront()
    }
    detachAndFinish(markCancelled = false, silent = true)
  }

  private fun detachCurrentWebView(markCancelled: Boolean, markConfirmed: Boolean = false) {
    val session = attachedSession
    attachedSession = null
    if (session != null) {
      if (markConfirmed) {
        session.userConfirmed = true
      } else if (markCancelled) {
        session.userCancelled = true
      }
      if (!session.destroyed) {
        runCatching {
          (session.webView.parent as? ViewGroup)?.removeView(session.webView)
          session.contextWrapper.baseContext = applicationContext
        }
        if (markCancelled) {
          BrowserFetchSessionPool.pauseSessionIfIdle(session, forceImmediate = true)
        } else {
          BrowserFetchSessionPool.scheduleIdlePause(session)
        }
      }
    }
  }

  internal fun detachAndFinish(markCancelled: Boolean, silent: Boolean = false) {
    if (detached) return
    detached = true
    BrowserFetchSessionPool.onActivityDetached(this)
    detachCurrentWebView(markCancelled = markCancelled, markConfirmed = false)
    if (!isFinishing && !isDestroyed) {
      finish()
      if (silent) {
        @Suppress("DEPRECATION")
        overridePendingTransition(0, android.R.anim.fade_out)
      }
    }
  }

  override fun onPause() {
    super.onPause()
    val session = attachedSession
    if (!detached && session != null && !session.destroyed && !isFinishing) {
      runCatching { session.webView.onPause() }
      session.paused = true
    }
  }

  override fun onStop() {
    val session = attachedSession
    if (!detached && session != null && !session.destroyed && !isFinishing) {
      BrowserFetchSessionPool.pauseActivitySession(session)
    }
    super.onStop()
  }

  override fun onResume() {
    super.onResume()
    val session = attachedSession
    if (!detached && session != null && !session.destroyed) {
      BrowserFetchSessionPool.resumeSession(session)
    }
  }

  override fun onDestroy() {
    if (!detached) {
      detachAndFinish(markCancelled = !isChangingConfigurations)
    }
    super.onDestroy()
  }

  private fun dp(value: Int): Int {
    return TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics,
    ).toInt()
  }
}
