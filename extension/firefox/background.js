/**
 * NOVA Download Manager - Firefox WebExtension Background Script
 * Handles download interception, context menu and the connection to the NOVA desktop app.
 *
 * Connection: the extension talks directly to NOVA on this PC (127.0.0.1:9654). No extra
 * helper program or registry entry is needed. Native messaging is only kept as a fallback.
 */

const NATIVE_HOST_NAME = "com.nova.downloadmanager";
const DUP_TIMEOUT_MS = 4000;
const RECENT_DOWNLOADS_CACHE = new Map();

// IDM-style Network Stream Sniffer: captures .m3u8, .mpd, and progressive video URLs per tab
const CAPTURED_STREAMS_BY_TAB = new Map();
const PENDING_REQ_HEADERS = new Map();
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
  if (/\.(ts|m4s|vtt|srt|key|png|jpg|jpeg|webp|gif|svg|css|js|woff2?)(\?|$)/i.test(lowerUrl)) {
    return null;
  }
  if (/\.m3u8(\?|$|#)/i.test(lowerUrl) || mime.includes("mpegurl")) return "hls";
  if (/\.mpd(\?|$|#)/i.test(lowerUrl) || mime.includes("dash+xml")) return "dash";
  if (lowerUrl.includes("googlevideo.com/videoplayback") || /\.(mp4|m4v|webm|mkv|mov|flv|avi)(\?|$)/i.test(lowerUrl) || mime.startsWith("video/")) return "video";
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
  const score = (s) => {
    const u = s.url.toLowerCase();
    let sc = 0;
    if (s.kind === "hls" || s.kind === "dash") sc += 100;
    if (u.includes("master") || u.includes("playlist") || u.includes("index")) sc += 30;
    if (s.contentLength && s.contentLength > 1048576) sc += 20;
    return sc;
  };
  return list.slice().reverse().sort((a, b) => score(b) - score(a))[0];
}

if (browser.webRequest) {
  browser.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;
      const hdrs = details.requestHeaders || [];
      let referer = details.documentUrl || details.originUrl || "";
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
    ["requestHeaders"]
  );

  browser.webRequest.onHeadersReceived.addListener(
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
        referer: meta.referer || details.documentUrl || details.originUrl || "",
        origin: meta.origin || "",
        timestamp: Date.now()
      });
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );
}

if (browser.tabs) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url) CAPTURED_STREAMS_BY_TAB.delete(tabId);
  });
  browser.tabs.onRemoved.addListener((tabId) => {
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

// Context Menu Setup
browser.runtime.onInstalled.addListener(() => {
  browser.contextMenus.create({
    id: "nova-download-link",
    title: "Download with NOVA",
    contexts: ["link", "image", "video", "audio", "selection"]
  });

  browser.contextMenus.create({
    id: "nova-force-download",
    title: "Capture Media / Direct Link with NOVA",
    contexts: ["all"]
  });

  browser.contextMenus.create({
    id: "nova-download-all",
    title: "Download all links with NOVA",
    contexts: ["page"]
  });
});

async function handleContextDownload(info, tab, forceMode) {
  const tabId = tab && typeof tab.id === "number" ? tab.id : -1;
  const pageUrl = (tab && tab.url) || info.pageUrl || "";
  let ctxResp = null;
  if (tabId >= 0) {
    try {
      ctxResp = await browser.tabs.sendMessage(
        tabId,
        { action: "get_context_target" },
        typeof info.frameId === "number" ? { frameId: info.frameId } : undefined
      );
    } catch {}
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
      client: "firefox-extension",
      timestamp: Date.now()
    });
  } else {
    sendDownloadToNova({
      url: targetUrl,
      referrer: ref,
      headers: hdrs,
      cookies: targetCookies || pageCookies
    });
  }
}

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "nova-download-link") {
    handleContextDownload(info, tab, false);
  } else if (info.menuItemId === "nova-force-download") {
    handleContextDownload(info, tab, true);
  } else if (info.menuItemId === "nova-download-all") {
    if (!tab || !tab.id) return;
    browser.tabs.sendMessage(tab.id, { action: "gather_all_page_links" }).then((response) => {
      if (response && response.links && response.links.length > 0) {
        response.links.forEach(linkUrl => {
          sendDownloadToNova({ url: linkUrl, referrer: tab.url });
        });
      }
    }).catch(() => {});
  }
});

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "ftp:", "ftps:", "sftp:"]);

