/**
 * NOVA Download Manager - Chrome / Edge / Brave Manifest V3 Service Worker
 * Handles download interception, context menu and the connection to the NOVA desktop app.
 *
 * Connection: the extension talks directly to NOVA on this PC (127.0.0.1:9654). No extra
 * helper program or registry entry is needed. Native messaging is only kept as a fallback.
 */

const NATIVE_HOST_NAME = "com.nova.downloadmanager";
const RECENT_DOWNLOADS_CACHE = new Map(); // url -> timestamp (prevent duplicate loops)
const DUP_TIMEOUT_MS = 10000;

// IDM-style Network Stream Sniffer: captures .m3u8, .mpd, and progressive video URLs per tab
const CAPTURED_STREAMS_BY_TAB = new Map(); // tabId -> Array<stream>
const PENDING_REQ_HEADERS = new Map(); // requestId -> { referer, origin, ua }
const KNOWN_EXTRACTOR_DOMAINS = [
  "youtube.com", "youtu.be", "youtube-nocookie.com", "music.youtube.com",
  "vimeo.com", "dailymotion.com", "dai.ly", "twitch.tv", "tiktok.com",
  "instagram.com", "instagr.am", "threads.net", "threads.com",
  "facebook.com", "fb.watch", "fb.com", "twitter.com", "x.com",
  "reddit.com", "redd.it", "soundcloud.com", "bilibili.com", "b23.tv",
  "rumble.com", "kick.com", "pinterest.com", "pin.it", "streamable.com",
  "vk.com", "vkvideo.ru", "ok.ru", "bsky.app", "odysee.com", "bitchute.com"
];

function isKnownExtractorUrl(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return KNOWN_EXTRACTOR_DOMAINS.some((d) => h === d || h.endsWith("." + d));
  } catch {
    return false;
  }
}

