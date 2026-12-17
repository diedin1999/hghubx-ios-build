package com.hghubx.app

import android.app.Activity
import android.content.Context
import android.os.Build
import android.view.Window
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import java.lang.ref.WeakReference
import java.util.Locale
import org.json.JSONObject

/**
 * Android Material You (API 31+) Monet palette reader and system bar light/dark icon controller.
 *
 * Uses only Android platform resources (`android.R.color.system_*`) and AndroidX Core helpers
 * already bundled with the Tauri Android template — zero extra Gradle/Maven dependencies.
 */
object DynamicColorBridge {
  private const val UNSUPPORTED_JSON = """{"supported":false}"""
  private val cacheLock = Any()

  @Suppress("InlinedApi")
  private val ACCENT1_TONES by lazy(LazyThreadSafetyMode.NONE) {
    arrayOf(
      "10" to android.R.color.system_accent1_10,
      "50" to android.R.color.system_accent1_50,
      "100" to android.R.color.system_accent1_100,
      "200" to android.R.color.system_accent1_200,
      "300" to android.R.color.system_accent1_300,
      "400" to android.R.color.system_accent1_400,
      "500" to android.R.color.system_accent1_500,
      "600" to android.R.color.system_accent1_600,
      "700" to android.R.color.system_accent1_700,
      "800" to android.R.color.system_accent1_800,
      "900" to android.R.color.system_accent1_900,
    )
  }
  @Suppress("InlinedApi")
  private val ACCENT2_TONES by lazy(LazyThreadSafetyMode.NONE) {
    arrayOf(
      "10" to android.R.color.system_accent2_10,
      "50" to android.R.color.system_accent2_50,
      "100" to android.R.color.system_accent2_100,
      "200" to android.R.color.system_accent2_200,
      "300" to android.R.color.system_accent2_300,
      "400" to android.R.color.system_accent2_400,
      "500" to android.R.color.system_accent2_500,
      "600" to android.R.color.system_accent2_600,
      "700" to android.R.color.system_accent2_700,
      "800" to android.R.color.system_accent2_800,
      "900" to android.R.color.system_accent2_900,
    )
  }
  @Suppress("InlinedApi")
  private val ACCENT3_TONES by lazy(LazyThreadSafetyMode.NONE) {
    arrayOf(
      "10" to android.R.color.system_accent3_10,
      "50" to android.R.color.system_accent3_50,
      "100" to android.R.color.system_accent3_100,
      "200" to android.R.color.system_accent3_200,
      "300" to android.R.color.system_accent3_300,
      "400" to android.R.color.system_accent3_400,
      "500" to android.R.color.system_accent3_500,
      "600" to android.R.color.system_accent3_600,
      "700" to android.R.color.system_accent3_700,
      "800" to android.R.color.system_accent3_800,
      "900" to android.R.color.system_accent3_900,
    )
  }
  @Suppress("InlinedApi")
  private val NEUTRAL1_TONES by lazy(LazyThreadSafetyMode.NONE) {
    arrayOf(
      "0" to android.R.color.system_neutral1_0,
      "10" to android.R.color.system_neutral1_10,
      "50" to android.R.color.system_neutral1_50,
      "100" to android.R.color.system_neutral1_100,
      "200" to android.R.color.system_neutral1_200,
      "700" to android.R.color.system_neutral1_700,
      "800" to android.R.color.system_neutral1_800,
      "900" to android.R.color.system_neutral1_900,
      "1000" to android.R.color.system_neutral1_1000,
    )
  }
  @Suppress("InlinedApi")
  private val NEUTRAL2_TONES by lazy(LazyThreadSafetyMode.NONE) {
    arrayOf(
      "50" to android.R.color.system_neutral2_50,
      "100" to android.R.color.system_neutral2_100,
      "200" to android.R.color.system_neutral2_200,
      "300" to android.R.color.system_neutral2_300,
      "400" to android.R.color.system_neutral2_400,
      "500" to android.R.color.system_neutral2_500,
      "600" to android.R.color.system_neutral2_600,
      "700" to android.R.color.system_neutral2_700,
      "800" to android.R.color.system_neutral2_800,
      "900" to android.R.color.system_neutral2_900,
    )
  }
  private val SEMANTIC_ROLE_SPECS = arrayOf(
    "primary" to "system_primary_",
    "onPrimary" to "system_on_primary_",
    "primaryContainer" to "system_primary_container_",
    "onPrimaryContainer" to "system_on_primary_container_",
    "secondary" to "system_secondary_",
    "onSecondary" to "system_on_secondary_",
    "secondaryContainer" to "system_secondary_container_",
    "onSecondaryContainer" to "system_on_secondary_container_",
    "tertiary" to "system_tertiary_",
    "onTertiary" to "system_on_tertiary_",
    "tertiaryContainer" to "system_tertiary_container_",
    "onTertiaryContainer" to "system_on_tertiary_container_",
    "surface" to "system_surface_",
    "surfaceDim" to "system_surface_dim_",
    "surfaceBright" to "system_surface_bright_",
    "surfaceContainerLowest" to "system_surface_container_lowest_",
    "surfaceContainerLow" to "system_surface_container_low_",
    "surfaceContainer" to "system_surface_container_",
    "surfaceContainerHigh" to "system_surface_container_high_",
    "surfaceContainerHighest" to "system_surface_container_highest_",
    "onSurface" to "system_on_surface_",
    "onSurfaceVariant" to "system_on_surface_variant_",
    "outline" to "system_outline_",
    "outlineVariant" to "system_outline_variant_",
    "error" to "system_error_",
    "onError" to "system_on_error_",
    "errorContainer" to "system_error_container_",
    "onErrorContainer" to "system_on_error_container_",
  )
  private const val TONE_COUNT = 11 + 11 + 11 + 9 + 10