const AUTO_INTERCEPT_TIMESTAMPS = [];

// Intercept browser downloads (on by default, can be switched off in the extension settings)
browser.downloads.onCreated.addListener(async (downloadItem) => {
  const settings = await browser.storage.local.get(["autoIntercept"]);
  if (settings.autoIntercept === false) return;

  if (downloadItem.state && downloadItem.state !== "in_progress") return;
  if (downloadItem.startTime) {
    const startedMs = Date.parse(downloadItem.startTime);
    if (!Number.isNaN(startedMs) && Date.now() - startedMs > 15000) return;
  }
  if (downloadItem.totalBytes > 0 && downloadItem.totalBytes < 1024) return;

  const url = downloadItem.url;
  if (!url) return;

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return;
  }
  if (!SUPPORTED_PROTOCOLS.has(parsedUrl.protocol)) return;
  if (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost") return;

  const { excludedDomains } = await browser.storage.local.get("excludedDomains");
  if (excludedDomains && excludedDomains.some(d => parsedUrl.hostname.includes(d))) return;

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
  const response = await novaSend({
    action: "can_handle",
    autoIntercept: true,
    url: downloadItem.url,
    filename: guessedName || "",
    referrer: downloadItem.referrer || parsedUrl.origin,
    totalBytes: downloadItem.totalBytes > 0 ? downloadItem.totalBytes : undefined,
    mimeType: downloadItem.mime,
    cookies,
    client: "firefox-extension",
    timestamp: now
  });

  // Only cancel the browser download AFTER NOVA has accepted it
  if (response && (response.accepted === true || response.status === "accepted")) {
    try {
      await browser.downloads.cancel(downloadItem.id);
      await browser.downloads.erase({ id: downloadItem.id });
    } catch (e) { /* ignore */ }
  }
});