function classifyMediaStream(urlStr, contentType) {
  const lowerUrl = (urlStr || "").toLowerCase();
  const mime = (contentType || "").toLowerCase();
  if (lowerUrl.startsWith("http://127.0.0.1:") || lowerUrl.startsWith("chrome-extension://") || lowerUrl.startsWith("moz-extension://")) {
    return null;
  }
  // Ignore individual HLS/DASH media segment chunks so we collect the master/variant manifest instead
  if (/\.(ts|m4s|vtt|srt|key|png|jpg|jpeg|webp|gif|svg|css|js|woff2?)(\?|$)/i.test(lowerUrl)) {
    return null;
  }
  if (/\.m3u8(\?|$|#)/i.test(lowerUrl) || mime.includes("mpegurl")) {
    return "hls";
  }
  if (/\.mpd(\?|$|#)/i.test(lowerUrl) || mime.includes("dash+xml")) {
    return "dash";
  }
  if (lowerUrl.includes("googlevideo.com/videoplayback") || /\.(mp4|m4v|webm|mkv|mov|flv|avi)(\?|$)/i.test(lowerUrl) || mime.startsWith("video/")) {
    return "video";
  }
  return null;
}

function recordCapturedStream(tabId, streamObj) {
  if (typeof tabId !== "number" || tabId < 0 || !streamObj || !streamObj.url) return;
  const list = CAPTURED_STREAMS_BY_TAB.get(tabId) || [];
  const filtered = list.filter((x) => x.url !== streamObj.url);
  filtered.push(streamObj);
  if (filtered.length > 25) filtered.shift();
  CAPTURED_STREAMS_BY_TAB.set(tabId, filtered);
}

function pickBestStreamForTab(tabId) {
  const list = CAPTURED_STREAMS_BY_TAB.get(tabId);
  if (!list || list.length === 0) return null;
  // Rank: master HLS/DASH playlists > other HLS/DASH > progressive video, newest first
  const score = (s) => {
    const u = s.url.toLowerCase();
    let sc = 0;
    if (s.kind === "hls" || s.kind === "dash") sc += 100;
    if (u.includes("master") || u.includes("playlist") || u.includes("index")) sc += 30;
    if (s.contentLength && s.contentLength > 1048576) sc += 20;
    return sc;
  };
  return list
    .slice()
    .reverse()
    .sort((a, b) => score(b) - score(a))[0];
}

if (chrome.webRequest) {
  const reqOpts = ["requestHeaders"];
  try {
    chrome.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;
        const hdrs = details.requestHeaders || [];
        let referer = details.initiator || details.documentUrl || "";
        let origin = "";
        for (const h of hdrs) {
          const n = (h.name || "").toLowerCase();
          if (n === "referer" && h.value) referer = h.value;
          else if (n === "origin" && h.value) origin = h.value;
        }
        if (PENDING_REQ_HEADERS.size > 400) {
          const firstKey = PENDING_REQ_HEADERS.keys().next().value;
          PENDING_REQ_HEADERS.delete(firstKey);
        }
        PENDING_REQ_HEADERS.set(details.requestId, { referer, origin });
        const quickKind = classifyMediaStream(details.url, "");
        if (quickKind === "hls" || quickKind === "dash") {
          recordCapturedStream(details.tabId, {
            url: details.url,
            kind: quickKind,
            referer,
            origin,
            contentLength: 0,
            timestamp: Date.now()
          });
        }
      },
      { urls: ["<all_urls>"] },
      ["requestHeaders", "extraHeaders"]
    );
  } catch {
    chrome.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;
        const hdrs = details.requestHeaders || [];
        let referer = details.initiator || details.documentUrl || "";
        let origin = "";
        for (const h of hdrs) {
          const n = (h.name || "").toLowerCase();
          if (n === "referer" && h.value) referer = h.value;
          else if (n === "origin" && h.value) origin = h.value;
        }
        PENDING_REQ_HEADERS.set(details.requestId, { referer, origin });
      },
      { urls: ["<all_urls>"] },
      reqOpts
    );
  }

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0 || details.statusCode >= 400) return;
      let contentType = "";
      let contentLength = 0;
      for (const h of details.responseHeaders || []) {
        const n = (h.name || "").toLowerCase();
        if (n === "content-type" && h.value) contentType = h.value;
        else if (n === "content-length" && h.value) contentLength = parseInt(h.value, 10) || 0;
      }
      const kind = classifyMediaStream(details.url, contentType);
      if (!kind) return;
      if (kind === "video" && contentLength > 0 && contentLength < 150000) return;
      const meta = PENDING_REQ_HEADERS.get(details.requestId) || {};
      PENDING_REQ_HEADERS.delete(details.requestId);
      recordCapturedStream(details.tabId, {
        url: details.url,
        kind,
        mime: contentType,
        contentLength,
        referer: meta.referer || details.initiator || details.documentUrl || "",
        origin: meta.origin || "",
        timestamp: Date.now()
      });
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );
}

if (chrome.tabs) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url) CAPTURED_STREAMS_BY_TAB.delete(tabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    CAPTURED_STREAMS_BY_TAB.delete(tabId);
  });
}

const NOVA_PORT_FIRST = 9654;
const NOVA_PORT_LAST = 9674;
let novaPortCache = null;

const ENDPOINTS = {
  ping: "ping",
  can_handle: "can_handle",
  video_info: "video_info",
  add_download: "downloads"
};

async function pingPort(port, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/api/ping", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping" }),
      signal: ctl.signal
    });
    return res.ok ? port : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** NOVA uses the first free port from 9654 upwards; find the one it is listening on. */
async function findNovaPort() {
  if (novaPortCache) {
    const ok = await pingPort(novaPortCache, 1000);
    if (ok) return ok;
    novaPortCache = null;
  }
  const ports = [];
  for (let p = NOVA_PORT_FIRST; p <= NOVA_PORT_LAST; p++) ports.push(p);
  const found = (await Promise.all(ports.map((p) => pingPort(p, 1200)))).find((p) => p);
  novaPortCache = found || null;
  return novaPortCache;
}