  private var semanticIdsResolved = false
  private var darkRoleResIds: IntArray = IntArray(0)
  private var lightRoleResIds: IntArray = IntArray(0)
  private var cacheValid = false
  private var cachedColors: IntArray? = null
  private var cachedPaletteJson: String? = null
  private var lastPushedWebView: WeakReference<WebView>? = null
  private var lastPushedJson: String? = null

  fun isSupported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

  /** Mark the cached Monet snapshot stale (called on onStop / onConfigurationChanged). */
  fun invalidateCache() {
    synchronized(cacheLock) {
      cacheValid = false
    }
  }

  /** Drop the pushed-WebView tracking entry when an Activity/WebView is torn down. */
  fun clearWebViewCache(webView: WebView?) {
    synchronized(cacheLock) {
      if (webView == null || lastPushedWebView?.get() === webView) {
        lastPushedWebView = null
        lastPushedJson = null
      }
    }
  }

  private fun formatRgbHex(rgb: Int): String = String.format(Locale.US, "#%06x", rgb and 0xFFFFFF)

  /**
   * Resolve Android 14+ (API 34+) native Material 3 semantic color resource IDs once per process
   * so repeated reads never incur 56x `Resources.getIdentifier()` scans on the UI thread.
   */
  private fun ensureSemanticResIdsLocked(context: Context) {
    if (semanticIdsResolved || Build.VERSION.SDK_INT < 34) return
    val resources = context.resources
    val dark = IntArray(SEMANTIC_ROLE_SPECS.size)
    val light = IntArray(SEMANTIC_ROLE_SPECS.size)
    for (i in SEMANTIC_ROLE_SPECS.indices) {
      val prefix = SEMANTIC_ROLE_SPECS[i].second
      @Suppress("DiscouragedApi")
      dark[i] = resources.getIdentifier(prefix + "dark", "color", "android")
      @Suppress("DiscouragedApi")
      light[i] = resources.getIdentifier(prefix + "light", "color", "android")
    }
    darkRoleResIds = dark
    lightRoleResIds = light
    semanticIdsResolved = true
  }

  private fun readToneColors(
    context: Context,
    entries: Array<Pair<String, Int>>,
    out: IntArray,
    offset: Int,
  ): Int {
    var cursor = offset
    for ((_, resId) in entries) {
      out[cursor++] = ContextCompat.getColor(context, resId) and 0xFFFFFF
    }
    return cursor
  }

  private fun readSemanticColors(
    context: Context,
    resIds: IntArray,
    out: IntArray,
    offset: Int,
  ): Int {
    var cursor = offset
    for (resId in resIds) {
      if (resId == 0) {
        out[cursor++] = -1
        continue
      }
      out[cursor++] = try {
        ContextCompat.getColor(context, resId) and 0xFFFFFF
      } catch (_: Throwable) {
        -1
      }
    }
    return cursor
  }

  private fun formatToneObject(
    entries: Array<Pair<String, Int>>,
    colors: IntArray,
    offset: Int,
  ): Pair<JSONObject, Int> {
    val obj = JSONObject()
    var cursor = offset
    for ((tone, _) in entries) {
      obj.put(tone, formatRgbHex(colors[cursor++]))
    }
    return obj to cursor
  }

  private fun formatSemanticObject(colors: IntArray, offset: Int): Pair<JSONObject?, Int> {
    val obj = JSONObject()
    var cursor = offset
    for ((key, _) in SEMANTIC_ROLE_SPECS) {
      val rgb = colors[cursor++]
      if (rgb >= 0) {
        obj.put(key, formatRgbHex(rgb))
      }
    }
    return (if (obj.length() > 0) obj else null) to cursor
  }