// Runtime messages from content scripts
browser.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "send_to_nova") {
    sendDownloadToNova({
      url: request.url,
      filename: request.filename,
      referrer: sender.tab ? sender.tab.url : undefined
    }).then(res => sendResponse(res));
    return true;
  }
  if (request.action === "send_video_page") {
    const tabId = sender.tab && sender.tab.id;
    const bestStream = typeof tabId === "number" ? pickBestStreamForTab(tabId) : null;
    const useStream = Boolean(
      request.resolvedStreamUrl ||
      (bestStream && (!isKnownExtractorUrl(request.url) || request.preferStream))
    );
    const targetUrl = request.resolvedStreamUrl || (useStream ? bestStream.url : request.url);
    const streamReferer = (bestStream && bestStream.referer) || request.url || (sender.tab && sender.tab.url) || "";
    const streamHeaders = {};
    if (streamReferer) streamHeaders["Referer"] = streamReferer;
    if (bestStream && bestStream.origin) streamHeaders["Origin"] = bestStream.origin;

    const isYt = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test((() => { try { return new URL(targetUrl).hostname; } catch { return ""; } })());
    getCookiesForUrl(targetUrl).then(async (cookies) => {
      const pageCookies = isYt ? undefined : (cookies || (await getCookiesForUrl(request.url)));
      novaSend({
        action: "can_handle",
        url: targetUrl,
        video: true,
        quality: request.quality || "best",
        title: request.pageTitle || (sender.tab && sender.tab.title) || "",
        referrer: isYt ? undefined : streamReferer,
        headers: !isYt && Object.keys(streamHeaders).length > 0 ? streamHeaders : undefined,
        cookies: pageCookies,
        client: "firefox-extension",
        timestamp: Date.now()
      }).then(res => sendResponse(res));
    });
    return true;
  }
  if (request.action === "send_magnet") {
    novaSend({
      action: "can_handle",
      url: request.url,
      client: "firefox-extension",
      timestamp: Date.now()
    }).then(res => sendResponse(res));
    return true;
  }
  if (request.action === "video_info") {
    const tabId = sender.tab && sender.tab.id;
    const bestStream = typeof tabId === "number" ? pickBestStreamForTab(tabId) : null;
    const directSrc = /^https?:/i.test(request.directSrc || "") && !/^blob:/i.test(request.directSrc || "") ? request.directSrc : null;
    const probeTarget = async (urlToProbe, refUrl, origUrl) => {
      const isYt = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test((() => { try { return new URL(urlToProbe).hostname; } catch { return ""; } })());
      const cookies = isYt ? undefined : ((await getCookiesForUrl(urlToProbe)) || (await getCookiesForUrl(request.url)));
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
      if (bestStream && !isKnownExtractorUrl(request.url)) {
        const res = await probeTarget(bestStream.url, bestStream.referer || request.url, bestStream.origin);
        if (res && res.status === "success" && res.data) {
          res.data.resolved_url = bestStream.url;
          return res;
        }
      }
      const primary = await probeTarget(request.url, request.url, "");
      if (primary && primary.status === "success" && primary.data) {
        return primary;
      }
      if (bestStream) {
        const fallback = await probeTarget(bestStream.url, bestStream.referer || request.url, bestStream.origin);
        if (fallback && fallback.status === "success" && fallback.data) {
          fallback.data.resolved_url = bestStream.url;
          return fallback;
        }
      }
      if (directSrc && directSrc !== request.url) {
        const fbDirect = await probeTarget(directSrc, request.url, "");
        if (fbDirect && fbDirect.status === "success" && fbDirect.data) {
          fbDirect.data.resolved_url = directSrc;
          return fbDirect;
        }
      }
      return primary;
    })().then(res => sendResponse(res));
    return true;
  }
  if (request.action === "check_native_status") {
    novaSend({ action: "ping" }, 3000).then((r) => {
      sendResponse({ status: { connected: r && r.accepted === true, response: r, error: r && r.error } });
    });
    return true;
  }
});

async function getCookiesForUrl(url) {
  try {
    if (!browser.cookies || !url || !/^https?:/i.test(url)) return undefined;
    const list = await browser.cookies.getAll({ url });
    if (!list || list.length === 0) return undefined;
    return list.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    return undefined;
  }
}

async function sendDownloadToNova(payload) {
  const cookies = payload.cookies || (await getCookiesForUrl(payload.url)) || (payload.referrer ? await getCookiesForUrl(payload.referrer) : undefined);
  return novaSend({
    action: "can_handle",
    url: payload.url,
    filename: payload.filename || extractFilename(payload.url),
    referrer: payload.referrer,
    headers: payload.referrer ? { "Referer": payload.referrer, ...(payload.headers || {}) } : payload.headers,
    cookies,
    client: "firefox-extension",
    timestamp: Date.now()
  });
}

function hasRealExtension(name) {
  const n = (name || "").trim();
  return /\.[a-z0-9]{1,8}$/i.test(n) && !/\.(dat|bin|tmp|part|crdownload)$/i.test(n);
}

function extractFilename(urlStr) {
  try {
    const u = new URL(urlStr);
    for (const key of ["filename", "file", "name", "fn", "dl", "title"]) {
      const v = u.searchParams.get(key);
      if (v && hasRealExtension(v)) return decodeURIComponent(v.trim());
    }
    const rcd = u.searchParams.get("response-content-disposition");
    if (rcd) {
      const m = rcd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
      if (m && m[1] && hasRealExtension(m[1])) return decodeURIComponent(m[1].trim());
    }
    const p = u.pathname.split("/").filter(Boolean).pop();
    const decoded = p ? decodeURIComponent(p) : "";
    return hasRealExtension(decoded) ? decoded : "";
  } catch {
    return "";
  }
}