async function novaHttp(message, timeoutMs) {
  const port = await findNovaPort();
  if (!port) return { reachable: false, error: "NOVA is not listening on any local port" };
  const ep = ENDPOINTS[message.action] || message.action;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/api/" + ep, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message),
      signal: ctl.signal
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* empty body */ }
    return { reachable: true, httpOk: res.ok, data };
  } catch (e) {
    novaPortCache = null;
    return { reachable: false, error: String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Sends a message to NOVA and always resolves with a host-style response object. */
async function novaSend(message, timeoutMs = 6000) {
  const r = await novaHttp(message, timeoutMs);
  if (!r.reachable) {
    return { status: "offline", accepted: false, error: "NOVA_ENGINE_NOT_RUNNING", detail: r.error };
  }
  const d = r.data || {};
  if (message.action === "ping") {
    return { status: "online", accepted: true, data: d, error: null };
  }
  if (message.action === "video_info") {
    return { status: r.httpOk ? "success" : "error", accepted: r.httpOk, data: d, error: d.error || null };
  }
  const accepted = d.accepted === true;
  return {
    status: accepted ? "accepted" : "rejected",
    accepted,
    data: d,
    error: accepted ? null : (d.reason || d.error || "NOVA declined this download")
  };
}

// Create context menus upon installation
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "nova-download-link",
      title: "Download with NOVA",
      contexts: ["link", "video", "audio", "image", "selection"]
    });

    chrome.contextMenus.create({
      id: "nova-force-download",
      title: "Capture Media / Direct Link with NOVA",
      contexts: ["all"]
    });

    chrome.contextMenus.create({
      id: "nova-download-all-links",
      title: "Download All Links on Page with NOVA",
      contexts: ["page"]
    });
  });
});

async function handleContextDownload(info, tab, forceMode) {
  const tabId = tab && typeof tab.id === "number" ? tab.id : -1;
  const pageUrl = (tab && tab.url) || info.pageUrl || "";
  let ctxResp = null;
  if (tabId >= 0) {
    ctxResp = await new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(
          tabId,
          { action: "get_context_target" },
          typeof info.frameId === "number" ? { frameId: info.frameId } : undefined,
          (r) => {
            void chrome.runtime.lastError;
            resolve(r || null);
          }
        );
      } catch {
        resolve(null);
      }
    });
  }

  const bestStream = tabId >= 0 ? pickBestStreamForTab(tabId) : null;
  const clicked = ctxResp && ctxResp.target;
  let targetUrl = info.linkUrl || info.srcUrl || (clicked && clicked.url) || "";
  if (!targetUrl && info.selectionText) {
    const match = info.selectionText.match(/https?:\/\/[^\s]+/i);
    if (match) targetUrl = match[0];
  }

  const isVideoContext =
    info.mediaType === "video" ||
    info.mediaType === "audio" ||
    (clicked && (clicked.kind === "video" || clicked.kind === "iframe")) ||
    (ctxResp && ctxResp.hasVideo && !targetUrl);

  if ((!targetUrl || targetUrl.startsWith("blob:") || (forceMode && isVideoContext && bestStream)) && bestStream) {
    targetUrl = bestStream.url;
  }
  if (!targetUrl && forceMode && pageUrl) {
    targetUrl = pageUrl;
  }
  if (!targetUrl) return;

  const ref = (bestStream && bestStream.referer) || info.frameUrl || pageUrl;
  const hdrs = {};
  if (ref) hdrs["Referer"] = ref;
  if (bestStream && bestStream.origin) hdrs["Origin"] = bestStream.origin;
  const pageCookies = pageUrl ? await getCookiesForUrl(pageUrl) : undefined;
  const targetCookies = await getCookiesForUrl(targetUrl);

  const isStreamOrVideoPage =
    Boolean(bestStream && targetUrl === bestStream.url) ||
    isKnownExtractorUrl(targetUrl) ||
    /\.(m3u8|mpd)(\?|$)/i.test(targetUrl);

  if (isStreamOrVideoPage && (isVideoContext || (bestStream && targetUrl === bestStream.url) || isKnownExtractorUrl(targetUrl))) {
    novaSend({
      action: "can_handle",
      url: targetUrl,
      video: true,
      quality: "best",
      title: (clicked && clicked.pageTitle) || (tab && tab.title) || "",
      referrer: ref,
      headers: Object.keys(hdrs).length > 0 ? hdrs : undefined,
      cookies: targetCookies || pageCookies,
      client: "chromium-extension",
      timestamp: Date.now()
    });
  } else {
    sendDownloadToNova({
      url: targetUrl,
      referrer: ref,
      headers: hdrs,
      cookies: targetCookies || pageCookies,
      category: info.mediaType === "video" || info.mediaType === "audio" ? "video_audio" : undefined,
    });
  }
}

