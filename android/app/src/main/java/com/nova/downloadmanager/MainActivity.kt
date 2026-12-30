package com.nova.downloadmanager

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.URLConnection

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var bridge: NovaDownloadBridge

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestRuntimePermissions()

        webView = WebView(this)
        setContentView(webView)

        bridge = NovaDownloadBridge(this) { eventName, payload ->
            runOnUiThread {
                val escaped = JSONObject.quote(payload.toString())
                val js = "window.dispatchEvent(new CustomEvent('$eventName',{detail:JSON.parse($escaped)}));"
                webView.evaluateJavascript(js, null)
            }
        }

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true

        webView.addJavascriptInterface(bridge, "NovaAndroid")
        webView.addJavascriptInterface(object {
            @JavascriptInterface
            fun takeSharedUrl(): String = bridge.takeSharedUrl()
        }, "NovaAndroidShare")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                val uri = request?.url ?: return null
                if (uri.host != "appassets.androidplatform.net") {
                    return null
                }
                val rawPath = (uri.path ?: "/").trimStart('/')
                val assetPath = if (rawPath.isEmpty()) "www/index.html" else "www/$rawPath"
                return try {
                    val stream = assets.open(assetPath)
                    val mime = guessMime(assetPath)
                    WebResourceResponse(mime, "UTF-8", stream)
                } catch (_: Exception) {
                    if (!assetPath.contains('.')) {
                        try {
                            WebResourceResponse("text/html", "UTF-8", assets.open("www/index.html"))
                        } catch (_: Exception) {
                            WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))
                        }
                    } else {
                        null
                    }
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val u = request?.url ?: return false
                val scheme = (u.scheme ?: "").lowercase()
                if (u.host == "appassets.androidplatform.net") return false
                if (scheme == "http" || scheme == "https" || scheme == "mailto") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, u))
                    } catch (_: Exception) {}
                    return true
                }
                return false
            }
        }

        handleIncomingIntent(intent)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        webView.loadUrl("https://appassets.androidplatform.net/")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        val extracted: String? = when (intent.action) {
            Intent.ACTION_SEND -> {
                val txt = intent.getStringExtra(Intent.EXTRA_TEXT) ?: ""
                Regex("""(https?://[^\s]+|magnet:\?[^\s]+|ftps?://[^\s]+)""", RegexOption.IGNORE_CASE)
                    .find(txt)?.value
            }
            Intent.ACTION_VIEW -> intent.dataString
            else -> null
        }
        val clean = extracted?.trim()
        if (!clean.isNullOrEmpty() && (URLUtil.isNetworkUrl(clean) || clean.startsWith("magnet:", ignoreCase = true) || clean.startsWith("ftp", ignoreCase = true))) {
            bridge.pushSharedUrl(clean)
        }
    }

    private fun requestRuntimePermissions() {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (needed.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toTypedArray(), 1001)
        }
    }

    private fun guessMime(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".html") -> "text/html"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".ico") -> "image/x-icon"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            else -> URLConnection.guessContentTypeFromName(path) ?: "application/octet-stream"
        }
    }
}
