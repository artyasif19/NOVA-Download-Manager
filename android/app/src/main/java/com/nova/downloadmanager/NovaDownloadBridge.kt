package com.nova.downloadmanager

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.MediaStore
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.io.PrintWriter
import java.io.RandomAccessFile
import java.net.CookieHandler
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class NovaDownloadBridge(
    private val context: Context,
    private val emitEvent: (String, JSONObject) -> Unit
) {
    private val pool = Executors.newCachedThreadPool()
    private val activeTasks = ConcurrentHashMap<String, ActiveTask>()
    private val prefs = context.getSharedPreferences("nova_android_downloads", Context.MODE_PRIVATE)
    private var pendingSharedUrl: String? = null

    private data class ActiveTask(
        val cancelled: AtomicBoolean = AtomicBoolean(false),
        val reqJson: JSONObject
    )

    private data class FtpTarget(
        val host: String,
        val port: Int,
        val user: String,
        val pass: String,
        val path: String
    )

    init {
        if (CookieHandler.getDefault() == null) {
            CookieHandler.setDefault(CookieManager(null, CookiePolicy.ACCEPT_ALL))
        }
    }

    fun pushSharedUrl(url: String) {
        pendingSharedUrl = url
        val obj = JSONObject().put("url", url)
        emitEvent("nova-android-share", obj)
    }

    @JavascriptInterface
    fun takeSharedUrl(): String {
        val u = pendingSharedUrl ?: ""
        pendingSharedUrl = null
        return u
    }

    @JavascriptInterface
    fun getDefaultDownloadDir(): String {
        val dir = resolveStorageDir()
        if (!dir.exists()) dir.mkdirs()
        return dir.absolutePath
    }

    @JavascriptInterface
    fun getFreeSpaceBytes(): Long {
        return try {
            val dir = resolveStorageDir()
            if (!dir.exists()) dir.mkdirs()
            StatFs(dir.absolutePath).availableBytes
        } catch (_: Exception) {
            0L
        }
    }

    @JavascriptInterface
    fun getAllDownloadsJson(): String {
        return prefs.getString("records", "[]") ?: "[]"
    }

    private fun resolveStorageDir(): File {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            val pub = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "NOVA")
            if (pub.exists() || pub.mkdirs()) return pub
        }
        val appDir = File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir, "NOVA")
        if (!appDir.exists()) appDir.mkdirs()
        return appDir
    }

    private fun exportToPublicDownloadsIfNeeded(file: File, mime: String?) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || !file.exists()) return
        try {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, file.name)
                put(MediaStore.Downloads.MIME_TYPE, mime ?: guessMimeType(file.name))
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/NOVA")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = context.contentResolver
            val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return
            resolver.openOutputStream(itemUri)?.use { out ->
                FileInputStream(file).use { input ->
                    val buf = ByteArray(65536)
                    var n: Int
                    while (input.read(buf).also { n = it } > 0) {
                        out.write(buf, 0, n)
                    }
                }
            }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            resolver.update(itemUri, values, null, null)
        } catch (_: Exception) {
            // Keep app-specific Downloads copy accessible
        }
    }

    @JavascriptInterface
    fun probeUrl(rawUrl: String, headersJson: String, cookies: String): String {
        return try {
            val trimmed = rawUrl.trim()
            if (trimmed.lowercase().startsWith("magnet:")) {
                val dn = Regex("""[?&]dn=([^&]+)""").find(trimmed)?.groupValues?.get(1)
                val name = dn?.let { sanitizeFilename(URLDecoder.decode(it, "UTF-8")) } ?: "Torrent Magnet"
                return JSONObject().apply {
                    put("url", trimmed)
                    put("protocol", "torrent")
                    put("filename", name)
                    put("total_bytes", 0L)
                    put("supports_range", true)
                    put("is_resumable", true)
                    put("is_magnet", true)
                    put("is_torrent", false)
                    put("is_directory", false)
                    put("is_media_page", false)
                }.toString()
            }

            val headers = parseHeadersMap(headersJson)
            val normalized = ensureHttpScheme(trimmed)

            // FTP / FTPS support
            if (normalized.lowercase().startsWith("ftp://") || normalized.lowercase().startsWith("ftps://")) {
                return probeFtpUrl(normalized)
            }

            // Detect social / video portals first (unless already a direct file URL)
            val platform = detectSocialPlatform(normalized)
            if (platform != null && !hasDirectMediaExtension(normalized)) {
                val social = extractSocialMediaOptions(normalized, platform, headers, cookies)
                if (social != null) {
                    return social.toString()
                }
            }

            var currentUrl = normalizeDirectHostUrl(normalized)
            var resolvedUrl: String? = if (currentUrl != trimmed) currentUrl else null
            var filename = extractFilenameFromUrl(currentUrl)
            var totalBytes = 0L
            var supportsRange = false
            var mimeType: String? = null
            var isDirectory = false

            for (hop in 0 until 4) {
                val info = httpHeadOrRange(currentUrl, headers, cookies)
                currentUrl = info.finalUrl
                if (currentUrl != trimmed) resolvedUrl = currentUrl
                totalBytes = info.totalBytes
                supportsRange = info.supportsRange
                mimeType = info.mimeType
                filename = info.dispositionName ?: refineFilenameWithMime(extractFilenameFromUrl(currentUrl), mimeType)

                val lowerMime = (mimeType ?: "").lowercase()
                if (lowerMime.contains("text/html") || currentUrl.endsWith("/")) {
                    val html = fetchHtmlSnippet(currentUrl, headers, cookies)
                    if (html != null) {
                        val dirEntries = parseDirectoryEntries(html, currentUrl)
                        if (dirEntries.length() > 0) {
                            isDirectory = true
                            break
                        }
                        if (hop < 3) {
                            val next = extractDirectDownloadFromHtml(html, currentUrl)
                            if (next != null && next != currentUrl) {
                                currentUrl = next
                                resolvedUrl = next
                                continue
                            }
                        }
                    }
                }
                break
            }

            JSONObject().apply {
                put("url", currentUrl)
                put("resolved_url", resolvedUrl ?: JSONObject.NULL)
                put("protocol", if (currentUrl.lowercase().startsWith("https://")) "https" else "http")
                put("filename", filename)
                put("total_bytes", totalBytes)
                put("supports_range", supportsRange)
                put("is_resumable", supportsRange)
                put("mime_type", mimeType ?: "application/octet-stream")
                put("is_directory", isDirectory)
                put("is_torrent", filename.lowercase().endsWith(".torrent"))
                put("is_magnet", false)
                put("is_media_page", false)
            }.toString()
        } catch (e: Exception) {
            JSONObject().put("error", e.message ?: "Probe failed").toString()
        }
    }

    @JavascriptInterface
    fun browseDirectory(rawUrl: String, headersJson: String, cookies: String): String {
        return try {
            val targetUrl = ensureHttpScheme(rawUrl.trim())
            if (targetUrl.lowercase().startsWith("ftp://") || targetUrl.lowercase().startsWith("ftps://")) {
                return browseFtpDirectory(targetUrl)
            }
            val headers = parseHeadersMap(headersJson)
            val html = fetchHtmlSnippet(targetUrl, headers, cookies)
                ?: throw IllegalStateException("Could not load directory page")
            val entries = parseDirectoryEntries(html, targetUrl)
            var dirCount = 0
            var fileCount = 0
            for (i in 0 until entries.length()) {
                if (entries.getJSONObject(i).optBoolean("is_dir")) dirCount++ else fileCount++
            }
            val parsed = URL(targetUrl)
            val parent = if (parsed.path.length > 1) {
                val trimmed = parsed.path.trimEnd('/')
                val slash = trimmed.lastIndexOf('/')
                val pPath = if (slash > 0) trimmed.substring(0, slash + 1) else "/"
                "${parsed.protocol}://${parsed.authority}$pPath"
            } else {
                null
            }
            JSONObject().apply {
                put("current_url", targetUrl)
                put("parent_url", parent ?: JSONObject.NULL)
                put("protocol", parsed.protocol)
                put("entries", entries)
                put("total_files", fileCount)
                put("total_dirs", dirCount)
            }.toString()
        } catch (e: Exception) {
            JSONObject().put("error", e.message ?: "Directory browse failed").toString()
        }
    }

    @JavascriptInterface
    fun startDownload(reqJsonStr: String): String {
        return try {
            val req = JSONObject(reqJsonStr)
            val id = req.getString("id")
            val url = ensureHttpScheme(req.optString("url", "").trim())
            val task = ActiveTask(reqJson = req)
            activeTasks[id] = task
            pool.execute {
                when {
                    url.lowercase().startsWith("ftp://") || url.lowercase().startsWith("ftps://") -> runFtpDownload(task)
                    url.lowercase().contains(".m3u8") -> runHlsDownload(task)
                    else -> runHttpDownload(task)
                }
            }
            JSONObject().put("id", id).toString()
        } catch (e: Exception) {
            JSONObject().put("error", e.message ?: "Start failed").toString()
        }
    }

    @JavascriptInterface
    fun startVideoDownload(reqJsonStr: String): String {
        return try {
            val req = JSONObject(reqJsonStr)
            val id = req.getString("id")
            val url = ensureHttpScheme(req.optString("url", "").trim())
            val title = req.optString("title", "").ifBlank { "nova_video_${System.currentTimeMillis()}" }
            val ext = if (url.contains(".m3u8", ignoreCase = true)) "ts" else "mp4"
            val dir = req.optString("directory", "").ifBlank { getDefaultDownloadDir() }
            val safeName = sanitizeFilename(title) + if (title.contains('.')) "" else ".$ext"
            req.put("destination_path", File(dir, safeName).absolutePath)
            val task = ActiveTask(reqJson = req)
            activeTasks[id] = task
            pool.execute {
                if (url.contains(".m3u8", ignoreCase = true)) {
                    runHlsDownload(task)
                } else {
                    runHttpDownload(task)
                }
            }
            JSONObject().put("id", id).toString()
        } catch (e: Exception) {
            JSONObject().put("error", e.message ?: "Video start failed").toString()
        }
    }

    @JavascriptInterface
    fun startTorrent(reqJsonStr: String): String {
        return try {
            val req = JSONObject(reqJsonStr)
            val id = req.getString("id")
            val url = req.optString("url", "").trim()
            val task = ActiveTask(reqJson = req)
            activeTasks[id] = task
            pool.execute {
                if (url.lowercase().startsWith("magnet:")) {
                    handleMagnetOnAndroid(id, url, task)
                } else {
                    runHttpDownload(task)
                }
            }
            JSONObject().put("id", id).toString()
        } catch (e: Exception) {
            JSONObject().put("error", e.message ?: "Torrent start failed").toString()
        }
    }

    private fun handleMagnetOnAndroid(id: String, magnetUrl: String, task: ActiveTask) {
        emitStatus(id, "downloading")
        try {
            val hashMatch = Regex("""urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})""", RegexOption.IGNORE_CASE).find(magnetUrl)
            val rawHash = hashMatch?.groupValues?.get(1)
            val hexHash = if (rawHash != null && rawHash.length == 32) base32ToHex(rawHash) else rawHash?.uppercase()

            if (!hexHash.isNullOrBlank()) {
                val dnMatch = Regex("""[?&]dn=([^&]+)""").find(magnetUrl)?.groupValues?.get(1)
                val baseName = sanitizeFilename(dnMatch?.let { URLDecoder.decode(it, "UTF-8") } ?: hexHash)
                val cacheUrls = listOf(
                    "https://itorrents.org/torrent/$hexHash.torrent",
                    "https://btcache.me/torrent/$hexHash"
                )
                val baseDir = resolveStorageDir()
                val destFile = resolveNonCollidingFile(File(baseDir, "$baseName.torrent"))
                for (cacheUrl in cacheUrls) {
                    try {
                        val conn = openConn(cacheUrl, "GET", mapOf("Referer" to "https://itorrents.org/"), "")
                        if (conn.responseCode in 200..299) {
                            val bytes = conn.inputStream.readBytes()
                            conn.disconnect()
                            if (bytes.isNotEmpty() && bytes[0] == 'd'.code.toByte()) {
                                destFile.parentFile?.mkdirs()
                                destFile.writeBytes(bytes)
                                exportToPublicDownloadsIfNeeded(destFile, "application/x-bittorrent")
                                saveOrUpdateRecord(id, magnetUrl, destFile, bytes.size.toLong(), "completed", false, "application/x-bittorrent", "torrent")
                                emitCompleted(id, destFile, bytes.size.toLong())
                                emitStatus(id, "completed")
                                openExternalUrl(magnetUrl)
                                return
                            }
                        } else {
                            conn.disconnect()
                        }
                    } catch (_: Exception) {
                    }
                }
            }

            // Fallback: hand off magnet URI cleanly to installed Android torrent app
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(magnetUrl)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (intent.resolveActivity(context.packageManager) != null) {
                context.startActivity(intent)
                emitStatus(id, "paused")
            } else {
                emitError(id, "Install a torrent client on Android or wait for .torrent metadata cache.")
            }
        } catch (e: Exception) {
            if (!task.cancelled.get()) {
                emitError(id, e.message ?: "Magnet failed")
            }
        } finally {
            activeTasks.remove(id)
        }
    }

    @JavascriptInterface
    fun pauseDownload(id: String) {
        activeTasks[id]?.cancelled?.set(true)
        emitStatus(id, "paused")
    }

    @JavascriptInterface
    fun resumeDownload(id: String) {
        val prev = findStoredRecord(id) ?: return
        val req = JSONObject().apply {
            put("id", id)
            put("url", prev.optString("url"))
            val dir = prev.optString("directory", getDefaultDownloadDir())
            val fn = prev.optString("filename", "download.dat")
            put("destination_path", File(dir, fn).absolutePath)
            put("total_bytes", prev.optLong("total_bytes", 0L))
            put("segments_count", prev.optInt("segments_count", 8))
        }
        startDownload(req.toString())
    }

    @JavascriptInterface
    fun cancelDownload(id: String) {
        activeTasks[id]?.cancelled?.set(true)
        emitStatus(id, "paused")
    }

    @JavascriptInterface
    fun deleteDownloads(idsJson: String) {
        val arr = JSONArray(idsJson)
        val removeSet = mutableSetOf<String>()
        for (i in 0 until arr.length()) {
            val id = arr.optString(i)
            activeTasks[id]?.cancelled?.set(true)
            activeTasks.remove(id)
            removeSet.add(id)
        }
        val list = JSONArray(getAllDownloadsJson())
        val kept = JSONArray()
        for (i in 0 until list.length()) {
            val item = list.getJSONObject(i)
            if (!removeSet.contains(item.optString("id"))) kept.put(item)
        }
        prefs.edit().putString("records", kept.toString()).apply()
    }

    @JavascriptInterface
    fun deleteByFilter(filter: String): String {
        val list = JSONArray(getAllDownloadsJson())
        val kept = JSONArray()
        val removed = JSONArray()
        for (i in 0 until list.length()) {
            val item = list.getJSONObject(i)
            val st = item.optString("status", "")
            val match = when (filter) {
                "unfinished" -> st != "completed"
                "completed" -> st == "completed"
                "paused_failed" -> st == "paused" || st == "error"
                else -> true
            }
            if (match) {
                val id = item.optString("id")
                activeTasks[id]?.cancelled?.set(true)
                removed.put(id)
            } else {
                kept.put(item)
            }
        }
        prefs.edit().putString("records", kept.toString()).apply()
        return removed.toString()
    }

    @JavascriptInterface
    fun openFile(pathStr: String) {
        try {
            val file = File(pathStr)
            if (!file.exists()) return
            val uri: Uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, guessMimeType(file.name))
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        } catch (_: Exception) {}
    }

    @JavascriptInterface
    fun openExternalUrl(urlStr: String) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(urlStr)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        } catch (_: Exception) {}
    }

    private fun runHttpDownload(task: ActiveTask) {
        val req = task.reqJson
        val id = req.getString("id")
        val rawUrl = ensureHttpScheme(req.optString("url", ""))
        val urlStr = normalizeDirectHostUrl(rawUrl)
        val rawDest = req.optString("destination_path", "")
        val baseDir = resolveStorageDir()
        var destFile = resolveNonCollidingFile(
            if (rawDest.isNotBlank() && !rawDest.contains(":\\")) File(rawDest)
            else File(baseDir, extractFilenameFromUrl(urlStr))
        )
        destFile.parentFile?.mkdirs()

        val headers = parseHeadersMap(req.optJSONObject("headers")?.toString() ?: "{}")
        val cookies = req.optString("cookies", "")
        var totalBytes = req.optLong("total_bytes", 0L)
        var supportsRange = false
        var mime: String? = null

        emitStatus(id, "downloading")

        try {
            var targetUrl = urlStr
            var probe = httpHeadOrRange(targetUrl, headers, cookies)
            targetUrl = probe.finalUrl
            // If server returned HTML landing page (e.g. file host / GDrive confirm), follow once
            if ((probe.mimeType ?: "").lowercase().contains("text/html")) {
                val html = fetchHtmlSnippet(targetUrl, headers, cookies)
                val next = if (html != null) extractDirectDownloadFromHtml(html, targetUrl) else null
                if (next != null && next != targetUrl) {
                    targetUrl = next
                    probe = httpHeadOrRange(targetUrl, headers, cookies)
                    targetUrl = probe.finalUrl
                }
            }

            if (probe.totalBytes > 0) totalBytes = probe.totalBytes
            supportsRange = probe.supportsRange
            mime = probe.mimeType

            if (!probe.dispositionName.isNullOrBlank() &&
                (destFile.name.startsWith("download_") || !destFile.name.contains('.'))
            ) {
                destFile = resolveNonCollidingFile(File(destFile.parentFile ?: baseDir, probe.dispositionName))
            }

            val requestedSegs = req.optInt("segments_count", 8).coerceIn(1, 8)
            val segCount = if (supportsRange && totalBytes > 512 * 1024 && requestedSegs > 1) {
                requestedSegs
            } else {
                1
            }

            if (segCount > 1) {
                val ok = trySegmentedDownload(id, targetUrl, destFile, totalBytes, segCount, headers, cookies, task)
                if (!ok && !task.cancelled.get()) {
                    singleStreamDownloadWithRetry(id, targetUrl, destFile, totalBytes, headers, cookies, task)
                }
            } else {
                singleStreamDownloadWithRetry(id, targetUrl, destFile, totalBytes, headers, cookies, task)
            }

            if (!task.cancelled.get()) {
                val finalSize = destFile.length()
                val proto = if (targetUrl.lowercase().startsWith("https://")) "https" else "http"
                exportToPublicDownloadsIfNeeded(destFile, mime)
                saveOrUpdateRecord(id, targetUrl, destFile, finalSize, "completed", supportsRange, mime, proto)
                emitCompleted(id, destFile, finalSize)
                emitStatus(id, "completed")
            }
        } catch (e: Exception) {
            if (!task.cancelled.get()) {
                val msg = e.message ?: "Download failed"
                saveOrUpdateRecord(id, urlStr, destFile, totalBytes, "error", supportsRange, mime, "https")
                emitError(id, msg)
            }
        } finally {
            activeTasks.remove(id)
        }
    }

    private fun trySegmentedDownload(
        id: String,
        urlStr: String,
        destFile: File,
        totalBytes: Long,
        segCount: Int,
        headers: Map<String, String>,
        cookies: String,
        task: ActiveTask
    ): Boolean {
        return try {
            RandomAccessFile(destFile, "rw").use { it.setLength(totalBytes) }
            val chunkSize = totalBytes / segCount
            val segDownloaded = Array(segCount) { AtomicLong(0) }
            val segFinished = Array(segCount) { AtomicBoolean(false) }
            val failed = AtomicBoolean(false)
            val workers = Executors.newFixedThreadPool(segCount)

            for (i in 0 until segCount) {
                val start = i * chunkSize
                val end = if (i == segCount - 1) totalBytes - 1 else ((i + 1) * chunkSize) - 1
                workers.execute {
                    var conn: HttpURLConnection? = null
                    try {
                        conn = openConn(urlStr, "GET", headers, cookies).apply {
                            setRequestProperty("Range", "bytes=$start-$end")
                        }
                        if (conn.responseCode != HttpURLConnection.HTTP_PARTIAL) {
                            failed.set(true)
                            return@execute
                        }
                        RandomAccessFile(destFile, "rw").use { raf ->
                            raf.seek(start)
                            BufferedInputStream(conn.inputStream, 65536).use { input ->
                                val buf = ByteArray(32768)
                                var offset = 0L
                                val maxLen = end - start + 1
                                while (!task.cancelled.get() && !failed.get() && offset < maxLen) {
                                    val toRead = minOf(buf.size.toLong(), maxLen - offset).toInt()
                                    val n = input.read(buf, 0, toRead)
                                    if (n <= 0) break
                                    raf.write(buf, 0, n)
                                    offset += n
                                    segDownloaded[i].set(offset)
                                }
                                if (offset >= maxLen) segFinished[i].set(true)
                            }
                        }
                    } catch (_: Exception) {
                        failed.set(true)
                    } finally {
                        conn?.disconnect()
                    }
                }
            }

            workers.shutdown()
            var lastTime = System.currentTimeMillis()
            var lastBytes = 0L
            while (!workers.isTerminated) {
                if (task.cancelled.get() || failed.get()) {
                    workers.shutdownNow()
                    break
                }
                Thread.sleep(350)
                if (task.cancelled.get() || failed.get()) break
                val curTotal = segDownloaded.sumOf { it.get() }
                val now = System.currentTimeMillis()
                val elapsed = ((now - lastTime).coerceAtLeast(1)) / 1000.0
                val speed = ((curTotal - lastBytes).coerceAtLeast(0) / elapsed).toLong()
                lastTime = now
                lastBytes = curTotal

                val segArr = JSONArray()
                for (i in 0 until segCount) {
                    val sStart = i * chunkSize
                    val sEnd = if (i == segCount - 1) totalBytes - 1 else ((i + 1) * chunkSize) - 1
                    segArr.put(JSONObject().apply {
                        put("id", i + 1)
                        put("start_byte", sStart)
                        put("end_byte", sEnd)
                        put("downloaded_bytes", segDownloaded[i].get())
                        put("speed_bytes_sec", if (segFinished[i].get()) 0L else speed / segCount)
                        put("is_finished", segFinished[i].get())
                    })
                }
                emitProgress(id, curTotal, totalBytes, speed, segArr)
            }

            !failed.get() && !task.cancelled.get() && segFinished.all { it.get() }
        } catch (_: Exception) {
            false
        }
    }

    private fun singleStreamDownloadWithRetry(
        id: String,
        urlStr: String,
        destFile: File,
        expectedTotal: Long,
        headers: Map<String, String>,
        cookies: String,
        task: ActiveTask
    ) {
        var lastErr: Exception? = null
        for (attempt in 0 until 2) {
            if (task.cancelled.get()) return
            try {
                singleStreamDownload(id, urlStr, destFile, expectedTotal, headers, cookies, task)
                return
            } catch (e: Exception) {
                lastErr = e
                if (attempt == 0 && !task.cancelled.get()) {
                    Thread.sleep(500)
                }
            }
        }
        throw (lastErr ?: IllegalStateException("Download failed"))
    }

    private fun singleStreamDownload(
        id: String,
        urlStr: String,
        destFile: File,
        expectedTotal: Long,
        headers: Map<String, String>,
        cookies: String,
        task: ActiveTask
    ) {
        val conn = openConn(urlStr, "GET", headers, cookies)
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("HTTP error $code")
            }
            val cl = conn.contentLengthLong
            val displayTotal = if (cl > 0) cl else expectedTotal

            FileOutputStream(destFile, false).use { out ->
                BufferedInputStream(conn.inputStream, 65536).use { input ->
                    val buf = ByteArray(32768)
                    var downloaded = 0L
                    var lastTime = System.currentTimeMillis()
                    var lastBytes = 0L
                    while (!task.cancelled.get()) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        downloaded += n
                        val now = System.currentTimeMillis()
                        if (now - lastTime >= 350) {
                            val elapsed = ((now - lastTime).coerceAtLeast(1)) / 1000.0
                            val speed = ((downloaded - lastBytes) / elapsed).toLong()
                            lastTime = now
                            lastBytes = downloaded
                            val t = maxOf(displayTotal, downloaded)
                            val segArr = JSONArray().put(JSONObject().apply {
                                put("id", 1)
                                put("start_byte", 0L)
                                put("end_byte", (t - 1).coerceAtLeast(0L))
                                put("downloaded_bytes", downloaded)
                                put("speed_bytes_sec", speed)
                                put("is_finished", false)
                            })
                            emitProgress(id, downloaded, t, speed, segArr)
                        }
                    }
                    out.flush()
                }
            }
        } finally {
            conn.disconnect()
        }
    }

    // ---------------------------------------------------------------------------
    // Pure Kotlin FTP Client (anonymous & authenticated PASV / SIZE / LIST / RETR)
    // ---------------------------------------------------------------------------
    private fun parseFtpUrl(rawUrl: String): FtpTarget {
        val u = URL(rawUrl.replaceFirst(Regex("^ftps://", RegexOption.IGNORE_CASE), "ftp://"))
        val host = u.host
        val port = if (u.port > 0) u.port else 21
        val userInfo = u.userInfo ?: ""
        val parts = userInfo.split(':', limit = 2)
        val user = if (parts[0].isNotBlank()) URLDecoder.decode(parts[0], "UTF-8") else "anonymous"
        val pass = if (parts.size > 1 && parts[1].isNotBlank()) URLDecoder.decode(parts[1], "UTF-8") else "anonymous@nova"
        val path = URLDecoder.decode(u.path.ifBlank { "/" }, "UTF-8")
        return FtpTarget(host, port, user, pass, path)
    }

    private fun readFtpResponse(reader: BufferedReader): Pair<Int, String> {
        val sb = StringBuilder()
        var code = 0
        while (true) {
            val line = reader.readLine() ?: break
            sb.append(line).append('\n')
            if (line.length >= 3 && line.substring(0, 3).all { it.isDigit() }) {
                code = line.substring(0, 3).toInt()
                if (line.length == 3 || line[3] == ' ') break
            }
        }
        return code to sb.toString()
    }

    private fun sendFtpCmd(writer: PrintWriter, reader: BufferedReader, cmd: String): Pair<Int, String> {
        writer.print("$cmd\r\n")
        writer.flush()
        return readFtpResponse(reader)
    }

    private fun openFtpSession(target: FtpTarget): Triple<Socket, BufferedReader, PrintWriter> {
        val sock = Socket()
        sock.connect(InetSocketAddress(target.host, target.port), 15000)
        sock.soTimeout = 30000
        val reader = BufferedReader(InputStreamReader(sock.getInputStream(), "UTF-8"))
        val writer = PrintWriter(OutputStreamWriter(sock.getOutputStream(), "UTF-8"))
        val (helloCode, _) = readFtpResponse(reader)
        if (helloCode !in 200..299) throw IllegalStateException("FTP greeting error $helloCode")
        val (uCode, _) = sendFtpCmd(writer, reader, "USER ${target.user}")
        if (uCode in 300..399) {
            val (pCode, _) = sendFtpCmd(writer, reader, "PASS ${target.pass}")
            if (pCode !in 200..299) throw IllegalStateException("FTP login failed ($pCode)")
        } else if (uCode !in 200..299) {
            throw IllegalStateException("FTP user rejected ($uCode)")
        }
        sendFtpCmd(writer, reader, "TYPE I")
        return Triple(sock, reader, writer)
    }

    private fun openFtpPasvSocket(writer: PrintWriter, reader: BufferedReader, fallbackHost: String): Socket {
        val (code, msg) = sendFtpCmd(writer, reader, "PASV")
        if (code !in 200..299) throw IllegalStateException("FTP PASV failed ($code)")
        val m = Regex("""\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)""").find(msg)
            ?: throw IllegalStateException("Invalid PASV address: $msg")
        val dataHost = "${m.groupValues[1]}.${m.groupValues[2]}.${m.groupValues[3]}.${m.groupValues[4]}"
        val dataPort = m.groupValues[5].toInt() * 256 + m.groupValues[6].toInt()
        val dataSock = Socket()
        try {
            dataSock.connect(InetSocketAddress(dataHost, dataPort), 12000)
        } catch (_: Exception) {
            dataSock.connect(InetSocketAddress(fallbackHost, dataPort), 12000)
        }
        dataSock.soTimeout = 30000
        return dataSock
    }

    private fun probeFtpUrl(rawUrl: String): String {
        val target = parseFtpUrl(rawUrl)
        val (sock, reader, writer) = openFtpSession(target)
        return try {
            val cleanPath = target.path
            var isDir = cleanPath.endsWith("/")
            var totalBytes = 0L
            if (!isDir) {
                val (sCode, sMsg) = sendFtpCmd(writer, reader, "SIZE $cleanPath")
                if (sCode == 213) {
                    totalBytes = sMsg.trim().substringAfter(' ').trim().toLongOrNull() ?: 0L
                } else {
                    val (cCode, _) = sendFtpCmd(writer, reader, "CWD $cleanPath")
                    if (cCode in 200..299) isDir = true
                }
            }
            sendFtpCmd(writer, reader, "QUIT")
            val filename = extractFilenameFromUrl(rawUrl)
            JSONObject().apply {
                put("url", rawUrl)
                put("protocol", "ftp")
                put("filename", filename)
                put("total_bytes", totalBytes)
                put("supports_range", true)
                put("is_resumable", true)
                put("mime_type", guessMimeType(filename))
                put("is_directory", isDir)
                put("is_torrent", filename.lowercase().endsWith(".torrent"))
                put("is_magnet", false)
                put("is_media_page", false)
            }.toString()
        } finally {
            try { sock.close() } catch (_: Exception) {}
        }
    }

    private fun browseFtpDirectory(rawUrl: String): String {
        val target = parseFtpUrl(rawUrl)
        val (sock, reader, writer) = openFtpSession(target)
        val entries = JSONArray()
        var fileCount = 0
        var dirCount = 0
        return try {
            sendFtpCmd(writer, reader, "CWD ${target.path}")
            val dataSock = openFtpPasvSocket(writer, reader, target.host)
            sendFtpCmd(writer, reader, "LIST")
            val lines = dataSock.getInputStream().bufferedReader().readLines()
            dataSock.close()
            readFtpResponse(reader)
            sendFtpCmd(writer, reader, "QUIT")

            val baseDirUrl = if (rawUrl.endsWith("/")) rawUrl else "$rawUrl/"
            for (line in lines) {
                val trim = line.trim()
                if (trim.isEmpty()) continue
                val unix = Regex("""^([dl\-])[rwxstST\-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\w+\s+\d+\s+[\d:]+\s+(.+)$""").find(trim)
                val isDir: Boolean
                val size: Long
                val name: String
                if (unix != null) {
                    isDir = unix.groupValues[1] == "d"
                    size = unix.groupValues[2].toLongOrNull() ?: 0L
                    name = unix.groupValues[3].trim()
                } else {
                    val msdos = Regex("""^\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2}[AP]M\s+(<DIR>|\d+)\s+(.+)$""", RegexOption.IGNORE_CASE).find(trim)
                        ?: continue
                    isDir = msdos.groupValues[1].equals("<DIR>", true)
                    size = if (isDir) 0L else (msdos.groupValues[1].toLongOrNull() ?: 0L)
                    name = msdos.groupValues[2].trim()
                }
                if (name == "." || name == "..") continue
                val encoded = Uri.encode(name)
                val childUrl = baseDirUrl + encoded + (if (isDir) "/" else "")
                if (isDir) dirCount++ else fileCount++
                val ext = if (!isDir && name.contains('.')) name.substringAfterLast('.').lowercase() else null
                entries.put(JSONObject().apply {
                    put("name", name)
                    put("url", childUrl)
                    put("is_dir", isDir)
                    put("size_bytes", if (isDir) JSONObject.NULL else size)
                    put("extension", ext ?: JSONObject.NULL)
                })
            }

            JSONObject().apply {
                put("current_url", baseDirUrl)
                put("protocol", "ftp")
                put("entries", entries)
                put("total_files", fileCount)
                put("total_dirs", dirCount)
            }.toString()
        } finally {
            try { sock.close() } catch (_: Exception) {}
        }
    }

    private fun runFtpDownload(task: ActiveTask) {
        val req = task.reqJson
        val id = req.getString("id")
        val rawUrl = req.optString("url", "")
        val target = parseFtpUrl(rawUrl)
        val rawDest = req.optString("destination_path", "")
        val baseDir = resolveStorageDir()
        val destFile = resolveNonCollidingFile(
            if (rawDest.isNotBlank() && !rawDest.contains(":\\")) File(rawDest)
            else File(baseDir, extractFilenameFromUrl(rawUrl))
        )
        destFile.parentFile?.mkdirs()
        emitStatus(id, "downloading")

        var ctrlSock: Socket? = null
        var dataSock: Socket? = null
        try {
            val (s, reader, writer) = openFtpSession(target)
            ctrlSock = s
            var totalBytes = req.optLong("total_bytes", 0L)
            val (sCode, sMsg) = sendFtpCmd(writer, reader, "SIZE ${target.path}")
            if (sCode == 213) {
                totalBytes = sMsg.trim().substringAfter(' ').trim().toLongOrNull() ?: totalBytes
            }
            dataSock = openFtpPasvSocket(writer, reader, target.host)
            val (rCode, rMsg) = sendFtpCmd(writer, reader, "RETR ${target.path}")
            if (rCode !in 100..199 && rCode !in 200..299) {
                throw IllegalStateException("FTP RETR failed: $rMsg")
            }

            FileOutputStream(destFile, false).use { out ->
                BufferedInputStream(dataSock.getInputStream(), 65536).use { input ->
                    val buf = ByteArray(32768)
                    var downloaded = 0L
                    var lastTime = System.currentTimeMillis()
                    var lastBytes = 0L
                    while (!task.cancelled.get()) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        downloaded += n
                        val now = System.currentTimeMillis()
                        if (now - lastTime >= 350) {
                            val elapsed = ((now - lastTime).coerceAtLeast(1)) / 1000.0
                            val speed = ((downloaded - lastBytes) / elapsed).toLong()
                            lastTime = now
                            lastBytes = downloaded
                            emitProgress(id, downloaded, maxOf(totalBytes, downloaded), speed, JSONArray())
                        }
                    }
                    out.flush()
                }
            }
            try { sendFtpCmd(writer, reader, "QUIT") } catch (_: Exception) {}

            if (!task.cancelled.get()) {
                val finalSize = destFile.length()
                val mime = guessMimeType(destFile.name)
                exportToPublicDownloadsIfNeeded(destFile, mime)
                saveOrUpdateRecord(id, rawUrl, destFile, finalSize, "completed", true, mime, "ftp")
                emitCompleted(id, destFile, finalSize)
                emitStatus(id, "completed")
            }
        } catch (e: Exception) {
            if (!task.cancelled.get()) {
                emitError(id, e.message ?: "FTP download failed")
            }
        } finally {
            try { dataSock?.close() } catch (_: Exception) {}
            try { ctrlSock?.close() } catch (_: Exception) {}
            activeTasks.remove(id)
        }
    }

    // ---------------------------------------------------------------------------
    // Social Media & Video Site Extractor (Instagram, FB, Threads, X, TikTok, Reddit, YT)
    // ---------------------------------------------------------------------------
    private fun detectSocialPlatform(urlStr: String): String? {
        return try {
            val h = URL(urlStr).hostnameCompat()
            when {
                h.endsWith("instagram.com") || h == "instagr.am" -> "Instagram"
                h.endsWith("threads.net") || h.endsWith("threads.com") -> "Threads"
                h.endsWith("facebook.com") || h == "fb.watch" || h == "fb.com" -> "Facebook"
                h.endsWith("x.com") || h.endsWith("twitter.com") || h == "t.co" -> "X / Twitter"
                h.endsWith("tiktok.com") -> "TikTok"
                h.endsWith("reddit.com") || h == "redd.it" -> "Reddit"
                h.endsWith("youtube.com") || h == "youtu.be" -> "YouTube"
                h.endsWith("pinterest.com") || h == "pin.it" -> "Pinterest"
                h.endsWith("streamable.com") -> "Streamable"
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun URL.hostnameCompat(): String = (host ?: "").lowercase()

    private fun hasDirectMediaExtension(urlStr: String): Boolean {
        return try {
            val path = URL(urlStr).path.lowercase()
            path.matches(Regex(""".*\.(mp4|mkv|webm|mov|avi|flv|ts|m4v|mp3|flac|wav|aac|m4a|ogg|jpg|jpeg|png|webp|gif|apk|zip|rar|7z|pdf|exe|iso|torrent)$"""))
        } catch (_: Exception) {
            false
        }
    }

    private fun extractSocialMediaOptions(
        urlStr: String,
        platform: String,
        headers: Map<String, String>,
        cookies: String
    ): JSONObject? {
        val options = JSONArray()
        val seenUrls = mutableSetOf<String>()
        var title = "$platform Media"

        fun addOption(type: String, label: String, mediaUrl: String, quality: String, ext: String) {
            val clean = mediaUrl.replace("\\u0026", "&").replace("\\/", "/").replace("&amp;", "&").trim()
            if (!clean.startsWith("http") || !seenUrls.add(clean)) return
            val stem = sanitizeFilename(title).take(55).ifBlank { platform.lowercase() }
            val safeExt = ext.trim('.').ifBlank { if (type == "photo") "jpg" else if (type == "audio") "mp3" else "mp4" }
            val idx = options.length() + 1
            options.put(JSONObject().apply {
                put("id", "opt-$idx")
                put("type", type) // "video" | "photo" | "audio"
                put("label", label)
                put("url", clean)
                put("quality", quality)
                put("ext", safeExt)
                put("filename", "${stem}_${type}_$idx.$safeExt")
            })
        }

        try {
            when (platform) {
                "X / Twitter" -> {
                    val m = Regex("""/(?:[^/]+)/status/(\d+)""").find(urlStr)
                    if (m != null) {
                        val apiJson = JSONObject(fetchText("https://api.fxtwitter.com/i/status/${m.groupValues[1]}", emptyMap(), ""))
                        val tweet = apiJson.optJSONObject("tweet")
                        if (tweet != null) {
                            val author = tweet.optJSONObject("author")?.optString("screen_name", "x") ?: "x"
                            title = "${author}_${m.groupValues[1]}"
                            val media = tweet.optJSONObject("media")
                            val videos = media?.optJSONArray("videos")
                            if (videos != null) {
                                for (i in 0 until videos.length()) {
                                    val v = videos.getJSONObject(i)
                                    val vUrl = v.optString("url", "")
                                    val dims = "${v.optInt("width")}x${v.optInt("height")}"
                                    addOption("video", "Video MP4 ($dims)", vUrl, dims, "mp4")
                                }
                            }
                            val photos = media?.optJSONArray("photos")
                            if (photos != null) {
                                for (i in 0 until photos.length()) {
                                    val p = photos.getJSONObject(i)
                                    addOption("photo", "Photo JPG (Full Resolution)", p.optString("url", ""), "Original", "jpg")
                                }
                            }
                        }
                    }
                }
                "TikTok" -> {
                    val api = "https://www.tikwm.com/api/?url=" + URLEncoder.encode(urlStr, "UTF-8")
                    val root = JSONObject(fetchText(api, emptyMap(), ""))
                    val data = root.optJSONObject("data")
                    if (data != null) {
                        title = data.optString("title", "tiktok_video").ifBlank { "tiktok_video" }
                        val hdPlay = data.optString("hdplay", "")
                        val play = data.optString("play", "")
                        val music = data.optString("music", "")
                        val cover = data.optString("origin_cover", data.optString("cover", ""))
                        if (hdPlay.startsWith("http")) addOption("video", "HD Video · MP4 (No Watermark)", hdPlay, "HD", "mp4")
                        if (play.startsWith("http")) addOption("video", "Video · MP4", play, "Standard", "mp4")
                        if (music.startsWith("http")) addOption("audio", "Original Audio · MP3", music, "Audio", "mp3")
                        val images = data.optJSONArray("images")
                        if (images != null) {
                            for (i in 0 until images.length()) {
                                addOption("photo", "Photo #${i + 1} · JPG", images.optString(i), "Original", "jpg")
                            }
                        } else if (cover.startsWith("http")) {
                            addOption("photo", "Cover Photo · JPG", cover, "Cover", "jpg")
                        }
                    }
                }
                "Reddit" -> {
                    val jsonUrl = urlStr.substringBefore('?').trimEnd('/') + ".json"
                    val arr = JSONArray(fetchText(jsonUrl, emptyMap(), ""))
                    val post = arr.getJSONObject(0).getJSONObject("data").getJSONArray("children").getJSONObject(0).getJSONObject("data")
                    title = post.optString("title", "reddit_media").ifBlank { "reddit_media" }
                    val rVideo = post.optJSONObject("secure_media")?.optJSONObject("reddit_video")?.optString("fallback_url", "")
                    if (!rVideo.isNullOrBlank()) addOption("video", "Video · MP4", rVideo, "HD", "mp4")
                    val postUrl = post.optString("url_overridden_by_dest", post.optString("url", ""))
                    if (Regex("""\.(jpg|jpeg|png|webp|gif)(\?|$)""", RegexOption.IGNORE_CASE).containsMatchIn(postUrl)) {
                        addOption("photo", "Photo · Image", postUrl, "Original", postUrl.substringAfterLast('.').substringBefore('?'))
                    }
                }
                "YouTube" -> {
                    val vid = extractYouTubeId(urlStr)
                    if (vid != null) {
                        val info = fetchYouTubeInnertube(vid)
                        if (info != null) {
                            title = info.first
                            for (item in info.second) {
                                options.put(item)
                            }
                        }
                    }
                }
            }

            // Generic OpenGraph & JSON HTML extraction for Instagram, Threads, Facebook + fallback for others
            if (options.length() == 0) {
                val urlsToTry = mutableListOf(urlStr)
                if (platform == "Instagram") {
                    val codeMatch = Regex("""instagram\.com/(?:[^/]+/)?(?:p|reel|reels|tv)/([^/?#]+)""").find(urlStr)
                    if (codeMatch != null) {
                        urlsToTry.add(0, "https://www.instagram.com/p/${codeMatch.groupValues[1]}/embed/captioned/")
                    }
                } else if (platform == "Threads") {
                    val clean = urlStr.substringBefore('?').trimEnd('/')
                    urlsToTry.add("$clean/embed")
                } else if (platform == "Facebook" && urlStr.contains("www.facebook.com")) {
                    urlsToTry.add(urlStr.replace("www.facebook.com", "mbasic.facebook.com"))
                }

                for (tryUrl in urlsToTry) {
                    try {
                        val html = fetchHtmlSnippet(tryUrl, headers, cookies) ?: continue
                        val tMatch = Regex("""<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']""", RegexOption.IGNORE_CASE).find(html)
                        if (tMatch != null && title == "$platform Media") {
                            title = tMatch.groupValues[1].trim()
                        }
                        for (m in Regex("""(?:property=["']og:video(?::secure_url)?["'][^>]+content=|content=["']([^"']+)["'][^>]+property=["']og:video(?::secure_url)?["']|"(?:video_url|playable_url_quality_hd|browser_native_hd_url|playable_url|browser_native_sd_url)"\s*:\s*")([^"']+)""", RegexOption.IGNORE_CASE).findAll(html)) {
                            val candidate = m.groupValues[1].ifBlank { m.groupValues[2] }
                            if (candidate.startsWith("http")) {
                                addOption("video", "$platform Video · MP4", candidate, "HD", "mp4")
                            }
                        }
                        for (m in Regex("""(?:"url"\s*:\s*"(https:[^"]+\.mp4[^"]*)"|"(?:display_url|thumbnail_src)"\s*:\s*"(https:[^"]+)")""", RegexOption.IGNORE_CASE).findAll(html)) {
                            val vUrl = m.groupValues[1]
                            val pUrl = m.groupValues[2]
                            if (vUrl.isNotBlank()) addOption("video", "$platform Video · MP4", vUrl, "Video", "mp4")
                            if (pUrl.isNotBlank()) addOption("photo", "$platform Photo · JPG", pUrl, "Photo", "jpg")
                        }
                        for (m in Regex("""<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']""", RegexOption.IGNORE_CASE).findAll(html)) {
                            addOption("photo", "$platform Photo · JPG", m.groupValues[1], "Original", "jpg")
                        }
                        if (options.length() > 0) break
                    } catch (_: Exception) {}
                }
            }
        } catch (_: Exception) {}

        return JSONObject().apply {
            put("url", urlStr)
            put("protocol", "video")
            put("filename", sanitizeFilename(title))
            put("total_bytes", 0L)
            put("supports_range", true)
            put("is_resumable", true)
            put("is_directory", false)
            put("is_torrent", false)
            put("is_magnet", false)
            put("is_media_page", true)
            put("media_platform", platform)
            put("media_title", title)
            put("media_options", options)
            if (options.length() == 0) {
                put("media_notice", "Public media links were not exposed for this $platform post (it may require sign-in or be private).")
            }
        }
    }

    private fun extractYouTubeId(urlStr: String): String? {
        val patterns = listOf(
            Regex("""[?&]v=([a-zA-Z0-9_-]{11})"""),
            Regex("""youtu\.be/([a-zA-Z0-9_-]{11})"""),
            Regex("""youtube\.com/(?:shorts|embed|live)/([a-zA-Z0-9_-]{11})""")
        )
        for (p in patterns) {
            val m = p.find(urlStr)
            if (m != null) return m.groupValues[1]
        }
        return null
    }

    private fun fetchYouTubeInnertube(videoId: String): Pair<String, List<JSONObject>>? {
        val conn = (URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = 12000
            readTimeout = 15000
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("User-Agent", "com.google.android.youtube/19.29.37 (Linux; U; Android 14) gzip")
        }
        return try {
            val body = """{"videoId":"$videoId","context":{"client":{"clientName":"ANDROID","clientVersion":"19.29.37","androidSdkVersion":34,"hl":"en","gl":"US"}}}"""
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            if (conn.responseCode !in 200..299) return null
            val json = JSONObject(conn.inputStream.bufferedReader().readText())
            val title = json.optJSONObject("videoDetails")?.optString("title", "youtube_$videoId") ?: "youtube_$videoId"
            val stem = sanitizeFilename(title).take(55)
            val sd = json.optJSONObject("streamingData") ?: return null
            val out = mutableListOf<JSONObject>()
            val formats = sd.optJSONArray("formats")
            if (formats != null) {
                for (i in 0 until formats.length()) {
                    val f = formats.getJSONObject(i)
                    val u = f.optString("url", "")
                    if (u.startsWith("http")) {
                        val q = f.optString("qualityLabel", "MP4")
                        out.add(JSONObject().apply {
                            put("id", "yt-v-$i")
                            put("type", "video")
                            put("label", "Video $q · MP4")
                            put("url", u)
                            put("quality", q)
                            put("ext", "mp4")
                            put("filename", "${stem}_${q}.mp4")
                        })
                    }
                }
            }
            val adaptive = sd.optJSONArray("adaptiveFormats")
            if (adaptive != null) {
                for (i in 0 until adaptive.length()) {
                    val f = adaptive.getJSONObject(i)
                    val u = f.optString("url", "")
                    val mime = f.optString("mimeType", "")
                    if (u.startsWith("http") && mime.startsWith("audio/")) {
                        out.add(JSONObject().apply {
                            put("id", "yt-a-$i")
                            put("type", "audio")
                            put("label", "Audio · M4A")
                            put("url", u)
                            put("quality", "Audio")
                            put("ext", "m4a")
                            put("filename", "$stem.m4a")
                        })
                        break
                    }
                }
            }
            out.add(JSONObject().apply {
                put("id", "yt-thumb")
                put("type", "photo")
                put("label", "Thumbnail · JPG")
                put("url", "https://i.ytimg.com/vi/$videoId/maxresdefault.jpg")
                put("quality", "Thumbnail")
                put("ext", "jpg")
                put("filename", "${stem}_thumb.jpg")
            })
            title to out
        } catch (_: Exception) {
            null
        } finally {
            conn.disconnect()
        }
    }

    private fun runHlsDownload(task: ActiveTask) {
        val req = task.reqJson
        val id = req.getString("id")
        val rawUrl = ensureHttpScheme(req.optString("url", ""))
        val headers = parseHeadersMap(req.optJSONObject("headers")?.toString() ?: "{}")
        val cookies = req.optString("cookies", "")
        val baseDir = resolveStorageDir()
        val destFile = resolveNonCollidingFile(
            File(req.optString("destination_path", "").ifBlank { File(baseDir, "video_${System.currentTimeMillis()}.ts").absolutePath })
        )
        destFile.parentFile?.mkdirs()

        emitStatus(id, "downloading")
        try {
            var playlistUrl = rawUrl
            var playlistText = fetchText(playlistUrl, headers, cookies)
            if (playlistText.contains("#EXT-X-STREAM-INF")) {
                var bestBw = -1L
                var bestVariant: String? = null
                val lines = playlistText.lines()
                for (idx in lines.indices) {
                    val line = lines[idx].trim()
                    if (line.startsWith("#EXT-X-STREAM-INF")) {
                        val bw = Regex("""BANDWIDTH=(\d+)""").find(line)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
                        val nextUrl = lines.drop(idx + 1).firstOrNull { it.trim().isNotEmpty() && !it.trim().startsWith("#") }?.trim()
                        if (nextUrl != null && bw >= bestBw) {
                            bestBw = bw
                            bestVariant = resolveUrl(playlistUrl, nextUrl)
                        }
                    }
                }
                if (bestVariant != null) {
                    playlistUrl = bestVariant
                    playlistText = fetchText(playlistUrl, headers, cookies)
                }
            }

            val segments = playlistText.lines()
                .map { it.trim() }
                .filter { it.isNotEmpty() && !it.startsWith("#") }
                .mapNotNull { resolveUrl(playlistUrl, it) }

            if (segments.isEmpty()) throw IllegalStateException("No playable segments found in HLS playlist")

            var totalDownloaded = 0L
            var lastTime = System.currentTimeMillis()
            var lastBytes = 0L

            FileOutputStream(destFile, false).use { out ->
                for ((idx, segUrl) in segments.withIndex()) {
                    if (task.cancelled.get()) break
                    val conn = openConn(segUrl, "GET", headers, cookies)
                    try {
                        if (conn.responseCode in 200..299) {
                            conn.inputStream.use { input ->
                                val buf = ByteArray(32768)
                                while (!task.cancelled.get()) {
                                    val n = input.read(buf)
                                    if (n <= 0) break
                                    out.write(buf, 0, n)
                                    totalDownloaded += n
                                }
                            }
                        }
                    } finally {
                        conn.disconnect()
                    }
                    val now = System.currentTimeMillis()
                    if (now - lastTime >= 350 || idx == segments.lastIndex) {
                        val elapsed = ((now - lastTime).coerceAtLeast(1)) / 1000.0
                        val speed = ((totalDownloaded - lastBytes) / elapsed).toLong()
                        lastTime = now
                        lastBytes = totalDownloaded
                        val estTotal = if (idx > 0) (totalDownloaded * segments.size) / (idx + 1) else totalDownloaded
                        emitProgress(id, totalDownloaded, estTotal, speed, JSONArray())
                    }
                }
                out.flush()
            }

            if (!task.cancelled.get()) {
                val finalSize = destFile.length()
                exportToPublicDownloadsIfNeeded(destFile, "video/mp2t")
                saveOrUpdateRecord(id, rawUrl, destFile, finalSize, "completed", false, "video/mp2t", "hls")
                emitCompleted(id, destFile, finalSize)
                emitStatus(id, "completed")
            }
        } catch (e: Exception) {
            if (!task.cancelled.get()) {
                emitError(id, e.message ?: "Stream download failed")
            }
        } finally {
            activeTasks.remove(id)
        }
    }

    private data class ProbeHttpMeta(
        val finalUrl: String,
        val totalBytes: Long,
        val supportsRange: Boolean,
        val mimeType: String?,
        val dispositionName: String?
    )

    private fun httpHeadOrRange(urlStr: String, headers: Map<String, String>, cookies: String): ProbeHttpMeta {
        var headConn: HttpURLConnection? = null
        try {
            headConn = openConn(urlStr, "HEAD", headers, cookies)
            val code = headConn.responseCode
            if (code in 200..299) {
                val finalU = headConn.url.toString()
                val len = headConn.contentLengthLong.coerceAtLeast(0L)
                val rangeOk = headConn.getHeaderField("Accept-Ranges")?.equals("bytes", ignoreCase = true) == true
                val mime = headConn.contentType
                val disp = parseDispositionFilename(headConn.getHeaderField("Content-Disposition"))
                if (len > 0 || !disp.isNullOrBlank()) {
                    return ProbeHttpMeta(finalU, len, rangeOk, mime, disp)
                }
            }
        } catch (_: Exception) {
        } finally {
            headConn?.disconnect()
        }

        val getConn = openConn(urlStr, "GET", headers, cookies).apply {
            setRequestProperty("Range", "bytes=0-0")
        }
        try {
            val code = getConn.responseCode
            if (code == 416 || code == 403 || code == 405 || code == 501) {
                getConn.disconnect()
                val plain = openConn(urlStr, "GET", headers, cookies)
                try {
                    if (plain.responseCode !in 200..299) {
                        throw IllegalStateException("HTTP ${plain.responseCode}")
                    }
                    val len = plain.contentLengthLong.coerceAtLeast(0L)
                    val rangeOk = plain.getHeaderField("Accept-Ranges")?.equals("bytes", ignoreCase = true) == true
                    val disp = parseDispositionFilename(plain.getHeaderField("Content-Disposition"))
                    return ProbeHttpMeta(plain.url.toString(), len, rangeOk, plain.contentType, disp)
                } finally {
                    plain.disconnect()
                }
            }
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code")
            }
            var total = 0L
            var rangeOk = false
            if (code == HttpURLConnection.HTTP_PARTIAL) {
                rangeOk = true
                val cr = getConn.getHeaderField("Content-Range") ?: ""
                val slash = cr.lastIndexOf('/')
                if (slash >= 0) total = cr.substring(slash + 1).trim().toLongOrNull() ?: 0L
            } else {
                total = getConn.contentLengthLong.coerceAtLeast(0L)
            }
            val disp = parseDispositionFilename(getConn.getHeaderField("Content-Disposition"))
            return ProbeHttpMeta(getConn.url.toString(), total, rangeOk, getConn.contentType, disp)
        } finally {
            getConn.disconnect()
        }
    }

    private fun openConn(urlStr: String, method: String, headers: Map<String, String>, cookies: String): HttpURLConnection {
        var cur = URL(urlStr)
        var refererOrigin = "${cur.protocol}://${cur.authority}/"
        for (hop in 0 until 15) {
            val conn = (cur.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 20000
                readTimeout = 45000
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36")
                setRequestProperty("Accept", "*/*")
                setRequestProperty("Accept-Language", "en-US,en;q=0.9")
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Referer", refererOrigin)
                headers.forEach { (k, v) ->
                    if (!k.equals("host", true) && !k.equals("content-length", true)) {
                        setRequestProperty(k, v)
                    }
                }
                if (cookies.isNotBlank()) setRequestProperty("Cookie", cookies)
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) throw IllegalStateException("Empty redirect location")
                refererOrigin = "${cur.protocol}://${cur.authority}/"
                cur = URL(cur, loc)
                continue
            }
            return conn
        }
        throw IllegalStateException("Too many redirects")
    }

    private fun fetchHtmlSnippet(urlStr: String, headers: Map<String, String>, cookies: String): String? {
        val conn = openConn(urlStr, "GET", headers, cookies)
        return try {
            if (conn.responseCode !in 200..299) null
            else conn.inputStream.bufferedReader().use { it.readText().take(350000) }
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchText(urlStr: String, headers: Map<String, String>, cookies: String): String {
        val conn = openConn(urlStr, "GET", headers, cookies)
        return try {
            if (conn.responseCode !in 200..299) throw IllegalStateException("HTTP ${conn.responseCode}")
            conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun parseDirectoryEntries(html: String, baseUrl: String): JSONArray {
        val out = JSONArray()
        val seen = mutableSetOf<String>()
        val anchorRegex = Regex("""<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
        for (m in anchorRegex.findAll(html)) {
            val href = m.groupValues[1].trim()
            if (href.isEmpty() || href.startsWith("#") || href.startsWith("?") || href.startsWith("javascript:", true)) continue
            if (href == "../" || href == "./") continue
            val abs = resolveUrl(baseUrl, href) ?: continue
            if (!seen.add(abs)) continue
            val rawLabel = m.groupValues[2].replace(Regex("<[^>]+>"), "").trim()
            if (rawLabel.equals("Parent Directory", true)) continue
            val isDir = abs.endsWith("/")
            val name = rawLabel.ifBlank { extractFilenameFromUrl(abs) }
            val ext = if (!isDir && name.contains('.')) name.substringAfterLast('.').lowercase() else null
            out.put(JSONObject().apply {
                put("name", name)
                put("url", abs)
                put("is_dir", isDir)
                put("extension", ext ?: JSONObject.NULL)
            })
        }
        return out
    }

    private fun extractDirectDownloadFromHtml(html: String, baseUrl: String): String? {
        val formMatch = Regex("""<form[^>]*id\s*=\s*["']download-form["'][^>]*action\s*=\s*["']([^"']+)["'][^>]*>(.*?)</form>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL)).find(html)
        if (formMatch != null) {
            val action = formMatch.groupValues[1].replace("&amp;", "&")
            val resolved = resolveUrl(baseUrl, action) ?: return null
            val params = mutableListOf<String>()
            val inputRegex = Regex("""<input\b[^>]*name\s*=\s*["']([^"']+)["'][^>]*value\s*=\s*["']([^"']*)["']""", RegexOption.IGNORE_CASE)
            for (inM in inputRegex.findAll(formMatch.groupValues[2])) {
                params.add("${Uri.encode(inM.groupValues[1])}=${Uri.encode(inM.groupValues[2])}")
            }
            return if (params.isEmpty()) resolved else resolved + (if (resolved.contains('?')) "&" else "?") + params.joinToString("&")
        }
        val mfMatch = Regex("""id\s*=\s*["']downloadButton["'][^>]*href\s*=\s*["']([^"']+)["']|href\s*=\s*["']([^"']+)["'][^>]*id\s*=\s*["']downloadButton["']""", RegexOption.IGNORE_CASE).find(html)
        if (mfMatch != null) {
            val href = mfMatch.groupValues[1].ifBlank { mfMatch.groupValues[2] }.replace("&amp;", "&")
            resolveUrl(baseUrl, href)?.let { return it }
        }
        val metaMatch = Regex("""<meta[^>]*http-equiv\s*=\s*["']refresh["'][^>]*content\s*=\s*["'][^"']*url=([^"';\s]+)""", RegexOption.IGNORE_CASE).find(html)
        if (metaMatch != null) return resolveUrl(baseUrl, metaMatch.groupValues[1].replace("&amp;", "&"))
        return null
    }

    private fun normalizeDirectHostUrl(raw: String): String {
        val m1 = Regex("""^https?://drive\.google\.com/file/d/([^/?#]+)""", RegexOption.IGNORE_CASE).find(raw)
        if (m1 != null) return "https://drive.usercontent.google.com/download?id=${m1.groupValues[1]}&export=download&confirm=t"
        val m2 = Regex("""^https?://(?:drive|docs)\.google\.com/(?:open|uc)\?.*[?&]?id=([^&#]+)""", RegexOption.IGNORE_CASE).find(raw)
        if (m2 != null) return "https://drive.usercontent.google.com/download?id=${m2.groupValues[1]}&export=download&confirm=t"
        if (Regex("""^https?://(?:www\.)?dropbox\.com/""", RegexOption.IGNORE_CASE).containsMatchIn(raw)) {
            return if (raw.contains("dl=0")) raw.replace("dl=0", "dl=1")
            else if (!raw.contains("dl=1")) raw + (if (raw.contains('?')) "&dl=1" else "?dl=1")
            else raw
        }
        return raw
    }

    private fun ensureHttpScheme(u: String): String {
        if (Regex("""^(https?|ftp|ftps|sftp|magnet):""", RegexOption.IGNORE_CASE).containsMatchIn(u)) return u
        if (Regex("""^(10\.|127\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|localhost)""").containsMatchIn(u)) return "http://$u"
        return "https://$u"
    }

    private fun resolveUrl(base: String, rel: String): String? {
        return try {
            val u = URL(URL(base), rel)
            if (u.protocol == "http" || u.protocol == "https") u.toString() else null
        } catch (_: Exception) {
            null
        }
    }

    private fun parseHeadersMap(jsonStr: String): Map<String, String> {
        val map = mutableMapOf<String, String>()
        try {
            val obj = JSONObject(jsonStr)
            for (k in obj.keys()) map[k] = obj.optString(k)
        } catch (_: Exception) {}
        return map
    }

    private fun parseDispositionFilename(header: String?): String? {
        if (header.isNullOrBlank()) return null
        val m = Regex("""filename\*\s*=\s*(?:UTF-8'')?([^;\s]+)|filename\s*=\s*["']?([^"';]+)""", RegexOption.IGNORE_CASE).find(header)
            ?: return null
        val raw = (m.groupValues[1].ifBlank { m.groupValues[2] }).trim().trim('"', '\'')
        return try {
            sanitizeFilename(URLDecoder.decode(raw, "UTF-8"))
        } catch (_: Exception) {
            sanitizeFilename(raw)
        }
    }

    private fun extractFilenameFromUrl(urlStr: String): String {
        return try {
            val u = URL(urlStr)
            val query = u.query ?: ""
            for (qKey in listOf("filename", "file", "name", "fn", "dl", "title")) {
                val m = Regex("""(?:^|&)$qKey=([^&]+)""", RegexOption.IGNORE_CASE).find(query)
                if (m != null) {
                    val v = URLDecoder.decode(m.groupValues[1], "UTF-8").trim()
                    if (v.contains('.')) return sanitizeFilename(v)
                }
            }
            val path = u.path.trimEnd('/')
            val last = path.substringAfterLast('/')
            if (last.isNotBlank() && last.contains('.')) sanitizeFilename(URLDecoder.decode(last, "UTF-8"))
            else "download_${System.currentTimeMillis()}.dat"
        } catch (_: Exception) {
            "download_${System.currentTimeMillis()}.dat"
        }
    }

    private fun refineFilenameWithMime(current: String, mimeType: String?): String {
        if (!current.startsWith("download_") && current.contains('.')) return current
        val mime = (mimeType ?: "").substringBefore(';').trim().lowercase()
        val ext = when (mime) {
            "application/vnd.android.package-archive" -> "apk"
            "application/zip", "application/x-zip-compressed" -> "zip"
            "application/x-rar-compressed", "application/vnd.rar" -> "rar"
            "application/x-7z-compressed" -> "7z"
            "video/mp4" -> "mp4"
            "video/x-matroska" -> "mkv"
            "audio/mpeg" -> "mp3"
            "application/pdf" -> "pdf"
            else -> MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
        }
        return if (!ext.isNullOrBlank()) {
            current.substringBeforeLast('.') + "." + ext
        } else {
            current
        }
    }

    private fun inferCategoryFromFilename(name: String): String {
        val ext = name.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "mp4", "mkv", "webm", "mov", "avi", "flv", "ts", "m4v", "mp3", "flac", "wav", "aac", "m4a", "ogg", "opus" -> "video_audio"
            "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "iso" -> "compressed"
            "apk", "xapk", "apks", "exe", "msi", "deb", "dmg" -> "applications"
            else -> "documents"
        }
    }

    private fun base32ToHex(base32: String): String {
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
        var buffer = 0
        var bitsLeft = 0
        val out = mutableListOf<Byte>()
        for (c in base32.uppercase()) {
            val idx = alphabet.indexOf(c)
            if (idx < 0) continue
            buffer = (buffer shl 5) or idx
            bitsLeft += 5
            if (bitsLeft >= 8) {
                bitsLeft -= 8
                out.add(((buffer shr bitsLeft) and 0xFF).toByte())
            }
        }
        return out.joinToString("") { "%02X".format(it) }
    }

    private fun sanitizeFilename(name: String): String {
        return name.replace(Regex("""[<>:"/\\|?*\x00-\x1F]"""), "_").trim().ifBlank { "download.dat" }
    }

    private fun resolveNonCollidingFile(target: File): File {
        if (!target.exists()) return target
        val dir = target.parentFile ?: resolveStorageDir()
        val name = target.name
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        for (i in 1..200) {
            val candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "${stem}_${System.currentTimeMillis()}$ext")
    }

    private fun guessMimeType(name: String): String {
        val ext = name.substringAfterLast('.', "").lowercase()
        if (ext == "apk") return "application/vnd.android.package-archive"
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    private fun saveOrUpdateRecord(
        id: String,
        url: String,
        file: File,
        bytes: Long,
        status: String,
        supportsRange: Boolean,
        mime: String?,
        protocol: String = "https"
    ) {
        val list = JSONArray(getAllDownloadsJson())
        val updated = JSONArray()
        val entry = JSONObject().apply {
            put("id", id)
            put("url", url)
            put("filename", file.name)
            put("directory", file.parent ?: "")
            put("total_bytes", bytes)
            put("downloaded_bytes", bytes)
            put("status", status)
            put("category", inferCategoryFromFilename(file.name))
            put("protocol", protocol)
            put("supports_range", supportsRange)
            put("mime_type", mime ?: "application/octet-stream")
            put("date_added", System.currentTimeMillis())
        }
        updated.put(entry)
        for (i in 0 until list.length()) {
            val item = list.getJSONObject(i)
            if (item.optString("id") != id) updated.put(item)
        }
        prefs.edit().putString("records", updated.toString()).apply()
    }

    private fun findStoredRecord(id: String): JSONObject? {
        val list = JSONArray(getAllDownloadsJson())
        for (i in 0 until list.length()) {
            val item = list.getJSONObject(i)
            if (item.optString("id") == id) return item
        }
        return null
    }

    private fun emitProgress(id: String, downloaded: Long, total: Long, speed: Long, segments: JSONArray) {
        emitEvent("nova-android-progress", JSONObject().apply {
            put("id", id)
            put("downloaded_bytes", downloaded)
            put("total_bytes", total)
            put("speed_bytes_sec", speed)
            put("segments", segments)
        })
    }

    private fun emitStatus(id: String, status: String) {
        emitEvent("nova-android-status", JSONObject().apply {
            put("id", id)
            put("status", status)
        })
    }

    private fun emitCompleted(id: String, file: File, totalBytes: Long) {
        emitEvent("nova-android-completed", JSONObject().apply {
            put("id", id)
            put("filename", file.name)
            put("total_bytes", totalBytes)
            put("file_path", file.absolutePath)
        })
    }

    private fun emitError(id: String, error: String) {
        emitEvent("nova-android-error", JSONObject().apply {
            put("id", id)
            put("error", error)
        })
    }
}