// Context menu click listener
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "nova-download-link") {
    handleContextDownload(info, tab, false);
  } else if (info.menuItemId === "nova-force-download") {
    handleContextDownload(info, tab, true);
  } else if (info.menuItemId === "nova-download-all-links" && tab?.id) {
    chrome.tabs.sendMessage(tab.id, { action: "gather_all_page_links" }, (response) => {
      if (response && response.links && response.links.length > 0) {
        response.links.forEach(linkUrl => {
          sendDownloadToNova({ url: linkUrl, referrer: tab.url });
        });
      }
    });
  }
});

// Safe protocol allowlist for download interception
const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "ftp:", "ftps:", "sftp:"]);

async function getCookiesForUrl(url) {
  try {
    if (!chrome.cookies || !url || !/^https?:/i.test(url)) return undefined;
    const list = await chrome.cookies.getAll({ url });
    if (!list || list.length === 0) return undefined;
    return list.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    return undefined;
  }
}

// Rate limiter so browser startup / download-burst never floods NOVA popups
const AUTO_INTERCEPT_TIMESTAMPS = [];

// Intercept browser downloads (on by default, can be switched off in the extension popup)
chrome.downloads.onCreated.addListener(async (downloadItem) => {
  const { autoIntercept } = await chrome.storage.local.get(["autoIntercept"]);
  if (autoIntercept === false) return;

  // Never intercept restored/completed history items on browser startup or extension self-loops
  if (downloadItem.state && downloadItem.state !== "in_progress") return;
  if (downloadItem.byExtensionId && downloadItem.byExtensionId === chrome.runtime.id) return;
  if (downloadItem.startTime) {
    const startedMs = Date.parse(downloadItem.startTime);
    if (!Number.isNaN(startedMs) && Date.now() - startedMs > 15000) return;
  }
  if (downloadItem.totalBytes > 0 && downloadItem.totalBytes < 1024) return;

  const url = downloadItem.url;
  if (!url) return;

  // Never intercept internal, blob, data or file schemes
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return;
  }
  if (!SUPPORTED_PROTOCOLS.has(parsedUrl.protocol)) return;
  if (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost") return;

  const { excludedDomains } = await chrome.storage.local.get("excludedDomains");
  if (excludedDomains && excludedDomains.some(d => parsedUrl.hostname.includes(d))) return;

  // Duplicate + burst prevention (avoids loops & OOM popup floods)
  const now = Date.now();
  while (AUTO_INTERCEPT_TIMESTAMPS.length > 0 && now - AUTO_INTERCEPT_TIMESTAMPS[0] > 3000) {
    AUTO_INTERCEPT_TIMESTAMPS.shift();
  }
  if (AUTO_INTERCEPT_TIMESTAMPS.length >= 2) return;

  if (RECENT_DOWNLOADS_CACHE.has(url)) {
    const prev = RECENT_DOWNLOADS_CACHE.get(url);
    if (now - prev < DUP_TIMEOUT_MS) return;
  }
  RECENT_DOWNLOADS_CACHE.set(url, now);
  AUTO_INTERCEPT_TIMESTAMPS.push(now);

  const cookies = await getCookiesForUrl(url);
  const guessedName = hasRealExtension(downloadItem.filename) ? downloadItem.filename : extractFilename(downloadItem.url);
  const handoffPayload = {
    action: "can_handle",
    autoIntercept: true,
    url: downloadItem.url,
    filename: guessedName || "",
    referrer: downloadItem.referrer || parsedUrl.origin,
    totalBytes: downloadItem.totalBytes > 0 ? downloadItem.totalBytes : undefined,
    mimeType: downloadItem.mime,
    cookies,
    client: "chromium-extension",
    timestamp: now
  };

  // The browser download is only cancelled AFTER NOVA has accepted it, so nothing is ever lost.
  const response = await novaSend(handoffPayload);
  if (response && (response.accepted === true || response.status === "accepted")) {
    chrome.downloads.cancel(downloadItem.id, () => {
      if (!chrome.runtime.lastError) {
        chrome.downloads.erase({ id: downloadItem.id });
      }
    });
  } else {
    console.log("[NOVA Extension] NOVA did not take this download, keeping the browser download:", response);
  }
});

