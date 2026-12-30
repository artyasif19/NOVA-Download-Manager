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
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.CookieHandler
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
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
            val headers = parseHeadersMap(headersJson)
            var currentUrl = normalizeGoogleDriveUrl(ensureHttpScheme(rawUrl.trim()))
            var resolvedUrl: String? = if (currentUrl != rawUrl.trim()) currentUrl else null
            var filename = extractFilenameFromUrl(currentUrl)
            var totalBytes = 0L
            var supportsRange = false
            var mimeType: String? = null
            var isDirectory = false

            for (hop in 0 until 3) {
                val info = httpHeadOrRange(currentUrl, headers, cookies)
                currentUrl = info.finalUrl
                if (currentUrl != rawUrl.trim()) resolvedUrl = currentUrl
                totalBytes = info.totalBytes
                supportsRange = info.supportsRange
                mimeType = info.mimeType
                filename = info.dispositionName ?: extractFilenameFromUrl(currentUrl)

                val lowerMime = (mimeType ?: "").lowercase()
                if (lowerMime.contains("text/html") || currentUrl.endsWith("/")) {
                    val html = fetchHtmlSnippet(currentUrl, headers, cookies)
                    if (html != null) {
                        val dirEntries = parseDirectoryEntries(html, currentUrl)
                        if (dirEntries.length() > 0) {
                            isDirectory = true
                            break
                        }
                        if (hop < 2) {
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
                put("is_magnet", currentUrl.lowercase().startsWith("magnet:"))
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
            val task = ActiveTask(reqJson = req)
            activeTasks[id] = task
            pool.execute { runHttpDownload(task) }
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
            val url = req.optString("url", "")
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
            put("segments_count", prev.optInt("segments_count", 4))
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
        val urlStr = normalizeGoogleDriveUrl(rawUrl)
        val rawDest = req.optString("destination_path", "")
        val baseDir = resolveStorageDir()
        val destFile = resolveNonCollidingFile(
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
            val probe = httpHeadOrRange(urlStr, headers, cookies)
            val finalUrl = probe.finalUrl
            if (probe.totalBytes > 0) totalBytes = probe.totalBytes
            supportsRange = probe.supportsRange
            mime = probe.mimeType

            val segCount = if (supportsRange && totalBytes > 512 * 1024) {
                req.optInt("segments_count", 4).coerceIn(2, 6)
            } else {
                1
            }

            if (segCount > 1) {
                val ok = trySegmentedDownload(id, finalUrl, destFile, totalBytes, segCount, headers, cookies, task)
                if (!ok && !task.cancelled.get()) {
                    singleStreamDownload(id, finalUrl, destFile, totalBytes, headers, cookies, task)
                }
            } else {
                singleStreamDownload(id, finalUrl, destFile, totalBytes, headers, cookies, task)
            }

            if (!task.cancelled.get()) {
                val finalSize = destFile.length()
                exportToPublicDownloadsIfNeeded(destFile, mime)
                saveOrUpdateRecord(id, finalUrl, destFile, finalSize, "completed", supportsRange, mime)
                emitCompleted(id, destFile, finalSize)
                emitStatus(id, "completed")
            }
        } catch (e: Exception) {
            if (!task.cancelled.get()) {
                val msg = e.message ?: "Download failed"
                saveOrUpdateRecord(id, urlStr, destFile, totalBytes, "error", supportsRange, mime)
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
                Thread.sleep(250)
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
                        if (now - lastTime >= 250) {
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
            // Pick highest-bandwidth variant if master playlist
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
                    if (now - lastTime >= 250 || idx == segments.lastIndex) {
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
                saveOrUpdateRecord(id, rawUrl, destFile, finalSize, "completed", false, "video/mp2t")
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
                return ProbeHttpMeta(finalU, len, rangeOk, mime, disp)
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
        for (hop in 0 until 15) {
            val conn = (cur.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 18000
                readTimeout = 45000
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36")
                setRequestProperty("Accept", "*/*")
                setRequestProperty("Accept-Language", "en-US,en;q=0.9")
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
            else conn.inputStream.bufferedReader().use { it.readText().take(262144) }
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
        val metaMatch = Regex("""<meta[^>]*http-equiv\s*=\s*["']refresh["'][^>]*content\s*=\s*["'][^"']*url=([^"';\s]+)""", RegexOption.IGNORE_CASE).find(html)
        if (metaMatch != null) return resolveUrl(baseUrl, metaMatch.groupValues[1].replace("&amp;", "&"))
        return null
    }

    private fun normalizeGoogleDriveUrl(raw: String): String {
        val m1 = Regex("""^https?://drive\.google\.com/file/d/([^/?#]+)""", RegexOption.IGNORE_CASE).find(raw)
        if (m1 != null) return "https://drive.usercontent.google.com/download?id=${m1.groupValues[1]}&export=download&confirm=t"
        val m2 = Regex("""^https?://(?:drive|docs)\.google\.com/(?:open|uc)\?.*[?&]?id=([^&#]+)""", RegexOption.IGNORE_CASE).find(raw)
        if (m2 != null) return "https://drive.usercontent.google.com/download?id=${m2.groupValues[1]}&export=download&confirm=t"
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
        val raw = (m.groupValues[1].ifBlank { m.groupValues[2] }).trim()
        return try {
            sanitizeFilename(URLDecoder.decode(raw, "UTF-8"))
        } catch (_: Exception) {
            sanitizeFilename(raw)
        }
    }

    private fun extractFilenameFromUrl(urlStr: String): String {
        return try {
            val path = URL(urlStr).path.trimEnd('/')
            val last = path.substringAfterLast('/')
            if (last.isNotBlank() && last.contains('.')) sanitizeFilename(URLDecoder.decode(last, "UTF-8"))
            else "download_${System.currentTimeMillis()}.dat"
        } catch (_: Exception) {
            "download_${System.currentTimeMillis()}.dat"
        }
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
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    private fun saveOrUpdateRecord(
        id: String,
        url: String,
        file: File,
        bytes: Long,
        status: String,
        supportsRange: Boolean,
        mime: String?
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
            put("category", "documents")
            put("protocol", "https")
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