  /**
   * Read the current Monet system tonal palette (and API 34+ M3 semantic schemes) as JSON.
   * Reuses the cached snapshot while valid and skips JSON/hex rebuilding when raw colors match.
   * Returns `{"supported":false}` cleanly on Android < 12 (API < 31) or if lookup fails.
   */
  fun readPaletteJson(context: Context): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return UNSUPPORTED_JSON
    return synchronized(cacheLock) {
      if (cacheValid && cachedPaletteJson != null) {
        return@synchronized cachedPaletteJson!!
      }
      try {
        val includeSemantic = Build.VERSION.SDK_INT >= 34
        if (includeSemantic) {
          ensureSemanticResIdsLocked(context)
        }
        val total = TONE_COUNT + if (includeSemantic) SEMANTIC_ROLE_SPECS.size * 2 else 0
        val nextColors = IntArray(total)
        var cursor = 0
        cursor = readToneColors(context, ACCENT1_TONES, nextColors, cursor)
        cursor = readToneColors(context, ACCENT2_TONES, nextColors, cursor)
        cursor = readToneColors(context, ACCENT3_TONES, nextColors, cursor)
        cursor = readToneColors(context, NEUTRAL1_TONES, nextColors, cursor)
        cursor = readToneColors(context, NEUTRAL2_TONES, nextColors, cursor)
        if (includeSemantic) {
          cursor = readSemanticColors(context, darkRoleResIds, nextColors, cursor)
          readSemanticColors(context, lightRoleResIds, nextColors, cursor)
        }

        val prevColors = cachedColors
        val prevJson = cachedPaletteJson
        if (prevColors != null && prevJson != null && prevColors.contentEquals(nextColors)) {
          cacheValid = true
          return@synchronized prevJson
        }

        var fmtCursor = 0
        val (accent1, c1) = formatToneObject(ACCENT1_TONES, nextColors, fmtCursor)
        val (accent2, c2) = formatToneObject(ACCENT2_TONES, nextColors, c1)
        val (accent3, c3) = formatToneObject(ACCENT3_TONES, nextColors, c2)
        val (neutral1, c4) = formatToneObject(NEUTRAL1_TONES, nextColors, c3)
        val (neutral2, c5) = formatToneObject(NEUTRAL2_TONES, nextColors, c4)
        fmtCursor = c5
        val payload = JSONObject()
          .put("supported", true)
          .put("api", Build.VERSION.SDK_INT)
          .put("accent1", accent1)
          .put("accent2", accent2)
          .put("accent3", accent3)
          .put("neutral1", neutral1)
          .put("neutral2", neutral2)
        if (includeSemantic) {
          val (darkScheme, c6) = formatSemanticObject(nextColors, fmtCursor)
          val (lightScheme, _) = formatSemanticObject(nextColors, c6)
          darkScheme?.let { payload.put("schemeDark", it) }
          lightScheme?.let { payload.put("schemeLight", it) }
        }
        val json = payload.toString()
        cachedColors = nextColors
        cachedPaletteJson = json
        cacheValid = true
        json
      } catch (_: Throwable) {
        UNSUPPORTED_JSON
      }
    }
  }

  /**
   * Synchronize status bar and navigation bar icon contrast with the resolved app theme.
   * Works on all Android versions regardless of Material You support or toggle state.
   */
  fun applySystemBarTheme(window: Window, dark: Boolean) {
    try {
      WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = !dark
        isAppearanceLightNavigationBars = !dark
      }
    } catch (_: Throwable) {}
  }

  /**
   * Push the current Monet palette snapshot into the WebView on the UI thread when changed
   * (or when `force` is true on initial WebView attach), updating `window.__HG_DYNAMIC_COLOR__`.
   */
  fun pushToWebView(activity: Activity, webView: WebView?, force: Boolean = false) {
    if (webView == null || activity.isFinishing || activity.isDestroyed) return
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
      val json = readPaletteJson(activity)
      val shouldPush = synchronized(cacheLock) {
        if (!force && lastPushedWebView?.get() === webView && lastPushedJson == json) {
          false
        } else {
          lastPushedWebView = WeakReference(webView)
          lastPushedJson = json
          true
        }
      }
      if (!shouldPush) return@runOnUiThread
      try {
        val quoted = JSONObject.quote(json)
        val js = "(function(){try{var p=JSON.parse($quoted);window.__HG_DYNAMIC_COLOR__=p;" +
          "window.dispatchEvent(new CustomEvent('hg:dynamic-color',{detail:p}));}catch(e){}})();"
        webView.evaluateJavascript(js, null)
      } catch (_: Throwable) {
        synchronized(cacheLock) {
          if (lastPushedWebView?.get() === webView) {
            lastPushedJson = null
          }
        }
      }
    }
  }
}