// Messages from content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "send_to_nova") {
    sendDownloadToNova({
      url: message.url,
      filename: message.filename,
      referrer: sender.tab?.url,
      category: "video_audio",
      headers: message.headers,
    }, (result) => sendResponse(result));
    return true;
  } else if (message.action === "send_video_page") {
    // Prefer captured .m3u8 / .mpd / progressive stream for embed players (cinesrc.st, etc.) or direct yt-dlp page URLs
    const tabId = sender.tab && sender.tab.id;
    const bestStream = typeof tabId === "number" ? pickBestStreamForTab(tabId) : null;
    const useStream = Boolean(
      message.resolvedStreamUrl ||
      (bestStream && (!isKnownExtractorUrl(message.url) || message.preferStream))
    );
    const targetUrl = message.resolvedStreamUrl || (useStream ? bestStream.url : message.url);
    const streamReferer = (bestStream && bestStream.referer) || message.url || (sender.tab && sender.tab.url) || "";
    const streamHeaders = {};
    if (streamReferer) streamHeaders["Referer"] = streamReferer;
    if (bestStream && bestStream.origin) streamHeaders["Origin"] = bestStream.origin;

    const isYt = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test((() => { try { return new URL(targetUrl).hostname; } catch { return ""; } })());
    getCookiesForUrl(targetUrl).then(async (cookies) => {
      const pageCookies = isYt ? undefined : (cookies || (await getCookiesForUrl(message.url)));
      novaSend({
        action: "can_handle",
        url: targetUrl,
        video: true,
        quality: message.quality || "best",
        title: message.pageTitle || (sender.tab && sender.tab.title) || "",
        referrer: isYt ? undefined : streamReferer,
        headers: !isYt && Object.keys(streamHeaders).length > 0 ? streamHeaders : undefined,
        cookies: pageCookies,
        client: "chromium-extension",
        timestamp: Date.now()
      }).then(sendResponse);
    });
    return true;
  } else if (message.action === "send_magnet") {
    novaSend({
      action: "can_handle",
      url: message.url,
      client: "chromium-extension",
      timestamp: Date.now()
    }).then(sendResponse);
    return true;
  } else if (message.action === "video_info") {
    // Resolution & bitrate list: try page URL for native yt-dlp sites, otherwise sniffed .m3u8/.mpd stream!
    const tabId = sender.tab && sender.tab.id;
    const bestStream = typeof tabId === "number" ? pickBestStreamForTab(tabId) : null;
    const directSrc = /^https?:/i.test(message.directSrc || "") && !/^blob:/i.test(message.directSrc || "") ? message.directSrc : null;
    const probeTarget = async (urlToProbe, refUrl, origUrl) => {
      const isYt = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test((() => { try { return new URL(urlToProbe).hostname; } catch { return ""; } })());
      const cookies = isYt ? undefined : ((await getCookiesForUrl(urlToProbe)) || (await getCookiesForUrl(message.url)));
      const hdrs = {};
      if (!isYt && refUrl) hdrs["Referer"] = refUrl;
      if (!isYt && origUrl) hdrs["Origin"] = origUrl;
      return novaSend({
        action: "video_info",
        url: urlToProbe,
        referer: !isYt && refUrl ? refUrl : undefined,
        headers: Object.keys(hdrs).length > 0 ? hdrs : undefined,
        cookies
      }, 90000);
    };

    (async () => {
      if (bestStream && !isKnownExtractorUrl(message.url)) {
        const res = await probeTarget(bestStream.url, bestStream.referer || message.url, bestStream.origin);
        if (res && res.status === "success" && res.data) {
          res.data.resolved_url = bestStream.url;
          res.data.captured_streams = CAPTURED_STREAMS_BY_TAB.get(tabId) || [];
          return res;
        }
      }
      const primary = await probeTarget(message.url, message.url, "");
      if (primary && primary.status === "success" && primary.data) {
        return primary;
      }
      if (bestStream) {
        const fallback = await probeTarget(bestStream.url, bestStream.referer || message.url, bestStream.origin);
        if (fallback && fallback.status === "success" && fallback.data) {
          fallback.data.resolved_url = bestStream.url;
          return fallback;
        }
      }
      if (directSrc && directSrc !== message.url) {
        const fbDirect = await probeTarget(directSrc, message.url, "");
        if (fbDirect && fbDirect.status === "success" && fbDirect.data) {
          fbDirect.data.resolved_url = directSrc;
          return fbDirect;
        }
      }
      return primary;
    })().then(sendResponse);
    return true;
  } else if (message.action === "check_native_status") {
    novaSend({ action: "ping" }, 3000).then((r) => {
      sendResponse({ status: { connected: r && r.accepted === true, response: r, error: r && r.error } });
    });
    return true;
  }
});

async function sendDownloadToNova(details, callback) {
  const cookies = details.cookies || (await getCookiesForUrl(details.url)) || (details.referrer ? await getCookiesForUrl(details.referrer) : undefined);
  const message = {
    action: "can_handle",
    url: details.url,
    filename: details.filename || extractFilename(details.url),
    referrer: details.referrer,
    headers: details.referrer ? { "Referer": details.referrer, ...(details.headers || {}) } : details.headers,
    cookies,
    category: details.category || "documents",
    client: "chromium-extension",
    timestamp: Date.now()
  };
  const response = await novaSend(message);
  if (callback) callback(response);
}

function hasRealExtension(name) {
  const n = (name || "").trim();
  return /\.[a-z0-9]{1,8}$/i.test(n) && !/\.(dat|bin|tmp|part|crdownload)$/i.test(n);
}

function extractFilename(url) {
  try {
    const parsed = new URL(url);
    for (const key of ["filename", "file", "name", "fn", "dl", "title"]) {
      const v = parsed.searchParams.get(key);
      if (v && hasRealExtension(v)) return decodeURIComponent(v.trim());
    }
    const rcd = parsed.searchParams.get("response-content-disposition");
    if (rcd) {
      const m = rcd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
      if (m && m[1] && hasRealExtension(m[1])) return decodeURIComponent(m[1].trim());
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    const last = parts.length > 0 ? decodeURIComponent(parts[parts.length - 1]) : "";
    return hasRealExtension(last) ? last : "";
  } catch {
    return "";
  }
}
