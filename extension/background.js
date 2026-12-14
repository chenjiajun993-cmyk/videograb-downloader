/* VideoGrab IDM - Background Service Worker (MV3) */

const NATIVE_HOST_NAME = 'com.videograb.idm.host';
const MAX_ITEMS_PER_TAB = 120;
const MAX_TASKS = 60;

const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|flv|f4v|avi|wmv|ts|m4s|m3u8|mpd|mp3|m4a|aac|ogg|opus|flac)(\?.*)?$/i;
const STREAM_EXT_RE = /\.(m3u8|mpd|ism\/manifest)(\?.*)?$/i;
const SEGMENT_EXT_RE = /\.(ts|m4s|cmfv|cmfa|m4f)(\?.*)?$/i;
const IGNORE_EXT_RE = /\.(js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map|json|vtt|srt)(\?.*)?$/i;

const VIDEO_MIME_RE = /^(video\/|audio\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml|vnd\.ms-sstr\+xml|x-flv))/i;
const MEDIA_KEYWORDS_RE = /(m3u8|manifest\.mpd|videoplayback|playurl|master\.txt|playlist\.m3u8|chunklist|media\.mp4|getvideo|vod\/|stream\/)/i;

const SUPPORTED_SITES_RE = /(bilibili\.com|b23\.tv|youtube\.com|youtu\.be|pornhub\.com|pinterest\.|douyin\.com|tiktok\.com|vimeo\.com|twitter\.com|x\.com|twitch\.tv|weibo\.com|ixigua\.com|acfun\.cn|dailymotion\.com|nicovideo\.jp|xiaohongshu\.com|kuaishou\.com)/i;

const DEFAULT_SETTINGS = {
  pluginEnabled: false,      // Default OFF! User opens popup and manually toggles ON
  showFloatingBar: true,
  minSizeKB: 100,
  ignoreSegments: true,
  preferNativeForStream: true,
  downloadDir: '',
  defaultQuality: 'best',
  cookiesBrowser: '' // e.g. 'chrome' or ''
};

// Track pages whose background pre-parsing has already completed (for instant 0.0s download & UI badge)
const prewarmReadyUrls = new Map(); // normalized pageUrl -> { ts, resHeight, title }

// In-memory state backed by chrome.storage.session
let tabMediaMap = {};     // tabId -> Array<MediaItem>
let tabMetaMap = {};      // tabId -> { videoTitle, duration, width, height, updatedAt }
let nativeTasks = {};     // taskId -> TaskState (includes both native & browser downloads)
let nativeStatus = {
  connected: false,
  lastCheck: 0,
  ytDlp: false,
  ytDlpVersion: '',
  ffmpeg: false,
  downloadDir: '',
  error: ''
};
let settings = { ...DEFAULT_SETTINGS };
let nativePort = null;
let pendingProbes = new Map(); // requestId -> { resolve, reject, timer }
const backgroundBookmarkTabs = new Set();

// Track active chrome.downloads tasks for live size/speed/ETA polling
let browserSpeedTracker = new Map(); // downloadId -> { bytes, ts }
let browserPollTimer = null;

// ---------- Initialization ----------

async function hydrateState() {
  try {
    const [localData, sessionData] = await Promise.all([
      chrome.storage.local.get(['vg_settings', 'vg_nativeTasks']),
      chrome.storage.session.get(['vg_tabMediaMap', 'vg_tabMetaMap', 'vg_nativeTasks', 'vg_nativeStatus'])
    ]);
    if (localData.vg_settings) {
      settings = { ...DEFAULT_SETTINGS, ...localData.vg_settings };
    }
    if (sessionData.vg_tabMediaMap) {
      tabMediaMap = sessionData.vg_tabMediaMap;
    }
    if (sessionData.vg_tabMetaMap) {
      tabMetaMap = sessionData.vg_tabMetaMap;
    }
    // Load tasks from persistent chrome.storage.local FIRST (survives reload/crash/restart!),
    // then overlay any fresher entries from session storage.
    const persisted = (localData.vg_nativeTasks && typeof localData.vg_nativeTasks === 'object') ? localData.vg_nativeTasks : {};
    const sessTasks = (sessionData.vg_nativeTasks && typeof sessionData.vg_nativeTasks === 'object') ? sessionData.vg_nativeTasks : {};
    nativeTasks = { ...persisted, ...sessTasks };

    // On a fresh Service Worker startup / extension reload, any task that was previously 'downloading'/'queued'/'merging'
    // has no live in-memory worker attached anymore (unless it's an active chrome.downloads item).
    // Mark interrupted tasks cleanly as 'interrupted' so the user can immediately click「继续/重试」to resume from the exact breakpoint!
    let changed = false;
    for (const t of Object.values(nativeTasks)) {
      if (!t || typeof t !== 'object') continue;
      if (['queued', 'downloading', 'merging'].includes(t.status)) {
        if (t.engine === 'browser' && t.downloadId != null) continue; // browser poll will reconcile
        t.status = 'interrupted';
        t.speed = '';
        t.eta = '';
        t.error = t.downloadedBytes > 0
          ? `任务因重载或闪退中断（已落盘 ${formatBytes(t.downloadedBytes)}），点「继续」从断点续传`
          : '任务因扩展重载或闪退中断，点「重试」重新下载';
        t.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) {
      chrome.storage.local.set({ vg_nativeTasks: nativeTasks }).catch(() => {});
    }

    if (sessionData.vg_nativeStatus) {
      nativeStatus = { ...nativeStatus, ...sessionData.vg_nativeStatus };
    }
    updateGlobalBadgeForPowerState();
  } catch (err) {
    console.warn('[VideoGrab] hydrateState failed:', err);
  }
}

let saveSessionTimer = null;
function scheduleSaveSession() {
  if (saveSessionTimer) return;
  saveSessionTimer = setTimeout(() => {
    saveSessionTimer = null;
    // Persist download tasks durably in chrome.storage.local so reload/crash/browser restart NEVER wipes history!
    chrome.storage.local.set({
      vg_nativeTasks: nativeTasks
    }).catch(() => {});
    chrome.storage.session.set({
      vg_tabMediaMap: tabMediaMap,
      vg_tabMetaMap: tabMetaMap,
      vg_nativeTasks: nativeTasks,
      vg_nativeStatus: nativeStatus
    }).catch(() => {});
  }, 250);
}

const initialState = hydrateState();

chrome.runtime.onInstalled.addListener(() => {
  initialState.then(() => {
    chrome.storage.local.set({ vg_settings: settings });
  });
});

// ---------- Helpers ----------

function safeUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function getHeaderValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name && h.name.toLowerCase() === target) {
      return h.value || '';
    }
  }
  return '';
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}分${String(rem).padStart(2, '0')}秒`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}小时${rm}分`;
}

function guessExtFromUrlOrMime(url, mime) {
  const m = (mime || '').toLowerCase().split(';')[0].trim();
  if (m === 'application/vnd.apple.mpegurl' || m === 'application/x-mpegurl') return 'm3u8';
  if (m === 'application/dash+xml') return 'mpd';
  if (m === 'video/mp4') return 'mp4';
  if (m === 'video/webm') return 'webm';
  if (m === 'video/x-flv') return 'flv';
  if (m === 'video/quicktime') return 'mov';
  if (m === 'video/mp2t') return 'ts';
  if (m === 'audio/mpeg') return 'mp3';
  if (m === 'audio/mp4') return 'm4a';
  if (m === 'audio/webm') return 'webm';
  if (m === 'audio/ogg') return 'ogg';
  if (m === 'audio/aac') return 'aac';

  const u = safeUrl(url);
  if (u) {
    const extMatch = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (extMatch) return extMatch[1].toLowerCase();
  }
  if (/m3u8/i.test(url)) return 'm3u8';
  if (/\.mpd/i.test(url)) return 'mpd';
  return 'mp4';
}

function isBilibiliCdnUrl(url) {
  return /(?:bilivideo\.com|bilivideo\.cn|akamaized\.net|szbdyd\.com|edge\.mountaintoys\.cn|upgcxcode|mirrorcos|mirrorali|mirrorhw|mirrorbd)/i.test(url || '');
}

function isBilibiliAudioM4sUrl(url) {
  // Bilibili DASH audio track IDs are 30216 / 30232 / 30280 / 30250 (Dolby) / 30251 (Hi-Res)
  // NOTE: Bilibili serves audio from diverse PCDN domains (e.g. edge.mountaintoys.cn, xy*.mcdn.bilivideo.cn, upos-sz-*)!
  // Match ANY .m4s URL carrying Bilibili's `-302xx.m4s` track ID or `upgcxcode/...-302xx.m4s`!
  return /(?:[-_]302\d{2}\.m4s(?:\?|$))/i.test(url || '') ||
    (isBilibiliCdnUrl(url) && /[-_](?:302\d{2}|30250|30251)\./i.test(url || ''));
}

function isSplitDashSiteUrl(url) {
  return /(?:bilibili\.com\/(?:video|bangumi|cheese)|b23\.tv|youtube\.com\/watch|youtu\.be\/)/i.test(url || '');
}

function isBilibiliVideoM4sUrl(url) {
  return (isBilibiliCdnUrl(url) || /\/upgcxcode\//i.test(url || '')) &&
    /\.m4s(?:\?|$)/i.test(url || '') &&
    !isBilibiliAudioM4sUrl(url);
}

function classifyMediaType(url, mime, ext) {
  const lowerExt = (ext || '').toLowerCase();
  const lowerMime = (mime || '').toLowerCase();
  if (lowerExt === 'm3u8' || lowerMime.includes('mpegurl')) return 'hls';
  if (lowerExt === 'mpd' || lowerMime.includes('dash+xml')) return 'dash';
  if (lowerExt === 'flv' || lowerExt === 'f4v' || lowerMime.includes('x-flv')) return 'flv';
  if (
    lowerMime.startsWith('audio/') ||
    ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac'].includes(lowerExt) ||
    isBilibiliAudioM4sUrl(url) ||
    (/[?&]mime=audio/i.test(url || ''))
  ) {
    return 'audio';
  }
  return 'video';
}

function getFormatAndDecoderInfo(item) {
  const ext = (item.ext || 'mp4').toLowerCase();
  const kind = item.kind || 'video';
  if (item.pngWrapped) {
    return {
      encapsulation: 'PNG 加密流',
      decoderPlan: '16线程解包 · 直出 MP4'
    };
  }
  if (item.encapsulation) {
    return {
      encapsulation: item.encapsulation,
      decoderPlan: item.decoderPlan || '智能高速解码'
    };
  }
  if (kind === 'hls') {
    return {
      encapsulation: item.disguised ? 'HLS 伪装流' : 'HLS 流媒体',
      decoderPlan: (nativeStatus.connected && nativeStatus.ytDlp) ? '16线程并发 · 无损封装 MP4' : '16线程内置极速合并'
    };
  }
  if (kind === 'dash') {
    return {
      encapsulation: 'DASH 流媒体',
      decoderPlan: '16线程音画合并 MP4'
    };
  }
  if (kind === 'flv') {
    return {
      encapsulation: 'HTTP-FLV',
      decoderPlan: (nativeStatus.connected && nativeStatus.ffmpeg) ? '无损转封装 MP4' : '高速直下'
    };
  }
  if (kind === 'mse') {
    return {
      encapsulation: 'MSE 流缓存',
      decoderPlan: '提取播放器缓冲'
    };
  }
  if (kind === 'audio') {
    return {
      encapsulation: `音频 ${ext.toUpperCase()}`,
      decoderPlan: '独立音轨'
    };
  }
  if (['webm', 'mkv', 'mov', 'ts', 'm4s', 'avi'].includes(ext)) {
    const isSplitVideo = Boolean(item.pairedAudioUrl) || isBilibiliVideoM4sUrl(item.url);
    return {
      encapsulation: isSplitVideo ? 'DASH 音画分离' : ext.toUpperCase(),
      decoderPlan: isSplitVideo
        ? ((nativeStatus.connected && (nativeStatus.ffmpeg || nativeStatus.ytDlp)) ? '音画双轨自动合并 MP4' : '需本地引擎合并音轨')
        : ((nativeStatus.connected && nativeStatus.ffmpeg) ? '无损转封装 MP4' : '多线程直下')
    };
  }
  return {
    encapsulation: 'MP4 直链',
    decoderPlan: item.pairedAudioUrl
      ? '音画双轨合并 MP4'
      : (nativeStatus.connected ? '12线程 IDM 极速下载' : '高速直链 MP4')
  };
}

function cleanVideoTitle(rawTitle) {
  let t = String(rawTitle || '').trim();
  if (!t) return '';
  // Strip common site suffixes from document.title so filenames match the actual video title
  const suffixPatterns = [
    /\s*[_|-]\s*哔哩哔哩.*$/i,
    /\s*[_|-]\s*bilibili.*$/i,
    /\s*-\s*YouTube$/i,
    /\s*-\s*抖音.*$/i,
    /\s*\|\s*TikTok$/i,
    /\s*-\s*西瓜视频.*$/i,
    /\s*-\s*腾讯视频.*$/i,
    /\s*-\s*爱奇艺.*$/i,
    /\s*-\s*优酷.*$/i,
    /\s*-\s*微博视频.*$/i,
    /\s*on Vimeo$/i,
    /\s*\/\s*X$/i
  ];
  for (const re of suffixPatterns) {
    t = t.replace(re, '').trim();
  }
  return t;
}

function sanitizeFilename(name) {
  return String(name || 'video')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim() || 'video';
}

function ensureMp4Filename(name, forceExt = 'mp4') {
  const safeExt = (forceExt || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
  const cleaned = sanitizeFilename(name)
    .replace(/\.(mp4|m4v|webm|mov|mkv|flv|avi|wmv|ts|m4s|m3u8|mpd|bin|dat|tmp|part)$/i, '')
    .trim();
  const base = (cleaned || 'video').slice(0, 100).replace(/\.+$/g, '').trim() || 'video';
  return `${base}.${safeExt}`;
}

function buildTitleFilename(title, ext, fallbackUrl, contentDisposition) {
  const cleanTitle = sanitizeFilename(cleanVideoTitle(title));
  const rawExt = (ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
  // Force video downloads to .mp4 (preserve audio extensions for audio-only items)
  const isAudioExt = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wav'].includes(rawExt);
  const safeExt = isAudioExt ? rawExt : 'mp4';

  // Prefer the video's title on the webpage over cryptic CDN filenames
  if (cleanTitle && cleanTitle !== 'video' && !/^(index|playlist|master|video|media|watch|home|untitled)$/i.test(cleanTitle)) {
    return ensureMp4Filename(cleanTitle, safeExt);
  }

  if (contentDisposition) {
    const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match) {
      try {
        return ensureMp4Filename(decodeURIComponent(utf8Match[1]), safeExt);
      } catch {}
    }
    const plainMatch = contentDisposition.match(/filename="?([^";]+)"?/i);
    if (plainMatch) {
      return ensureMp4Filename(plainMatch[1], safeExt);
    }
  }

  const u = safeUrl(fallbackUrl);
  if (u) {
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    if (seg && seg.length > 2 && seg.length < 100) {
      const cleaned = sanitizeFilename(decodeURIComponentSafe(seg));
      if (cleaned) {
        return ensureMp4Filename(cleaned, safeExt);
      }
    }
  }

  return `video.${safeExt}`;
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function normalizeUrlForDedup(rawUrl) {
  const u = safeUrl(rawUrl);
  if (!u) return rawUrl;
  const stripKeys = ['range', 'bytestart', 'byteend', 'rbuf', 'rn', 'r', '_t', 't', 'ts_nonce'];
  for (const k of stripKeys) {
    u.searchParams.delete(k);
  }
  return u.toString();
}

function parseContentRangeTotal(contentRange) {
  if (!contentRange) return 0;
  const m = contentRange.match(/\/(\d+)$/);
  return m ? parseInt(m[1], 10) || 0 : 0;
}

function isMediaCandidate(url, mime, size, extra = {}) {
  if (!url || !/^https?:\/\//i.test(url)) return false;

  const isStream = STREAM_EXT_RE.test(url) || /mpegurl|dash\+xml|vnd\.ms-sstr\+xml/i.test(mime);
  if (isStream) return true;

  if (IGNORE_EXT_RE.test(url.split('?')[0]) && !VIDEO_MIME_RE.test(mime)) return false;

  const isSegment = SEGMENT_EXT_RE.test(url.split('?')[0]) || /video\/mp2t/i.test(mime);
  // IMPORTANT: Bilibili & YouTube DASH serve full-track audio as `.m4s` (~1–6 MB) with Content-Range;
  // NEVER drop audio tracks (302xx.m4s / audio/* / mime=audio) even when ignoreSegments is enabled!
  const isTrackAudio = /audio\//i.test(mime) || isBilibiliAudioM4sUrl(url) || /[?&]mime=audio/i.test(url);
  const isFullBiliDashTrack = (isBilibiliVideoM4sUrl(url) || isBilibiliAudioM4sUrl(url)) && (extra.hasContentRange || size >= 100 * 1024);
  if (isSegment && !isTrackAudio && !isFullBiliDashTrack && settings.ignoreSegments && size < 8 * 1024 * 1024) {
    return false;
  }

  const mimeMatch = VIDEO_MIME_RE.test(mime);
  const extMatch = VIDEO_EXT_RE.test(url);
  const keywordMatch = MEDIA_KEYWORDS_RE.test(url);
  const isMediaResource = extra.resourceType === 'media';
  const isOctetVideo = (mime === 'application/octet-stream' || mime === 'binary/octet-stream' || mime === '') &&
    ((extra.hasContentRange && size >= 512 * 1024) || (isMediaResource && size >= 200 * 1024) || (size >= 2 * 1024 * 1024 && !/\.(zip|rar|7z|exe|msi|dmg|pdf|apk|iso|tar|gz)(\?|$)/i.test(url)));

  if (!mimeMatch && !extMatch && !keywordMatch && !isMediaResource && !isOctetVideo) return false;

  const minBytes = (settings.minSizeKB || 0) * 1024;
  if (!isStream && size > 0 && size < minBytes) {
    return false;
  }

  return true;
}

function updateBadge(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  if (!settings.pluginEnabled) {
    chrome.action.setBadgeText({ tabId, text: 'OFF' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#475569' }).catch(() => {});
    return;
  }
  const list = tabMediaMap[tabId] || [];
  const count = list.length;
  chrome.action.setBadgeText({
    tabId,
    text: count > 0 ? String(count > 99 ? '99+' : count) : ''
  }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({
    tabId,
    color: count > 0 ? '#2563EB' : '#64748B'
  }).catch(() => {});
}

function updateGlobalBadgeForPowerState() {
  if (!settings.pluginEnabled) {
    chrome.action.setBadgeText({ text: 'OFF' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#475569' }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }
  chrome.tabs.query({}).then((tabs) => {
    for (const t of tabs) {
      if (t.id != null) updateBadge(t.id);
    }
  }).catch(() => {});
}

function getSortedTasks() {
  return Object.values(nativeTasks).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function notifyTabMediaUpdated(tabId) {
  const list = tabMediaMap[tabId] || [];
  updateBadge(tabId);
  chrome.tabs.sendMessage(tabId, {
    type: 'VG_MEDIA_UPDATED',
    items: list,
    nativeConnected: nativeStatus.connected
  }).catch(() => {});
  broadcastToExtensionViews({
    type: 'VG_TAB_MEDIA_CHANGED',
    tabId,
    items: list
  });
}

function notifyTaskFinished(task) {
  if (!task || task._notified) return;
  task._notified = true;
  const isOk = task.status === 'completed';
  const isErr = task.status === 'error';
  if (!isOk && !isErr) return;

  const titleStr = (task.title || '视频').slice(0, 60);
  const sizeStr = task.sizeText ? ` (${task.sizeText})` : '';
  const toastMsg = isOk
    ? `✅ 下载完成：${titleStr}.mp4${sizeStr}`
    : `❌ 下载失败：${titleStr} · ${task.error || '未知错误'}`;

  // 1. Broadcast completion banner to the active tab so the user immediately sees it on the webpage!
  chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((tabs) => {
    for (const tb of tabs || []) {
      if (tb.id != null) {
        chrome.tabs.sendMessage(tb.id, {
          type: 'VG_TASK_FINISHED_TOAST',
          ok: isOk,
          title: titleStr,
          sizeText: task.sizeText || '',
          filepath: task.filepath || '',
          downloadId: task.downloadId,
          message: toastMsg
        }).catch(() => {});
      }
    }
  }).catch(() => {});

  // 2. Chrome native desktop notification
  if (chrome.notifications) {
    chrome.notifications.create(`vg_done_${task.taskId}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: isOk ? 'VideoGrab · 下载完成' : 'VideoGrab · 下载失败',
      message: isOk ? `${titleStr}.mp4${sizeStr}\n已保存到下载目录` : `${titleStr}\n${task.error || '请重试'}`,
      priority: 1
    }, () => { void chrome.runtime.lastError; });
  }
}

function broadcastTaskUpdate(task) {
  if (task && (task.status === 'completed' || task.status === 'error') && !task._notified) {
    notifyTaskFinished(task);
  }
  broadcastToExtensionViews({
    type: 'VG_TASK_UPDATED',
    task,
    tasks: getSortedTasks()
  });
}

function broadcastToExtensionViews(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

const AD_URL_RE = /(?:^|[/?&._-])(ad|ads|adv|advert|preroll|midroll|postroll|banner|promo|sponsor|commercial|doubleclick|googlesyndication|adservice|adsystem|adserver|vast|vpaid|guanggao|tiepian|gg|tuiguang)(?:[/?&._=-]|$)/i;
const PREVIEW_URL_RE = /(?:^|[/?&._-])(preview|thumb|thumbnail|poster|teaser|trailer|sample|gif|hover|mini)(?:[/?&._=-]|$)/i;

const inspectedHlsUrls = new Set();

function detectAdSignals(url, kind, sizeBytes, durationSec, tabMeta) {
  const reasons = [];
  let isAd = false;

  if (AD_URL_RE.test(url)) {
    isAd = true;
    reasons.push('广告域名/路径');
  } else if (PREVIEW_URL_RE.test(url)) {
    isAd = true;
    reasons.push('预览/封面短片');
  }

  // If the page's main player is clearly playing a long video (> 2 min)
  const mainDur = tabMeta?.duration || 0;
  const mainSrc = tabMeta?.activeVideoSrc || '';
  const mainIsBlob = mainSrc.startsWith('blob:');

  if (kind === 'video') {
    // 1. If the main player is a blob: MSE stream (HLS/DASH) and we see a small direct MP4 (< 8MB), it is almost certainly an inline ad or animated banner!
    if (mainIsBlob && sizeBytes > 0 && sizeBytes < 8 * 1024 * 1024) {
      isAd = true;
      reasons.push('主视频为流媒体，该小文件疑似贴片/横幅广告');
    }

    // 2. Bitrate sanity check: if item claims/has its own duration, or compare against main player
    if (durationSec > 0 && sizeBytes > 0) {
      const kbps = (sizeBytes * 8) / 1000 / durationSec;
      if (durationSec >= 120 && kbps < 45) {
        // Impossible for a 2+ min real video to be < 45 kbps (e.g. 21 min @ 1MB = 6 kbps!)
        isAd = true;
        reasons.push('体积与时长严重不符');
      }
    } else if (mainDur >= 180 && sizeBytes > 0 && sizeBytes < 5 * 1024 * 1024 && url !== mainSrc) {
      // Main video is 3+ min, this direct MP4 is < 5MB and not the main video's src
      isAd = true;
      reasons.push('体积过小（主视频较长），疑似广告');
    }

    // 3. Very short video (< 35s) when main video is much longer (> 3 min)
    if (durationSec > 0 && durationSec <= 35 && mainDur >= 180 && url !== mainSrc) {
      isAd = true;
      reasons.push('时长过短，疑似贴片广告');
    }
  } else if (kind === 'hls') {
    // If HLS itself has a parsed duration <= 35s while main video is >= 3 min
    if (durationSec > 0 && durationSec <= 35 && mainDur >= 180) {
      isAd = true;
      reasons.push('短流媒体，疑似贴片广告');
    }
  }

  return { isAd, adReason: reasons[0] || '' };
}

function scoreMediaForMainVideo(item, tabMeta) {
  let score = 0;
  const mainDur = tabMeta?.duration || 0;
  const mainSrc = tabMeta?.activeVideoSrc || '';
  const mainIsBlob = mainSrc.startsWith('blob:');

  if (item.isAd) score -= 500;
  if (item.kind === 'audio') score -= 200;

  // Exact src match with active <video>
  if (mainSrc && !mainIsBlob && item.url === mainSrc) {
    score += 400;
  }

  // When active <video> uses blob: (MSE), HLS/DASH streams are the real main video!
  if (mainIsBlob && (item.kind === 'hls' || item.kind === 'dash')) {
    score += 240;
  }

  // Duration closeness to active <video> player
  if (mainDur > 0 && item.duration > 0) {
    const diff = Math.abs(item.duration - mainDur);
    const ratio = diff / Math.max(mainDur, 1);
    if (ratio <= 0.08 || diff <= 5) {
      score += 320; // Spot-on duration match!
    } else if (ratio <= 0.25) {
      score += 140;
    } else if (item.duration < mainDur * 0.2) {
      score -= 180;
    }
  }

  // Real or estimated size bonus (larger = higher resolution / more likely main feature!)
  // Use continuous log-scale bonus so a 172 MB 4K video track ALWAYS outranks a 22 MB track!
  const effectiveSize = item.size || item.estimatedSize || 0;
  if (effectiveSize >= 100 * 1024 * 1024) score += 260;
  else if (effectiveSize >= 40 * 1024 * 1024) score += 210;
  else if (effectiveSize >= 20 * 1024 * 1024) score += 160;
  else if (effectiveSize >= 5 * 1024 * 1024) score += 90;
  else if (effectiveSize > 0 && effectiveSize < 2 * 1024 * 1024 && item.kind === 'video') score -= 90;
  if (effectiveSize > 0 && item.kind !== 'audio') {
    score += Math.min(80, Math.round(Math.log2(effectiveSize / (1024 * 1024) + 1) * 10));
  }

  // Height / resolution bonus (e.g. 2160p > 1080p > 720p)
  if (item.height >= 2160) score += 80;
  else if (item.height >= 1080) score += 50;
  else if (item.height >= 720) score += 25;

  // HLS segment count bonus (a 21-min HLS has dozens/hundreds of segments)
  if (item.segmentCount >= 10) score += 120;
  else if (item.segmentCount > 0 && item.segmentCount <= 3) score -= 80;

  return score;
}

function recomputeAndSortTabMedia(tabId) {
  const list = tabMediaMap[tabId];
  if (!Array.isArray(list) || list.length === 0) return false;
  const tabMeta = tabMetaMap[tabId] || {};

  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const effectiveSize = it.size || it.estimatedSize || 0;
    const { isAd, adReason } = detectAdSignals(it.url, it.kind, effectiveSize, it.duration || 0, tabMeta);
    const updated = { ...it, isAd, adReason };
    updated.mainScore = scoreMediaForMainVideo(updated, tabMeta);
    list[i] = updated;
  }

  list.sort((a, b) => (b.mainScore || 0) - (a.mainScore || 0) || (b.lastSeen || 0) - (a.lastSeen || 0));

  // Mark the highest-scoring non-ad video/hls/dash/flv item as recommended main feature
  // Also auto-pair split video+audio streams (common on Bilibili / YouTube / modern MSE sites)
  const bestAudio = list
    .filter((x) => x.kind === 'audio' && !x.isAd && (x.size || 0) > 20 * 1024)
    .sort((a, b) => (b.size || 0) - (a.size || 0))[0] || null;

  let markedMain = false;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const isMain = !markedMain && !it.isAd && it.kind !== 'audio' && (it.mainScore || 0) > 0;
    it.isMainCandidate = isMain;
    if (isMain) markedMain = true;

    // Pair split audio stream when we detect separate m4s/mp4/webm video + audio tracks from same host/session
    // (Never require activeVideoSrc === 'blob:' because blob src may not be synced yet when Bilibili DASH m4s arrives!)
    const isLikelySplitTrack =
      it.ext === 'm4s' ||
      isBilibiliVideoM4sUrl(it.url) ||
      isSplitDashSiteUrl(it.pageUrl || '') ||
      (tabMeta.activeVideoSrc || '').startsWith('blob:');
    if (bestAudio && it.kind === 'video' && !it.isAd && isLikelySplitTrack) {
      it.pairedAudioUrl = bestAudio.url;
    } else {
      it.pairedAudioUrl = '';
    }
    const fmtInfo = getFormatAndDecoderInfo({ ...it, encapsulation: '' });
    it.encapsulation = fmtInfo.encapsulation;
    it.decoderPlan = fmtInfo.decoderPlan;
  }

  return true;
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_CHUNK_ROUD = 0x726f5564; // 'roUd'

function isPngWrappedBuffer(buf) {
  if (!buf || buf.byteLength < PNG_SIG.length) return false;
  const u8 = new Uint8Array(buf, 0, PNG_SIG.length);
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (u8[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

async function unwrapPngWrappedBuffer(buf) {
  if (!isPngWrappedBuffer(buf)) return { unwrapped: false, buffer: buf };
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let pos = PNG_SIG.length;
  while (pos + 8 <= buf.byteLength) {
    const len = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    const dataStart = pos + 8;
    if (dataStart + len > buf.byteLength) break;
    if (type === PNG_CHUNK_ROUD && len > 1) {
      const flags = u8[dataStart];
      const raw = u8.subarray(dataStart + 1, dataStart + len).slice().buffer;
      if (flags & 1) {
        const ds = new DecompressionStream('deflate');
        const stream = new Response(raw).body.pipeThrough(ds);
        return { unwrapped: true, buffer: await new Response(stream).arrayBuffer() };
      }
      return { unwrapped: true, buffer: raw };
    }
    pos = dataStart + len + 4;
  }
  return { unwrapped: false, buffer: buf };
}

function inspectInlineHlsMetadata(tabId, itemId, text) {
  try {
    const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let totalDuration = 0;
    let segCount = 0;
    for (const line of lines) {
      if (line.startsWith('#EXTINF:')) {
        const d = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
        if (Number.isFinite(d) && d > 0) totalDuration += d;
      } else if (!line.startsWith('#')) {
        segCount++;
      }
    }
    const list = tabMediaMap[tabId];
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === itemId);
    if (idx < 0) return;
    list[idx] = {
      ...list[idx],
      duration: Math.round(totalDuration) || list[idx].duration || 0,
      segmentCount: segCount || list[idx].segmentCount || 0
    };
    recomputeAndSortTabMedia(tabId);
    scheduleSaveSession();
    notifyTabMediaUpdated(tabId);
  } catch {}
}

async function inspectHlsMetadata(tabId, itemId, playlistUrl, refererUrl = '') {
  if (!playlistUrl || inspectedHlsUrls.has(playlistUrl)) return;
  inspectedHlsUrls.add(playlistUrl);
  if (inspectedHlsUrls.size > 500) inspectedHlsUrls.clear();

  try {
    if (refererUrl) {
      await ensureRefererRuleForHost(playlistUrl, refererUrl);
    }
    let targetUrl = playlistUrl;
    let bandwidth = 0;
    let resolutionW = 0;
    let resolutionH = 0;
    let segments = [];
    let totalDuration = 0;
    let detectedPngWrapped = false;

    for (let depth = 0; depth < 3; depth++) {
      const resp = await fetch(targetUrl, { credentials: 'include' });
      if (!resp.ok) return;
      const rawBuf = await resp.arrayBuffer();
      const un = await unwrapPngWrappedBuffer(rawBuf);
      if (un.unwrapped) detectedPngWrapped = true;
      const text = new TextDecoder('utf-8', { fatal: false }).decode(un.buffer);
      if (!text.includes('#EXTM3U')) return;

      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const variants = [];
      segments = [];
      totalDuration = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
          const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
          const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
          const next = lines[i + 1];
          if (next && !next.startsWith('#')) {
            variants.push({
              url: new URL(next, targetUrl).toString(),
              bandwidth: bwMatch ? parseInt(bwMatch[1], 10) : 0,
              w: resMatch ? parseInt(resMatch[1], 10) : 0,
              h: resMatch ? parseInt(resMatch[2], 10) : 0
            });
            i++;
          }
        } else if (line.startsWith('#EXTINF:')) {
          const durVal = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
          if (Number.isFinite(durVal) && durVal > 0) totalDuration += durVal;
        } else if (!line.startsWith('#')) {
          try {
            segments.push(new URL(line, targetUrl).toString());
          } catch {}
        }
      }

      if (variants.length > 0 && segments.length === 0) {
        variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        targetUrl = variants[0].url;
        bandwidth = variants[0].bandwidth || bandwidth;
        resolutionW = variants[0].w || resolutionW;
        resolutionH = variants[0].h || resolutionH;
      } else {
        break;
      }
    }

    if (segments.length === 0 && totalDuration <= 0) return;

    // Estimate real total video size!
    // Method A: Sample up to 3 segments with HEAD Content-Length (much more accurate than playlist text size!)
    let estimatedSize = 0;
    try {
      const sampleIndices = Array.from(new Set([
        0,
        Math.floor(segments.length / 2),
        Math.max(0, segments.length - 1)
      ])).slice(0, 3);
      let sampleBytes = 0;
      let sampleCount = 0;
      for (const idx of sampleIndices) {
        const segUrl = segments[idx];
        if (!segUrl) continue;
        const headResp = await fetch(segUrl, { method: 'HEAD', credentials: 'include' });
        const len = parseInt(headResp.headers.get('content-length') || '0', 10);
        if (len > 0) {
          sampleBytes += len;
          sampleCount++;
        }
      }
      if (sampleCount > 0) {
        estimatedSize = Math.round((sampleBytes / sampleCount) * segments.length);
      }
    } catch {}

    // Method B: Fallback to BANDWIDTH * duration / 8
    if (!estimatedSize && bandwidth > 0 && totalDuration > 0) {
      estimatedSize = Math.round((bandwidth * totalDuration) / 8);
    }

    const list = tabMediaMap[tabId];
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === itemId || x.url === playlistUrl);
    if (idx < 0) return;

    list[idx] = {
      ...list[idx],
      duration: Math.round(totalDuration) || list[idx].duration || 0,
      size: 0, // Never keep tiny m3u8 text file length as video size
      estimatedSize: estimatedSize || list[idx].estimatedSize || 0,
      segmentCount: segments.length,
      pngWrapped: list[idx].pngWrapped || detectedPngWrapped,
      width: resolutionW || list[idx].width || 0,
      height: resolutionH || list[idx].height || 0
    };

    recomputeAndSortTabMedia(tabId);
    scheduleSaveSession();
    notifyTabMediaUpdated(tabId);
  } catch {
    // Non-fatal: some servers reject background fetch without custom headers
  }
}

function parseIso8601Duration(str) {
  if (!str) return 0;
  const m = String(str).match(/PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?/i);
  if (!m) return 0;
  const h = parseFloat(m[1] || '0') || 0;
  const min = parseFloat(m[2] || '0') || 0;
  const s = parseFloat(m[3] || '0') || 0;
  return Math.round(h * 3600 + min * 60 + s);
}

async function inspectDashMetadata(tabId, itemId, mpdUrl, refererUrl = '') {
  if (!mpdUrl || inspectedHlsUrls.has(mpdUrl)) return;
  inspectedHlsUrls.add(mpdUrl);
  if (inspectedHlsUrls.size > 500) inspectedHlsUrls.clear();

  try {
    if (refererUrl) {
      await ensureRefererRuleForHost(mpdUrl, refererUrl);
    }
    const resp = await fetch(mpdUrl, { credentials: 'include' });
    if (!resp.ok) return;
    const xml = await resp.text();
    if (!/<MPD[\s>]/i.test(xml)) return;

    const durMatch = xml.match(/mediaPresentationDuration="([^"]+)"/i);
    const totalDuration = durMatch ? parseIso8601Duration(durMatch[1]) : 0;

    let maxVideoBw = 0;
    let maxAudioBw = 0;
    let maxW = 0;
    let maxH = 0;
    const repRe = /<Representation\b([^>]+)>/gi;
    let rm;
    while ((rm = repRe.exec(xml)) !== null) {
      const attrs = rm[1];
      const bw = parseInt((attrs.match(/bandwidth="(\d+)"/i) || [])[1] || '0', 10);
      const w = parseInt((attrs.match(/width="(\d+)"/i) || [])[1] || '0', 10);
      const h = parseInt((attrs.match(/height="(\d+)"/i) || [])[1] || '0', 10);
      const mimeType = ((attrs.match(/mimeType="([^"]+)"/i) || [])[1] || '').toLowerCase();
      if (mimeType.startsWith('audio/') || (!w && !h && bw > 0 && bw < 320000)) {
        if (bw > maxAudioBw) maxAudioBw = bw;
      } else {
        if (bw > maxVideoBw) maxVideoBw = bw;
        if (h > maxH) { maxH = h; maxW = w; }
      }
    }

    const totalBw = maxVideoBw + maxAudioBw;
    const estimatedSize = (totalBw > 0 && totalDuration > 0) ? Math.round((totalBw * totalDuration) / 8) : 0;

    const list = tabMediaMap[tabId];
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === itemId || x.url === mpdUrl);
    if (idx < 0) return;

    list[idx] = {
      ...list[idx],
      duration: totalDuration || list[idx].duration || 0,
      size: 0,
      estimatedSize: estimatedSize || list[idx].estimatedSize || 0,
      width: maxW || list[idx].width || 0,
      height: maxH || list[idx].height || 0
    };

    recomputeAndSortTabMedia(tabId);
    scheduleSaveSession();
    notifyTabMediaUpdated(tabId);
  } catch {}
}

async function addMediaItem(tabId, item) {
  if (typeof tabId !== 'number' || tabId < 0) return;

  let tabInfo = null;
  try {
    tabInfo = await chrome.tabs.get(tabId);
  } catch {
    return;
  }

  const pageMeta = tabMetaMap[tabId] || {};
  const bestTitle = cleanVideoTitle(item.videoTitle || pageMeta.videoTitle || '');
  const list = tabMediaMap[tabId] || [];
  const dedupKey = normalizeUrlForDedup(item.url);

  const ext = item.ext || guessExtFromUrlOrMime(item.url, item.mime);
  const kind = item.kind || classifyMediaType(item.url, item.mime, ext);
  // CRITICAL: For HLS/DASH manifests, HTTP Content-Length is just the tiny text playlist (e.g. 5 KB), NEVER the video size!
  const cleanSize = (kind === 'hls' || kind === 'dash') ? 0 : (item.size || 0);

  let targetItemId = null;
  const existingIdx = list.findIndex((x) => x.dedupKey === dedupKey);
  if (existingIdx >= 0) {
    const prev = list[existingIdx];
    targetItemId = prev.id;
    const updatedTitle = bestTitle || prev.videoTitle || cleanVideoTitle(tabInfo.title || '');
    const updatedFilename = updatedTitle
      ? buildTitleFilename(updatedTitle, prev.ext || ext, item.url, item.contentDisposition)
      : prev.filename;
    const merged = {
      ...prev,
      filename: updatedFilename,
      videoTitle: bestTitle || prev.videoTitle || '',
      pageTitle: updatedTitle || prev.pageTitle,
      size: (kind === 'hls' || kind === 'dash') ? 0 : Math.max(prev.size || 0, cleanSize),
      mime: item.mime || prev.mime,
      width: item.width || prev.width || 0,
      height: item.height || prev.height || 0,
      duration: item.duration || prev.duration || 0,
      disguised: prev.disguised || Boolean(item.disguised),
      pngWrapped: prev.pngWrapped || Boolean(item.pngWrapped),
      inlineManifest: item.inlineManifest || prev.inlineManifest || '',
      encapsulation: item.encapsulation || prev.encapsulation || '',
      // CRITICAL: Keep the real iframe/network Referer & Origin! Never let a page-hook or top-page URL overwrite a real iframe Referer.
      referer: (prev.source === 'network' && prev.referer && prev.referer !== tabInfo.url)
        ? prev.referer
        : (item.referer || prev.referer || tabInfo.url || ''),
      origin: item.origin || prev.origin || '',
      lastSeen: Date.now()
    };
    const info = getFormatAndDecoderInfo(merged);
    merged.encapsulation = info.encapsulation;
    merged.decoderPlan = info.decoderPlan;
    list[existingIdx] = merged;
  } else {
    const filename = item.filename || buildTitleFilename(bestTitle || tabInfo.title, ext, item.url, item.contentDisposition);
    targetItemId = `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

    const record = {
      id: targetItemId,
      dedupKey,
      url: item.url,
      filename,
      videoTitle: bestTitle,
      ext,
      kind, // 'video' | 'hls' | 'dash' | 'flv' | 'audio' | 'mse'
      mime: item.mime || '',
      size: cleanSize,
      estimatedSize: item.estimatedSize || 0,
      segmentCount: item.segmentCount || 0,
      width: item.width || 0,
      height: item.height || 0,
      duration: item.duration || 0,
      source: item.source || 'network',
      disguised: Boolean(item.disguised),
      pngWrapped: Boolean(item.pngWrapped),
      inlineManifest: item.inlineManifest || '',
      encapsulation: item.encapsulation || '',
      decoderPlan: '',
      pairedAudioUrl: '',
      referer: item.referer || tabInfo.url || '',
      origin: item.origin || '',
      pageTitle: bestTitle || cleanVideoTitle(tabInfo.title || ''),
      pageUrl: tabInfo.url || '',
      isAd: false,
      adReason: '',
      isMainCandidate: false,
      mainScore: 0,
      firstSeen: Date.now(),
      lastSeen: Date.now()
    };
    const info = getFormatAndDecoderInfo(record);
    record.encapsulation = info.encapsulation;
    record.decoderPlan = info.decoderPlan;

    list.unshift(record);
    if (list.length > MAX_ITEMS_PER_TAB) {
      list.length = MAX_ITEMS_PER_TAB;
    }
  }

  tabMediaMap[tabId] = list;
  recomputeAndSortTabMedia(tabId);
  scheduleSaveSession();
  notifyTabMediaUpdated(tabId);

  // Asynchronously inspect real M3U8 or DASH MPD duration & estimated video size,
  // AND silently prewarm the page URL in Native Host so clicking Download starts instantly with 0.0s parse wait!
  if (tabInfo.url && settings.pluginEnabled) {
    maybePrewarmYoutubeUrl(tabInfo.url, tabId);
  }
  if (kind === 'hls' && targetItemId) {
    if (item.inlineManifest) {
      inspectInlineHlsMetadata(tabId, targetItemId, item.inlineManifest);
    } else {
      inspectHlsMetadata(tabId, targetItemId, item.url, item.referer || tabInfo.url || '');
    }
  } else if (kind === 'dash' && targetItemId) {
    inspectDashMetadata(tabId, targetItemId, item.url, item.referer || tabInfo.url || '');
  }
}

// ---------- WebRequest Media Sniffer ----------

const requestMetaCache = new Map(); // requestId -> { referer, initiator }

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (!settings.pluginEnabled) return;
    if (details.tabId < 0) return;
    const referer = getHeaderValue(details.requestHeaders, 'referer');
    const origin = getHeaderValue(details.requestHeaders, 'origin');
    const fallbackRef = details.documentUrl || (details.initiator && /^https?:\/\//i.test(details.initiator) ? details.initiator + '/' : '');
    requestMetaCache.set(details.requestId, {
      referer: referer || fallbackRef || '',
      origin: origin || (details.initiator && /^https?:\/\//i.test(details.initiator) ? details.initiator : ''),
      frameUrl: details.documentUrl || '',
      time: Date.now()
    });
    if (requestMetaCache.size > 1000) {
      const cutoff = Date.now() - 60000;
      for (const [k, v] of requestMetaCache.entries()) {
        if (v.time < cutoff) requestMetaCache.delete(k);
      }
    }
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!settings.pluginEnabled) return;
    if (details.tabId < 0) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;

    const mime = getHeaderValue(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
    const contentLength = parseInt(getHeaderValue(details.responseHeaders, 'content-length'), 10) || 0;
    const contentRange = getHeaderValue(details.responseHeaders, 'content-range');
    const contentDisposition = getHeaderValue(details.responseHeaders, 'content-disposition');
    const totalSize = parseContentRangeTotal(contentRange) || contentLength;

    const meta = requestMetaCache.get(details.requestId);
    requestMetaCache.delete(details.requestId);

    if (!isMediaCandidate(details.url, mime, totalSize, {
      resourceType: details.type,
      hasContentRange: Boolean(contentRange)
    })) return;

    const fallbackRef = details.documentUrl || (details.initiator && /^https?:\/\//i.test(details.initiator) ? details.initiator + '/' : '');
    addMediaItem(details.tabId, {
      url: details.url,
      mime,
      size: totalSize,
      contentDisposition,
      referer: meta?.referer || fallbackRef || '',
      origin: meta?.origin || (details.initiator && /^https?:\/\//i.test(details.initiator) ? details.initiator : ''),
      source: 'network'
    });
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders']
);

// Clean up tab media when navigating to a new page or closing tab
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabMediaMap[tabId]) delete tabMediaMap[tabId];
  if (tabMetaMap[tabId]) delete tabMetaMap[tabId];
  scheduleSaveSession();
});

const prewarmedYoutubeMap = new Map(); // cacheKey -> timestamp
async function maybePrewarmYoutubeUrl(pageUrl, tabId = null) {
  if (!settings.pluginEnabled) return;
  if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return;
  let cacheKey = '';
  let targetUrl = '';
  let needCookie = false;

  const ytM = String(pageUrl).match(/(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
  if (ytM) {
    cacheKey = `yt:${ytM[1]}`;
    targetUrl = `https://www.youtube.com/watch?v=${ytM[1]}`;
  } else {
    const biliM = String(pageUrl).match(/bilibili\.com\/(?:video\/(BV[A-Za-z0-9]{10}|av\d+)|bangumi\/play\/(ep\d+|ss\d+))/i);
    if (biliM) {
      const pM = String(pageUrl).match(/[?&]p=(\d+)/i);
      cacheKey = `bili:${biliM[1] || biliM[2]}${pM ? '_p' + pM[1] : ''}`;
      targetUrl = pageUrl;
      needCookie = true;
    } else if (SUPPORTED_SITES_RE.test(pageUrl)) {
      // Pre-parse ANY supported video site (Pinterest, Pornhub, X/Twitter, Douyin, TikTok, Vimeo, Weibo, etc.)
      // in the background the moment the page opens or a video is spotted -> 0.0s parse wait on click!
      const cleanU = pageUrl.split('#')[0];
      cacheKey = `gen:${cleanU}`;
      targetUrl = cleanU;
      needCookie = true;
    }
  }
  if (!cacheKey) return;

  const now = Date.now();
  const prev = prewarmedYoutubeMap.get(cacheKey) || 0;
  if (now - prev < 180000) return;
  prewarmedYoutubeMap.set(cacheKey, now);
  if (prewarmedYoutubeMap.size > 60) prewarmedYoutubeMap.clear();
  try {
    const port = connectNativeHost();
    if (!port) return;
    let cookieHeader = '';
    if (needCookie) {
      try {
        cookieHeader = await getCookieHeaderForUrl(targetUrl);
      } catch {}
    }
    port.postMessage({
      action: 'prewarm',
      url: targetUrl,
      tabId,
      cookieHeader,
      userAgent: navigator.userAgent || '',
      cookiesBrowser: settings.cookiesBrowser || ''
    });
  } catch {}
}

// Also prewarm when user switches back to an already-open supported video tab!
chrome.tabs.onActivated.addListener((activeInfo) => {
  if (!settings.pluginEnabled) return;
  try {
    chrome.tabs.get(activeInfo.tabId, (tab) => {
      if (chrome.runtime.lastError || !tab?.url) return;
      maybePrewarmYoutubeUrl(tab.url, activeInfo.tabId);
    });
  } catch {}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const urlNow = changeInfo.url || (changeInfo.status === 'complete' ? tab?.url : '');
  if (urlNow && settings.pluginEnabled) {
    maybePrewarmYoutubeUrl(urlNow, tabId);
  }
  if (changeInfo.status === 'loading' && changeInfo.url) {
    const prevList = tabMediaMap[tabId];
    if (prevList && prevList.length > 0) {
      const prevHost = safeUrl(prevList[0].pageUrl)?.href;
      if (prevHost && prevHost !== changeInfo.url) {
        tabMediaMap[tabId] = [];
        delete tabMetaMap[tabId];
        updateBadge(tabId);
        scheduleSaveSession();
      }
    }
  }
});

// ---------- Browser Download Tracking (Size / Speed / ETA / Reveal) ----------

function startBrowserDownloadPoller() {
  if (browserPollTimer) return;
  browserPollTimer = setInterval(pollActiveBrowserDownloads, 800);
}

function stopBrowserDownloadPollerIfIdle() {
  const hasActive = Object.values(nativeTasks).some(
    (t) => t.engine === 'browser' && ['queued', 'downloading'].includes(t.status)
  );
  if (!hasActive && browserPollTimer) {
    clearInterval(browserPollTimer);
    browserPollTimer = null;
  }
}

async function pollActiveBrowserDownloads() {
  const browserTasks = Object.values(nativeTasks).filter(
    (t) => t.engine === 'browser' && t.downloadId != null && ['queued', 'downloading'].includes(t.status)
  );
  if (browserTasks.length === 0) {
    stopBrowserDownloadPollerIfIdle();
    return;
  }

  for (const task of browserTasks) {
    try {
      const results = await chrome.downloads.search({ id: task.downloadId });
      const dl = results && results[0];
      if (!dl) continue;

      const now = Date.now();
      const prevSample = browserSpeedTracker.get(dl.id);
      let speedBps = 0;
      if (prevSample && now > prevSample.ts && dl.bytesReceived >= prevSample.bytes) {
        const dt = (now - prevSample.ts) / 1000;
        if (dt > 0.1) {
          speedBps = (dl.bytesReceived - prevSample.bytes) / dt;
        }
      }
      browserSpeedTracker.set(dl.id, { bytes: dl.bytesReceived, ts: now });

      const total = dl.totalBytes > 0 ? dl.totalBytes : (dl.fileSize > 0 ? dl.fileSize : (task.totalBytes || 0));
      const received = dl.bytesReceived || 0;
      const pct = total > 0 ? Math.min(100, (received / total) * 100) : task.percent || 0;

      let etaStr = '';
      if (dl.estimatedEndTime) {
        const remSec = (new Date(dl.estimatedEndTime).getTime() - now) / 1000;
        if (remSec > 0) etaStr = formatEta(remSec);
      } else if (total > received && speedBps > 0) {
        etaStr = formatEta((total - received) / speedBps);
      }

      const sizeText = total > 0
        ? `${formatBytes(received)} / ${formatBytes(total)}`
        : (received > 0 ? formatBytes(received) : task.sizeText || '');

      let nextStatus = task.status;
      if (dl.state === 'complete') nextStatus = 'completed';
      else if (dl.state === 'interrupted') nextStatus = dl.error === 'USER_CANCELED' ? 'cancelled' : 'error';
      else nextStatus = 'downloading';

      // Auto-rescue: if chrome.downloads failed (e.g. SERVER_FORBIDDEN / HTTP 403 because CDN requires `Range: bytes=0-` like Xinpianchang/AliCDN),
      // seamlessly hand the exact same task over to our Range-enabled downloader!
      if (nextStatus === 'error' && !task.rangeFallbackAttempted && /^https?:\/\//i.test(task.url || '')) {
        browserSpeedTracker.delete(dl.id);
        chrome.downloads.erase({ id: dl.id }).catch?.(() => {});
        const rescuedTask = {
          ...task,
          rangeFallbackAttempted: true,
          downloadId: null,
          status: 'downloading',
          percent: 0,
          speed: '检测到防盗链 403，自动切换 Range 引擎下载...',
          eta: '',
          error: '',
          updatedAt: now
        };
        nativeTasks[task.taskId] = rescuedTask;
        scheduleSaveSession();
        broadcastTaskUpdate(rescuedTask);
        rescueDirectDownloadWithRange(task.taskId, rescuedTask).catch((err) => {
          nativeTasks[task.taskId] = {
            ...nativeTasks[task.taskId],
            status: 'error',
            error: `Range 防盗链绕过失败：${err.message || err}`,
            updatedAt: Date.now()
          };
          scheduleSaveSession();
          broadcastTaskUpdate(nativeTasks[task.taskId]);
        });
        continue;
      }

      nativeTasks[task.taskId] = {
        ...task,
        status: nextStatus,
        percent: nextStatus === 'completed' ? 100 : pct,
        downloadedBytes: received,
        totalBytes: total,
        downloadedText: formatBytes(received),
        totalText: formatBytes(total),
        sizeText,
        speed: speedBps > 0 ? `${formatBytes(speedBps)}/s` : (task.speed || ''),
        eta: nextStatus === 'completed' ? '' : etaStr,
        filepath: dl.filename || task.filepath || '',
        error: dl.error && nextStatus === 'error' ? dl.error : '',
        updatedAt: now
      };

      if (['completed', 'error', 'cancelled'].includes(nextStatus)) {
        browserSpeedTracker.delete(dl.id);
      }

      scheduleSaveSession();
      broadcastTaskUpdate(nativeTasks[task.taskId]);
    } catch {}
  }

  stopBrowserDownloadPollerIfIdle();
}

chrome.downloads.onChanged.addListener((delta) => {
  const matched = Object.values(nativeTasks).find(
    (t) => t.engine === 'browser' && t.downloadId === delta.id
  );
  if (!matched) return;
  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    pollActiveBrowserDownloads();
  }
});

// ---------- Native Messaging Host Bridge ----------

function ensureNativePort() {
  if (nativePort) return nativePort;
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort.onMessage.addListener(handleNativeMessage);
    nativePort.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || 'Native Host 已断开连接';
      nativePort = null;
      nativeStatus = {
        ...nativeStatus,
        connected: false,
        lastCheck: Date.now(),
        error: errMsg
      };
      for (const [reqId, p] of pendingProbes.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(errMsg));
        pendingProbes.delete(reqId);
      }
      scheduleSaveSession();
      broadcastToExtensionViews({ type: 'VG_NATIVE_STATUS', status: nativeStatus });
    });
    return nativePort;
  } catch (err) {
    nativeStatus = {
      ...nativeStatus,
      connected: false,
      lastCheck: Date.now(),
      error: err.message || String(err)
    };
    scheduleSaveSession();
    return null;
  }
}

function sendNative(msg) {
  const port = ensureNativePort();
  if (!port) {
    throw new Error(nativeStatus.error || '无法连接到本地 Native Host，请先运行安装脚本。');
  }
  port.postMessage(msg);
}

function requestNativeWithReply(msg, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const timer = setTimeout(() => {
      pendingProbes.delete(requestId);
      reject(new Error('本地程序响应超时'));
    }, timeoutMs);

    pendingProbes.set(requestId, { resolve, reject, timer });
    try {
      sendNative({ ...msg, requestId });
    } catch (err) {
      clearTimeout(timer);
      pendingProbes.delete(requestId);
      reject(err);
    }
  });
}

function handleNativeMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.requestId && pendingProbes.has(msg.requestId)) {
    const p = pendingProbes.get(msg.requestId);
    clearTimeout(p.timer);
    pendingProbes.delete(msg.requestId);
    if (msg.ok === false) {
      p.reject(new Error(msg.error || '本地程序返回错误'));
    } else {
      p.resolve(msg);
    }
  }

  switch (msg.type) {
    case 'pong':
      nativeStatus = {
        connected: true,
        lastCheck: Date.now(),
        ytDlp: Boolean(msg.ytDlp),
        ytDlpVersion: msg.ytDlpVersion || '',
        ffmpeg: Boolean(msg.ffmpeg),
        downloadDir: msg.downloadDir || '',
        pythonVersion: msg.pythonVersion || '',
        error: ''
      };
      scheduleSaveSession();
      broadcastToExtensionViews({ type: 'VG_NATIVE_STATUS', status: nativeStatus });
      break;

    case 'prewarm_ready': {
      const pUrl = String(msg.url || '').split('#')[0];
      if (pUrl) {
        prewarmReadyUrls.set(pUrl, {
          ts: Date.now(),
          resHeight: msg.resHeight || 0,
          title: msg.title || ''
        });
        if (prewarmReadyUrls.size > 60) prewarmReadyUrls.clear();
      }
      const tid = msg.tabId;
      if (typeof tid === 'number' && Array.isArray(tabMediaMap[tid])) {
        let touched = false;
        for (const it of tabMediaMap[tid]) {
          it.prewarmed = true;
          if (msg.resHeight && !it.height) it.height = msg.resHeight;
          touched = true;
        }
        if (touched) {
          scheduleSaveSession();
          notifyTabMediaUpdated(tid);
        }
      }
      broadcastToExtensionViews({
        type: 'VG_PREWARM_READY',
        url: pUrl,
        tabId: tid,
        resHeight: msg.resHeight || 0
      });
      break;
    }

    case 'download_update': {
      const taskId = msg.taskId;
      if (!taskId) break;
      const prev = nativeTasks[taskId] || { taskId, engine: 'native', createdAt: Date.now() };
      if (prev.status === 'cancelled') break;

      // Auto-fallback 1: if native yt-dlp/ffmpeg fails on an HLS stream (e.g. TLS fingerprint, CDN IP/cookie binding, custom iframe header),
      // seamlessly hand the exact same task over to Chrome's own offscreen HLS downloader!
      if (msg.task?.status === 'error' && prev.fallbackHlsItem && !prev.fallbackAttempted) {
        const fbItem = prev.fallbackHlsItem;
        nativeTasks[taskId] = {
          ...prev,
          fallbackAttempted: true,
          engine: 'hls',
          status: 'downloading',
          percent: 0,
          speed: '本地引擎受限，自动切换浏览器内核下载...',
          error: '',
          updatedAt: Date.now()
        };
        scheduleSaveSession();
        broadcastTaskUpdate(nativeTasks[taskId]);
        runOffscreenHlsForExistingTask(taskId, fbItem).catch((err) => {
          nativeTasks[taskId] = {
            ...nativeTasks[taskId],
            status: 'error',
            error: `浏览器内核兜底也失败：${err.message || err}`,
            updatedAt: Date.now()
          };
          scheduleSaveSession();
          broadcastTaskUpdate(nativeTasks[taskId]);
        });
        break;
      }

      // Auto-fallback 2: if ffmpeg_remux / range_direct hits HTTP 403 Forbidden (Cloudflare TLS JA3 / browser-cookie-bound CDN!),
      // automatically retry the EXACT same URL via Chrome's own browser context (real Chrome TLS + cookies + Referer)!
      const errText = String(msg.task?.error || '');
      const isHttp403Err = /403\s*Forbidden|HTTP\s*403|access\s*denied/i.test(errText);
      if (msg.task?.status === 'error' && isHttp403Err && !prev.fallbackAttempted && prev.url && /^https?:\/\//i.test(prev.url)) {
        const isPageStreamable = !prev.audioUrl && !/(?:youtube\.com|youtu\.be|bilibili\.com)/i.test(prev.url);
        if (isPageStreamable) {
          nativeTasks[taskId] = {
            ...prev,
            fallbackAttempted: true,
            status: 'downloading',
            percent: 0,
            speed: 'CDN 拦截(403)，自动切 Chrome 浏览器内核直采...',
            error: '',
            updatedAt: Date.now()
          };
          scheduleSaveSession();
          broadcastTaskUpdate(nativeTasks[taskId]);
          (async () => {
            try {
              // Step A: Try Chrome extension service-worker fetch with DNR Referer rule FIRST!
              // WHY: Extension fetch bypasses page CORS restrictions completely AND uses Chrome's real TLS/JA3 + cookies!
              await ensureRefererRuleForHost(prev.url, prev.referer || '', prev.origin || '');
              const resp = await fetch(prev.url, { credentials: 'include' });
              if (resp.ok) {
                const totalBytes = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
                const cleanName = ensureMp4Filename(prev.title || 'video', 'mp4');
                const cleanBase = cleanName.replace(/\.mp4$/i, '');
                const saveId = `sv403_${taskId}_${Date.now().toString(36)}`;
                await ensureNativeStatusFresh();
                if (nativeStatus.connected) {
                  const startRes = await requestNativeWithReply({
                    action: 'save_file',
                    stage: 'start',
                    saveId,
                    title: cleanBase,
                    downloadDir: settings.downloadDir || ''
                  }, 15000);
                  if (!startRes || startRes.ok === false) throw new Error(startRes?.error || '创建保存文件失败');
                  const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
                  let loaded = 0;
                  const startedAt = Date.now();
                  let lastEmit = 0;
                  const flushBytes = async (u8) => {
                    const SLICE = 512 * 1024;
                    for (let i = 0; i < u8.length; i += SLICE) {
                      if (nativeTasks[taskId]?.status === 'cancelled') throw new Error('已取消');
                      const sub = u8.subarray(i, Math.min(u8.length, i + SLICE));
                      let bin = '';
                      for (let j = 0; j < sub.length; j += 0x8000) {
                        bin += String.fromCharCode.apply(null, sub.subarray(j, Math.min(sub.length, j + 0x8000)));
                      }
                      const wr = await requestNativeWithReply({
                        action: 'save_file',
                        stage: 'chunk',
                        saveId,
                        data: btoa(bin)
                      }, 25000);
                      if (!wr || wr.ok === false) throw new Error(wr?.error || '写入分片失败');
                      loaded += sub.length;
                      const now = Date.now();
                      if (now - lastEmit >= 220) {
                        lastEmit = now;
                        const dt = Math.max(0.2, (now - startedAt) / 1000);
                        const bps = loaded / dt;
                        const pct = totalBytes > 0 ? Math.min(99.5, (loaded / totalBytes) * 100) : 50;
                        nativeTasks[taskId] = {
                          ...nativeTasks[taskId],
                          status: 'downloading',
                          percent: pct,
                          downloadedBytes: loaded,
                          totalBytes,
                          sizeText: totalBytes > 0 ? `${formatBytes(loaded)} / ${formatBytes(totalBytes)}` : formatBytes(loaded),
                          speed: `${formatBytes(bps)}/s`,
                          eta: (totalBytes > loaded && bps > 1024) ? formatEta((totalBytes - loaded) / bps) : '',
                          filepath: startRes.path || '',
                          updatedAt: now
                        };
                        broadcastTaskUpdate(nativeTasks[taskId]);
                      }
                    }
                  };
                  if (reader) {
                    let pending = [];
                    let pendingLen = 0;
                    while (true) {
                      const { done, value } = await reader.read();
                      if (value && value.byteLength > 0) {
                        pending.push(value);
                        pendingLen += value.byteLength;
                      }
                      if (pendingLen >= 512 * 1024 || (done && pendingLen > 0)) {
                        const merged = new Uint8Array(pendingLen);
                        let p = 0;
                        for (const c of pending) { merged.set(c, p); p += c.byteLength; }
                        pending = [];
                        pendingLen = 0;
                        await flushBytes(merged);
                      }
                      if (done) break;
                    }
                  } else {
                    const fullBuf = new Uint8Array(await resp.arrayBuffer());
                    await flushBytes(fullBuf);
                  }
                  const needRemux = /\.(?:flv|f4v|webm|mkv|ts|m4s|mov|avi)(\?|$)/i.test(prev.url);
                  if (needRemux) {
                    nativeTasks[taskId] = { ...nativeTasks[taskId], status: 'merging', percent: 99.5, speed: '无损封装 MP4...', eta: '', updatedAt: Date.now() };
                    broadcastTaskUpdate(nativeTasks[taskId]);
                  }
                  const fin = await requestNativeWithReply({
                    action: 'save_file',
                    stage: 'finish',
                    saveId,
                    remux: needRemux
                  }, 600000);
                  nativeTasks[taskId] = {
                    ...nativeTasks[taskId],
                    status: 'completed',
                    percent: 100,
                    speed: '',
                    eta: '',
                    filepath: fin.path || startRes.path || '',
                    totalBytes: fin.size || loaded,
                    downloadedBytes: fin.size || loaded,
                    sizeText: fin.sizeText || formatBytes(loaded),
                    error: '',
                    updatedAt: Date.now()
                  };
                  scheduleSaveSession();
                  broadcastTaskUpdate(nativeTasks[taskId]);
                  return;
                }
              }
            } catch (swFetchErr) {
              // Fall through to Step B (in-page fetch) & Step C (chrome.downloads)
            }

            try {
              // Step B: In-page stream fetch (same-origin / page SW / page-bound cookies)
              let tabId = typeof prev.tabId === 'number' ? prev.tabId : null;
              if (tabId == null) {
                const allTabs = await chrome.tabs.query({});
                const refHost = (() => { try { return new URL(prev.referer || '').host; } catch { return ''; } })();
                const matchedTab = (refHost && allTabs.find((tb) => (tb.url || '').includes(refHost)))
                  || allTabs.find((tb) => tb.active);
                tabId = matchedTab?.id ?? null;
              }
              if (tabId != null) {
                await startPageStreamDownload(tabId, {
                  url: prev.url,
                  title: prev.title || 'video',
                  filename: prev.filename || `${prev.title || 'video'}.mp4`,
                  size: prev.totalBytes || 0,
                  referer: prev.referer || '',
                  existingTaskId: taskId
                });
                return;
              }
              throw new Error('未找到来源网页标签页');
            } catch (fbErr) {
              // Step C: chrome.downloads with DNR Referer rule
              try {
                const fn = ensureMp4Filename(prev.title || 'video', 'mp4');
                const dlRes = await downloadViaBrowser(prev.url, fn, {
                  title: prev.title || fn,
                  size: prev.totalBytes || 0,
                  kind: 'video',
                  referer: prev.referer || '',
                  origin: prev.origin || ''
                });
                if (dlRes && dlRes.downloadId != null) {
                  nativeTasks[taskId] = {
                    ...nativeTasks[taskId],
                    engine: 'browser',
                    downloadId: dlRes.downloadId,
                    status: 'downloading',
                    speed: 'Chrome 浏览器接管下载中...',
                    error: '',
                    updatedAt: Date.now()
                  };
                  scheduleSaveSession();
                  broadcastTaskUpdate(nativeTasks[taskId]);
                  return;
                }
              } catch {}
              nativeTasks[taskId] = {
                ...nativeTasks[taskId],
                status: 'error',
                error: `${errText}（浏览器兜底也受限：${fbErr?.message || fbErr}）`,
                updatedAt: Date.now()
              };
              scheduleSaveSession();
              broadcastTaskUpdate(nativeTasks[taskId]);
            }
          })();
          break;
        }
      }

      nativeTasks[taskId] = {
        ...prev,
        ...msg.task,
        engine: 'native',
        updatedAt: Date.now()
      };
      trimTasks();
      scheduleSaveSession();
      broadcastTaskUpdate(nativeTasks[taskId]);
      break;
    }

    default:
      break;
  }
}

function trimTasks() {
  const keys = Object.keys(nativeTasks);
  if (keys.length <= MAX_TASKS) return;
  keys.sort((a, b) => (nativeTasks[b].createdAt || 0) - (nativeTasks[a].createdAt || 0));
  for (const k of keys.slice(MAX_TASKS)) {
    delete nativeTasks[k];
  }
}

const recentDownloadRequests = new Map(); // dedupKey -> timestamp (prevents accidental double/triple downloads!)

function isDuplicateDownloadClick(url, title) {
  const key = `${url || ''}|${title || ''}`;
  const now = Date.now();
  const prev = recentDownloadRequests.get(key) || 0;
  if (now - prev < 3500) return true;
  recentDownloadRequests.set(key, now);
  if (recentDownloadRequests.size > 80) {
    for (const [k, ts] of recentDownloadRequests.entries()) {
      if (now - ts > 15000) recentDownloadRequests.delete(k);
    }
  }
  return false;
}

// ---------- Service-Worker / Page-Origin Stream Bridge (Telegram Web K/A & SW-backed video streams) ----------
const activePageStreamSaves = new Map(); // taskId -> { tabId, saveId, title, filename, startedAt, lastBroadcast, chunks (if no native), chain: Promise }

function isPageServiceWorkerStreamUrl(url, pageUrl = '') {
  if (!url) return false;
  const u = String(url);
  // 1. Page-origin blob: URL (only readable inside the page's MAIN world, e.g. Telegram Web short/restricted videos!)
  if (/^blob:/i.test(u)) return true;
  // 2. Telegram Web K (`web.telegram.org/k/stream/...`) & Web A (`web.telegram.org/a/progressive/...`)
  if (/web\.telegram\.org\/(?:[ka]\/)?(?:stream|progressive)\//i.test(u)) return true;
  if (/web\.telegram\.org/i.test(pageUrl || '') && /web\.telegram\.org/i.test(u) && !/\.(?:js|css|html|svg|png|jpg|webp)(\?|$)/i.test(u)) {
    return true;
  }
  return false;
}

async function startPageStreamDownload(tabId, { url, title, filename, size = 0, referer = '', existingTaskId = '', resumePath = '' }) {
  await ensureNativeStatusFresh();
  const taskId = existingTaskId || `pgs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanName = ensureMp4Filename(filename || title || 'telegram_video', 'mp4');
  const cleanBase = cleanName.replace(/\.mp4$/i, '');

  let saveId = '';
  let filePath = resumePath || '';
  let resumeOffset = 0;
  if (nativeStatus.connected) {
    saveId = `sv_${taskId}_${Date.now().toString(36)}`;
    const startRes = await requestNativeWithReply({
      action: 'save_file',
      stage: 'start',
      saveId,
      title: cleanBase,
      resumePath: resumePath || '',
      downloadDir: settings.downloadDir || ''
    }, 15000);
    if (!startRes || startRes.ok === false) {
      throw new Error(startRes?.error || '本地引擎创建保存文件失败');
    }
    filePath = startRes.path || filePath;
    resumeOffset = Number(startRes.resumeOffset) || 0;
  }

  const prevTask = existingTaskId ? nativeTasks[existingTaskId] : null;
  const totalKnown = size || prevTask?.totalBytes || 0;
  const initPct = (totalKnown > 0 && resumeOffset > 0) ? Math.min(99.5, (resumeOffset / totalKnown) * 100) : 0;

  const state = {
    taskId,
    tabId,
    saveId,
    title: title || cleanBase,
    filename: cleanName,
    startedAt: Date.now(),
    lastBroadcast: 0,
    lastPersist: 0,
    samples: [{ t: Date.now(), b: resumeOffset }],
    chunks: saveId ? null : [],
    chain: Promise.resolve(),
    aborted: false
  };
  activePageStreamSaves.set(taskId, state);

  nativeTasks[taskId] = {
    ...(prevTask || {}),
    taskId,
    engine: saveId ? 'native' : 'browser',
    isPageStream: true,
    tabId,
    title: title || cleanBase,
    filename: cleanName,
    url,
    referer: referer || prevTask?.referer || '',
    status: 'downloading',
    percent: initPct,
    speed: resumeOffset > 0 ? `从 ${formatBytes(resumeOffset)} 续传...` : '连接页面流...',
    eta: '',
    totalBytes: totalKnown,
    downloadedBytes: resumeOffset,
    sizeText: totalKnown > 0
      ? (resumeOffset > 0 ? `${formatBytes(resumeOffset)} / ${formatBytes(totalKnown)}` : formatBytes(totalKnown))
      : (resumeOffset > 0 ? formatBytes(resumeOffset) : '计算中'),
    filepath: filePath,
    error: '',
    createdAt: prevTask?.createdAt || Date.now(),
    updatedAt: Date.now()
  };
  trimTasks();
  scheduleSaveSession();
  broadcastTaskUpdate(nativeTasks[taskId]);

  await chrome.tabs.sendMessage(tabId, {
    type: 'VG_START_PAGE_STREAM_FETCH',
    taskId,
    url,
    resumeOffset
  });

  return { ok: true, taskId, method: 'page_sw_stream', resumeOffset };
}

function handlePageStreamEvent(message) {
  const { taskId, stage, data, loaded, totalBytes, error } = message;
  const st = activePageStreamSaves.get(taskId);
  if (!st || st.aborted) return Promise.resolve({ ok: false, error: '任务已取消或不存在' });

  const stepPromise = st.chain.then(async () => {
    if (st.aborted) return { ok: false, error: '已取消' };
    const task = nativeTasks[taskId];
    if (!task) return { ok: false, error: '任务记录丢失' };

    if (stage === 'meta') {
      if (totalBytes > 0) {
        task.totalBytes = totalBytes;
        task.sizeText = formatBytes(totalBytes);
        task.updatedAt = Date.now();
        broadcastTaskUpdate(task);
      }
      return { ok: true };
    }

    if (stage === 'chunk' && data) {
      if (st.saveId) {
        const wr = await requestNativeWithReply({
          action: 'save_file',
          stage: 'chunk',
          saveId: st.saveId,
          data
        }, 25000);
        if (!wr || wr.ok === false) {
          throw new Error(wr?.error || '写入本地分片失败');
        }
      } else if (st.chunks) {
        st.chunks.push(data);
      }
    const now = Date.now();
      const total = totalBytes || task.totalBytes || loaded || 0;
      const pct = total > 0 ? Math.min(99.5, (loaded / total) * 100) : 0;
      // 4-second sliding window instant speed (so speed updates responsively instead of stuck at initial slow average!)
      if (!st.samples) st.samples = [{ t: st.startedAt, b: 0 }];
      st.samples.push({ t: now, b: loaded });
      while (st.samples.length > 2 && now - st.samples[0].t > 4000) {
        st.samples.shift();
      }
      const oldest = st.samples[0];
      const dtSec = Math.max(0.25, (now - oldest.t) / 1000);
      const db = Math.max(0, loaded - oldest.b);
      const bps = db > 0 ? (db / dtSec) : (loaded / Math.max(0.25, (now - st.startedAt) / 1000));
      const etaSec = (total > loaded && bps > 1024) ? Math.round((total - loaded) / bps) : 0;

      task.status = 'downloading';
      task.percent = pct;
      task.totalBytes = total;
      task.downloadedBytes = loaded;
      task.sizeText = total > 0 ? `${formatBytes(loaded)} / ${formatBytes(total)}` : formatBytes(loaded);
      task.speed = `${formatBytes(bps)}/s`;
      task.eta = etaSec > 0 ? (etaSec >= 60 ? `${Math.floor(etaSec / 60)}m ${etaSec % 60}s` : `${etaSec}s`) : '';
      task.updatedAt = now;

      if (now - st.lastBroadcast >= 180) {
        st.lastBroadcast = now;
        broadcastTaskUpdate(task);
      }
      // Persist checkpoint to chrome.storage.local every ~2.5s so a crash/reload NEVER loses progress!
      if (now - (st.lastPersist || 0) >= 2500) {
        st.lastPersist = now;
        scheduleSaveSession();
      }
      return { ok: true };
    }

    if (stage === 'done') {
      activePageStreamSaves.delete(taskId);
      if (st.saveId) {
        if (message.remux) {
          task.status = 'merging';
          task.percent = 99.5;
          task.speed = '无损封装 MP4...';
          task.eta = '';
          task.updatedAt = Date.now();
          broadcastTaskUpdate(task);
        }
        const fin = await requestNativeWithReply({
          action: 'save_file',
          stage: 'finish',
          saveId: st.saveId,
          remux: Boolean(message.remux)
        }, 600000);
        task.status = 'completed';
        task.percent = 100;
        task.speed = '';
        task.eta = '';
        task.filepath = fin.path || '';
        task.totalBytes = fin.size || totalBytes || task.totalBytes;
        task.sizeText = fin.sizeText || formatBytes(task.totalBytes);
        task.updatedAt = Date.now();
        scheduleSaveSession();
        broadcastTaskUpdate(task);
      } else if (st.chunks) {
        const byteArrays = st.chunks.map((b64) => {
          const bin = atob(b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          return arr;
        });
        const totalLen = byteArrays.reduce((s, a) => s + a.length, 0);
        const merged = new Uint8Array(totalLen);
        let pos = 0;
        for (const a of byteArrays) { merged.set(a, pos); pos += a.length; }
        // In MV3 service worker, URL.createObjectURL isn't available; send merged bytes to page to trigger direct download OR use data URL for small files!
        if (totalLen <= 4 * 1024 * 1024) {
          let binAll = '';
          for (let i = 0; i < merged.length; i += 0x8000) {
            binAll += String.fromCharCode.apply(null, merged.subarray(i, Math.min(merged.length, i + 0x8000)));
          }
          const dataUrl = `data:video/mp4;base64,${btoa(binAll)}`;
          pendingUrlNames.set(dataUrl, st.filename);
          chrome.downloads.download({ url: dataUrl, filename: st.filename, saveAs: false, conflictAction: 'uniquify' }, (downloadId) => {
            task.downloadId = downloadId;
            task.status = chrome.runtime.lastError ? 'error' : 'completed';
            task.error = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
            task.percent = task.status === 'completed' ? 100 : task.percent;
            task.speed = '';
            task.eta = '';
            task.totalBytes = totalLen;
            task.sizeText = formatBytes(totalLen);
            task.updatedAt = Date.now();
            scheduleSaveSession();
            broadcastTaskUpdate(task);
          });
        } else {
          task.status = 'error';
          task.error = '本地引擎未连接，超过 4MB 的 Telegram 视频请先连接本地引擎（绿灯）以直接流式写入磁盘';
          task.speed = '';
          task.eta = '';
          task.updatedAt = Date.now();
          scheduleSaveSession();
          broadcastTaskUpdate(task);
        }
      }
      return { ok: true };
    }

    if (stage === 'error') {
      activePageStreamSaves.delete(taskId);
      const keepPartial = Boolean(task.downloadedBytes && task.downloadedBytes > 0 && error !== '已取消');
      if (st.saveId) {
        try { sendNative({ action: 'save_file', stage: 'abort', saveId: st.saveId, keepPartial }); } catch {}
      }
      task.status = error === '已取消' ? 'cancelled' : 'error';
      task.error = error === '已取消' ? '' : (error || '页面流下载失败');
      task.speed = '';
      task.eta = '';
      task.updatedAt = Date.now();
      scheduleSaveSession();
      broadcastTaskUpdate(task);
      return { ok: true };
    }
    return { ok: true };
  }).catch((err) => {
    activePageStreamSaves.delete(taskId);
    const task = nativeTasks[taskId];
    const msg = err?.message || String(err);
    const keepPartial = Boolean(task && task.downloadedBytes && task.downloadedBytes > 0);
    if (st.saveId) {
      try { sendNative({ action: 'save_file', stage: 'abort', saveId: st.saveId, keepPartial }); } catch {}
    }
    if (task && !st.aborted) {
      task.status = 'error';
      task.error = msg;
      task.speed = '';
      task.eta = '';
      task.updatedAt = Date.now();
      scheduleSaveSession();
      broadcastTaskUpdate(task);
    }
    return { ok: false, error: msg };
  });

  st.chain = stepPromise.then(() => {});
  return stepPromise;
}

async function ensureNativeStatusFresh() {
  // MV3 service worker wakes up with nativeStatus.connected === false until first ping completes!
  // Always ensure we have checked native host before deciding browser vs native engine.
  if (nativeStatus.connected && nativePort && Date.now() - (nativeStatus.lastCheck || 0) < 30000) {
    return nativeStatus;
  }
  // If previously disconnected, only cache failure for 1.5s so installing the native host works IMMEDIATELY on next click!
  if (!nativeStatus.connected && Date.now() - (nativeStatus.lastCheck || 0) < 1500 && nativeStatus.lastCheck > 0) {
    return nativeStatus;
  }
  return pingNativeHost();
}

let nativePingRequest = null;

function pingNativeHost() {
  if (!nativePingRequest) {
    nativePingRequest = refreshNativeStatus().finally(() => { nativePingRequest = null; });
  }
  return nativePingRequest;
}

async function refreshNativeStatus() {
  try {
    const res = await requestNativeWithReply({ action: 'ping' }, 5000);
    nativeStatus = {
      connected: true,
      lastCheck: Date.now(),
      ytDlp: Boolean(res.ytDlp),
      ytDlpVersion: res.ytDlpVersion || '',
      ffmpeg: Boolean(res.ffmpeg),
      downloadDir: res.downloadDir || '',
      pythonVersion: res.pythonVersion || '',
      error: ''
    };
    scheduleSaveSession();
    return nativeStatus;
  } catch (err) {
    nativeStatus = {
      ...nativeStatus,
      connected: false,
      lastCheck: Date.now(),
      error: err.message || String(err)
    };
    scheduleSaveSession();
    return nativeStatus;
  }
}

// ---------- Anti-Hotlink Referer/Origin Injection (DNR) + Live Browser Cookies ----------

let dnrRuleSeq = 5000;

const dnrHostRuleMap = new Map(); // host -> ruleId

async function ensureRefererRuleForHost(targetUrl, refererUrl, originUrl = '') {
  if (!chrome.declarativeNetRequest || !targetUrl || !refererUrl) return null;
  const u = safeUrl(targetUrl);
  const ref = safeUrl(refererUrl);
  if (!u || !ref || !/^https?:$/.test(u.protocol) || !/^https?:$/.test(ref.protocol)) return null;

  let ruleId = dnrHostRuleMap.get(u.host);
  if (!ruleId) {
    ruleId = ++dnrRuleSeq;
    if (dnrRuleSeq > 9500) dnrRuleSeq = 5000;
    dnrHostRuleMap.set(u.host, ruleId);
  }
  const effectiveOrigin = originUrl || ref.origin;

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'Referer', operation: 'set', value: refererUrl },
              { header: 'Origin', operation: 'set', value: effectiveOrigin }
            ]
          },
          condition: {
            urlFilter: `||${u.host}`,
            resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'other', 'media']
          }
        }
      ]
    });
    return ruleId;
  } catch {
    return null;
  }
}

async function getCookieHeaderForUrls(urls) {
  if (!chrome.cookies) return '';
  const seen = new Map();
  for (const raw of urls) {
    if (!raw || !/^https?:\/\//i.test(raw)) continue;
    try {
      const list = await chrome.cookies.getAll({ url: raw });
      for (const c of list || []) {
        if (c.name && !seen.has(c.name)) {
          seen.set(c.name, c.value);
        }
      }
    } catch {}
  }
  if (seen.size === 0) return '';
  return Array.from(seen.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ---------- Download Actions ----------

// Enforce exact filename + .mp4 extension even when server sends a bare/weird Content-Disposition
const forcedDownloadNames = new Map(); // downloadId -> filename
const pendingUrlNames = new Map();     // url -> filename

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  const byId = forcedDownloadNames.get(downloadItem.id);
  const byUrl = pendingUrlNames.get(downloadItem.url) || pendingUrlNames.get(downloadItem.finalUrl);
  const target = byId || byUrl;
  if (target) {
    forcedDownloadNames.delete(downloadItem.id);
    if (byUrl) {
      pendingUrlNames.delete(downloadItem.url);
      pendingUrlNames.delete(downloadItem.finalUrl);
    }
    suggest({ filename: target, conflictAction: 'uniquify' });
    return;
  }
  suggest();
});

async function rescueDirectDownloadWithRange(taskId, task) {
  const referer = task.referer || '';
  const origin = task.origin || '';
  const cleanTitle = cleanVideoTitle(task.title || task.filename || 'video');

  if (nativeStatus.connected) {
    nativeTasks[taskId] = {
      ...nativeTasks[taskId],
      engine: 'native',
      updatedAt: Date.now()
    };
    scheduleSaveSession();
    broadcastTaskUpdate(nativeTasks[taskId]);
    const cookieHeader = await getCookieHeaderForUrls([task.url, referer]);
    sendNative({
      action: 'download',
      taskId,
      url: task.url,
      decoderMode: 'range_direct',
      referer,
      origin,
      cookieHeader,
      userAgent: navigator.userAgent || '',
      title: cleanTitle,
      downloadDir: settings.downloadDir || ''
    });
    return;
  }

  // Fallback when Native Host is offline: use offscreen fetch() with `Range: bytes=0-` + DNR Referer rule
  await ensureOffscreenDocument();
  nativeTasks[taskId] = {
    ...nativeTasks[taskId],
    engine: 'hls',
    updatedAt: Date.now()
  };
  scheduleSaveSession();
  broadcastTaskUpdate(nativeTasks[taskId]);
  if (referer) {
    await ensureRefererRuleForHost(task.url, referer, origin);
  }
  await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'VG_OFFSCREEN_START_RANGE_DIRECT',
    taskId,
    url: task.url,
    referer,
    origin,
    filename: task.filename || ensureMp4Filename(cleanTitle, 'mp4')
  });
}

async function downloadViaBrowser(url, filename, meta = {}) {
  const isAudio = meta.kind === 'audio' || /\.(mp3|m4a|aac|ogg|opus|flac|wav)$/i.test(filename || '');
  const cleanName = isAudio ? sanitizeFilename(filename) : ensureMp4Filename(filename || 'video', 'mp4');
  pendingUrlNames.set(url, cleanName);
  setTimeout(() => pendingUrlNames.delete(url), 60000);

  if (meta.referer && /^https?:\/\//i.test(url)) {
    await ensureRefererRuleForHost(url, meta.referer, meta.origin || '');
  }

  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url,
        filename: cleanName,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          pendingUrlNames.delete(url);
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        forcedDownloadNames.set(downloadId, cleanName);
        const taskId = `b_${downloadId}_${Date.now().toString(36)}`;
        const task = {
          taskId,
          engine: 'browser',
          downloadId,
          title: meta.title || cleanName,
          filename: cleanName,
          url,
          referer: meta.referer || '',
          origin: meta.origin || '',
          rangeFallbackAttempted: false,
          status: 'downloading',
          percent: 0,
          speed: '',
          eta: '',
          totalBytes: meta.size || 0,
          downloadedBytes: 0,
          sizeText: meta.size > 0 ? `0 B / ${formatBytes(meta.size)}` : '',
          filepath: '',
          error: '',
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        nativeTasks[taskId] = task;
        trimTasks();
        scheduleSaveSession();
        broadcastTaskUpdate(task);
        startBrowserDownloadPoller();
        resolve({ downloadId, taskId, method: 'browser' });
      }
    );
  });
}

let offscreenCreating = null;

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen-hls.html');
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  }
  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }
  offscreenCreating = chrome.offscreen.createDocument({
    url: 'offscreen-hls.html',
    reasons: ['BLOBS'],
    justification: 'Download and merge HLS (.m3u8) video segments in background without opening a new tab'
  });
  try {
    await offscreenCreating;
  } catch (err) {
    // Ignore if already exists
    if (!/single offscreen document/i.test(String(err))) throw err;
  } finally {
    offscreenCreating = null;
  }
}

async function runOffscreenHlsForExistingTask(taskId, item) {
  await ensureOffscreenDocument();
  const cleanTitle = cleanVideoTitle(item.videoTitle || item.pageTitle || item.filename || '');
  const titleName = buildTitleFilename(cleanTitle || item.filename, 'mp4', item.url, '');
  const referer = item.referer || item.pageUrl || '';
  const origin = item.origin || '';

  if (referer && item.url) {
    await ensureRefererRuleForHost(item.url, referer, origin);
  }

  await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'VG_OFFSCREEN_START_HLS',
    taskId,
    url: item.url,
    referer,
    origin,
    inlineManifest: item.inlineManifest || '',
    filename: titleName,
    concurrency: 16
  });
}

async function startOffscreenHlsDownload(item) {
  await ensureOffscreenDocument();
  const taskId = `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanTitle = cleanVideoTitle(item.videoTitle || item.pageTitle || item.filename || '');
  const titleName = buildTitleFilename(cleanTitle || item.filename, 'mp4', item.url, '');
  const referer = item.referer || item.pageUrl || '';
  const origin = item.origin || '';

  if (referer && item.url) {
    await ensureRefererRuleForHost(item.url, referer, origin);
  }

  const task = {
    taskId,
    engine: 'hls',
    title: cleanTitle || titleName,
    url: item.url,
    status: 'downloading',
    percent: 0,
    speed: '',
    eta: '',
    sizeText: '',
    totalBytes: 0,
    downloadedBytes: 0,
    filepath: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  nativeTasks[taskId] = task;
  trimTasks();
  scheduleSaveSession();
  broadcastTaskUpdate(task);

  await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'VG_OFFSCREEN_START_HLS',
    taskId,
    url: item.url,
    referer,
    origin,
    inlineManifest: item.inlineManifest || '',
    filename: titleName,
    concurrency: 16
  });

  return { ok: true, taskId, task, method: 'hls_offscreen' };
}

async function startNativeDownload(payload) {
  const taskId = payload.existingTaskId || `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const prevTask = payload.existingTaskId ? nativeTasks[payload.existingTaskId] : null;
  const cleanTitle = cleanVideoTitle(payload.title || payload.filename || prevTask?.title || '');
  const task = {
    ...(prevTask || {}),
    taskId,
    engine: 'native',
    tabId: typeof payload.tabId === 'number' ? payload.tabId : (prevTask?.tabId ?? null),
    title: cleanTitle || payload.url,
    url: payload.url,
    audioUrl: payload.audioUrl || prevTask?.audioUrl || '',
    referer: payload.referer || prevTask?.referer || '',
    origin: payload.origin || prevTask?.origin || '',
    formatId: payload.formatId || prevTask?.formatId || settings.defaultQuality || 'best',
    fallbackHlsItem: payload.fallbackHlsItem || prevTask?.fallbackHlsItem || null,
    fallbackAttempted: false,
    status: 'queued',
    percent: 0,
    speed: '',
    eta: '',
    sizeText: payload.size > 0 ? formatBytes(payload.size) : (prevTask?.sizeText || ''),
    totalBytes: payload.size || prevTask?.totalBytes || 0,
    filepath: prevTask?.filepath || '',
    error: '',
    createdAt: prevTask?.createdAt || Date.now(),
    updatedAt: Date.now()
  };

  nativeTasks[taskId] = task;
  trimTasks();
  scheduleSaveSession();
  broadcastTaskUpdate(task);

  try {
    const cookieHeader = await getCookieHeaderForUrls([payload.url, payload.referer, payload.audioUrl]);
    sendNative({
      action: 'download',
      taskId,
      url: payload.url,
      backgroundBookmarkStream: Boolean(payload.backgroundBookmarkStream),
      audioUrl: payload.audioUrl || '',
      decoderMode: payload.decoderMode || '',
      referer: payload.referer || '',
      origin: payload.origin || '',
      cookieHeader,
      userAgent: navigator.userAgent || '',
      title: cleanTitle,
      formatId: payload.formatId || settings.defaultQuality || 'best',
      downloadDir: payload.downloadDir || settings.downloadDir || '',
      cookiesBrowser: payload.cookiesBrowser ?? settings.cookiesBrowser ?? ''
    });
    return { ok: true, taskId, task };
  } catch (err) {
    nativeTasks[taskId].status = 'error';
    nativeTasks[taskId].error = err.message || String(err);
    scheduleSaveSession();
    broadcastTaskUpdate(nativeTasks[taskId]);
    return { ok: false, error: err.message || String(err), taskId };
  }
}

async function openDownloadFolderOrFile(message = {}) {
  // 1. If a specific Chrome browser downloadId is provided (and NO native filepath), reveal it via chrome.downloads.show
  if (message.downloadId != null && !message.path) {
    try {
      chrome.downloads.show(message.downloadId);
      return { ok: true, method: 'chrome_show' };
    } catch {}
  }

  // 2. Always prefer Native Host so exact file selection (`SHOpenFolderAndSelectItems` / `open -R`)
  // and exact `Downloads/VideoGrab` directory opening NEVER fall back to Desktop!
  try {
    await ensureNativeStatusFresh();
    const res = await requestNativeWithReply({
      action: 'open_folder',
      path: message.path || '',
      downloadDir: settings.downloadDir || nativeStatus.downloadDir || '',
      title: message.title || '',
      selectFile: Boolean(message.selectFile)
    }, 6000);
    if (res && res.ok !== false) {
      return { ok: true, method: 'native', res };
    }
  } catch {}

  // 3. Fallback to Chrome's download reveal / default folder
  if (message.downloadId != null) {
    try {
      chrome.downloads.show(message.downloadId);
      return { ok: true, method: 'chrome_show' };
    } catch {}
  }
  try {
    chrome.downloads.showDefaultFolder();
    return { ok: true, method: 'chrome_default_folder' };
  } catch (err) {
    return { ok: false, error: err?.message || '无法打开下载文件夹' };
  }
}

// The background bookmark helper can cancel only the download it submitted.
const BOOKMARK_HELPER = 'hphcdhljhkkiecjphfdlijiefpeccjcj';
const downloadSubmissions = new Set();

function trackDownloadSubmission(message, sender, reply) {
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId) || !['VG_DOWNLOAD_MEDIA', 'VG_NATIVE_DOWNLOAD_PAGE'].includes(message.type)) return reply;
  const submission = {tabId};
  downloadSubmissions.add(submission);
  return response => {
    const task = response?.taskId && nativeTasks[response.taskId];
    if (task) {
      task.sourceTabId = tabId;
      scheduleSaveSession();
    }
    downloadSubmissions.delete(submission);
    reply(response);
  };
}

function trackedDownloads({title, started, tabId}) {
  const name = cleanVideoTitle(title).normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
  return Object.values(nativeTasks).filter(task =>
    (tabId == null || task.sourceTabId === tabId) && task.createdAt >= started - 1000 &&
    task.createdAt <= started + 45000 &&
    cleanVideoTitle(task.title || '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase() === name);
}

function validTrackedDownload({title, started, tabId}) {
  return typeof title === 'string' && Boolean(title) && title.length <= 400 && Number.isFinite(started) &&
    started <= Date.now() + 1000 && (tabId == null || Number.isInteger(tabId));
}

async function prepareBackgroundDownload(tabId) {
  if (!Number.isInteger(tabId)) return {ready: false};
  await initialState;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.active || !/^https?:\/\//i.test(tab.url || '')) return {ready: false};
  backgroundBookmarkTabs.add(tabId);
  const status = await (nativeStatus.connected && nativePort ? ensureNativeStatusFresh() : pingNativeHost());
  if (backgroundBookmarkTabs.has(tabId)) notifyTabMediaUpdated(tabId);
  return {ready: status.connected && (status.ytDlp || status.ffmpeg), error: status.error || ''};
}

chrome.tabs.onRemoved.addListener(tabId => backgroundBookmarkTabs.delete(tabId));

async function getBackgroundDownloadStatus(request) {
  if (!validTrackedDownload(request) || !Number.isInteger(request.tabId)) return null;
  await initialState;
  const matches = trackedDownloads(request);
  if (matches.length !== 1) return null;
  const {status, engine, percent, speed, sizeText, downloadedBytes, downloadedText, error, filepath} = matches[0];
  return {status, engine, percent, speed, sizeText, downloadedBytes, downloadedText, error,
    filepath: status === 'completed' ? filepath || '' : ''};
}

async function cancelTrackedDownload({title, started, tabId}) {
  if (!validTrackedDownload({title, started, tabId})) return {outcome: 'invalid'};
  await initialState;
  if (Number.isInteger(tabId)) {
    const deadline = Date.now() + 10000;
    while ([...downloadSubmissions].some(submission => submission.tabId === tabId)) {
      if (Date.now() >= deadline) return {outcome: 'unconfirmed'};
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  const matching = trackedDownloads({title, started, tabId});
  if (matching.length > 1) return {outcome: 'ambiguous'};
  const task = matching[0];
  if (!task) return {outcome: 'missing'};
  if (task.status === 'completed') return {outcome: 'completed'};
  if (['error', 'cancelled'].includes(task.status)) return {outcome: 'cancelled'};
  if (task.engine === 'browser' && task.downloadId != null) {
    const [download] = await chrome.downloads.search({id: task.downloadId});
    if (download?.state === 'complete') return {outcome: 'completed'};
    if (download?.state === 'in_progress') await chrome.downloads.cancel(task.downloadId);
  } else if (task.engine === 'hls') {
    const result = await chrome.runtime.sendMessage({target: 'offscreen', type: 'VG_OFFSCREEN_CANCEL_HLS', taskId: task.taskId});
    if (!result?.ok && !['cancelled', 'error'].includes(task.status)) return {outcome: 'unconfirmed'};
  } else {
    const result = await requestNativeWithReply({action: 'cancel', taskId: task.taskId}, 7000);
    if (!result?.ok) return {outcome: 'unconfirmed'};
  }
  const current = nativeTasks[task.taskId] || task;
  if (current.status === 'completed') return {outcome: 'completed'};
  current.status = 'cancelled';
  recentDownloadRequests.delete(`${current.url || ''}|${cleanVideoTitle(current.title || '')}`);
  scheduleSaveSession();
  broadcastTaskUpdate(current);
  return {outcome: 'cancelled'};
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (sender.id !== BOOKMARK_HELPER) return false;
  if (message?.type === 'VG_PREPARE_BACKGROUND_BOOKMARK') {
    void prepareBackgroundDownload(message.tabId).then(sendResponse, () => sendResponse({ready: false}));
  } else if (message?.type === 'VG_GET_BACKGROUND_BOOKMARK_STATUS') {
    void getBackgroundDownloadStatus(message).then(sendResponse, () => sendResponse(null));
  } else if (message?.type === 'VG_CANCEL_BACKGROUND_BOOKMARK') {
    void cancelTrackedDownload(message).then(sendResponse, () => sendResponse({outcome: 'unconfirmed'}));
  } else return false;
  return true;
});

// ---------- Message Router (Popup / Content Script / HLS Page) ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;
  sendResponse = trackDownloadSubmission(message, sender, sendResponse);

  (async () => {
    try {
      await initialState;
      switch (message.type) {
        case 'VG_GET_TAB_STATE': {
          const tabId = message.tabId ?? sender.tab?.id;
          let tabInfo = null;
          if (typeof tabId === 'number' && tabId >= 0) {
            try { tabInfo = await chrome.tabs.get(tabId); } catch {}
          }
          const items = (tabId != null && tabMediaMap[tabId]) ? tabMediaMap[tabId] : [];
          const isSupportedSite = Boolean(tabInfo?.url && SUPPORTED_SITES_RE.test(tabInfo.url));
          const cleanTabUrl = String(tabInfo?.url || '').split('#')[0];
          const prewarmRec = cleanTabUrl ? prewarmReadyUrls.get(cleanTabUrl) : null;
          const isPrewarmed = Boolean(prewarmRec && (Date.now() - prewarmRec.ts < 300000));
          const meta = (tabId != null && tabMetaMap[tabId]) ? tabMetaMap[tabId] : {};
          sendResponse({
            ok: true,
            tabId,
            tabUrl: tabInfo?.url || '',
            tabTitle: meta.videoTitle || cleanVideoTitle(tabInfo?.title || ''),
            titleCandidates: Array.isArray(meta.titleCandidates) ? meta.titleCandidates : [],
            selectedText: meta.selectedText || '',
            mseTracks: Array.isArray(meta.mseTracks) ? meta.mseTracks : [],
            drm: Boolean(meta.drm),
            drmSystem: meta.drmSystem || '',
            isSupportedSite,
            isPrewarmed,
            prewarmResHeight: isPrewarmed ? (prewarmRec.resHeight || 0) : 0,
            items,
            settings,
            nativeStatus,
            tasks: getSortedTasks()
          });
          break;
        }

        case 'VG_PAGE_VIDEO_META': {
          const tabId = sender.tab?.id;
          if (tabId != null) {
            const cleaned = cleanVideoTitle(message.videoTitle || '');
            const prevMeta = tabMetaMap[tabId] || {};
            const candidates = Array.isArray(message.titleCandidates) && message.titleCandidates.length > 0
              ? message.titleCandidates
              : (prevMeta.titleCandidates || []);
            const selectedText = typeof message.selectedText === 'string'
              ? message.selectedText
              : (prevMeta.selectedText || '');
            const activeVideoSrc = typeof message.activeVideoSrc === 'string' && message.activeVideoSrc
              ? message.activeVideoSrc
              : (prevMeta.activeVideoSrc || '');

            tabMetaMap[tabId] = {
              videoTitle: cleaned || prevMeta.videoTitle || '',
              titleCandidates: candidates,
              selectedText,
              activeVideoSrc,
              duration: message.duration || prevMeta.duration || 0,
              width: message.width || prevMeta.width || 0,
              height: message.height || prevMeta.height || 0,
              updatedAt: Date.now()
            };
            if (sender?.tab?.url) {
              maybePrewarmYoutubeUrl(sender.tab.url);
            }

            // Backfill clean title onto sniffed items & re-score ads vs main video (DO NOT overwrite unrelated item durations!)
            const list = tabMediaMap[tabId];
            if (Array.isArray(list) && list.length > 0) {
              for (let i = 0; i < list.length; i++) {
                const it = list[i];
                let next = it;
                if (cleaned && cleaned !== it.videoTitle) {
                  next = {
                    ...next,
                    videoTitle: cleaned,
                    pageTitle: cleaned,
                    filename: buildTitleFilename(cleaned, it.ext, it.url, '')
                  };
                }
                // Only assign active <video>'s duration/resolution to an item if it is an EXACT URL match
                if (activeVideoSrc && !activeVideoSrc.startsWith('blob:') && it.url === activeVideoSrc) {
                  if (message.duration > 0) next = { ...next, duration: message.duration };
                  if (message.height > 0) next = { ...next, width: message.width || next.width, height: message.height };
                }
                list[i] = next;
              }
              recomputeAndSortTabMedia(tabId);
              scheduleSaveSession();
              notifyTabMediaUpdated(tabId);
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_DOM_VIDEO_FOUND': {
          if (!settings.pluginEnabled) {
            sendResponse({ ok: true, disabled: true });
            break;
          }
          const tabId = sender.tab?.id;
          if (tabId != null && Array.isArray(message.videos)) {
            for (const v of message.videos) {
              if (v.url && /^https?:\/\//i.test(v.url)) {
                await addMediaItem(tabId, {
                  url: v.url,
                  mime: v.mime || '',
                  videoTitle: v.videoTitle || '',
                  width: v.width || 0,
                  height: v.height || 0,
                  duration: v.duration || 0,
                  referer: sender.tab?.url || '',
                  source: 'dom'
                });
              }
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_HOOK_DISCOVERY': {
          if (!settings.pluginEnabled) {
            sendResponse({ ok: true, disabled: true });
            break;
          }
          const tabId = sender.tab?.id;
          if (tabId != null) {
            if (message.kind === 'url_discovered' && message.url) {
              // CRITICAL: For cross-origin iframe players, sender.url is the exact iframe player URL (the real Referer/Origin), NOT sender.tab.url!
              const frameUrl = sender.url || sender.tab?.url || '';
              const frameOrigin = safeUrl(frameUrl)?.origin || '';
              await addMediaItem(tabId, {
                url: message.url,
                kind: message.mediaKind || '',
                mime: message.mime || '',
                height: message.height || 0,
                disguised: Boolean(message.disguised),
                pngWrapped: Boolean(message.pngWrapped),
                inlineManifest: message.inlineManifest || '',
                encapsulation: message.encapsulation || '',
                referer: frameUrl,
                origin: frameOrigin,
                source: 'page-hook'
              });
            } else if (message.kind === 'drm_detected') {
              const prevMeta = tabMetaMap[tabId] || {};
              tabMetaMap[tabId] = { ...prevMeta, drm: true, drmSystem: message.keySystem || 'DRM', updatedAt: Date.now() };
              scheduleSaveSession();
            } else if (message.kind === 'mse_tracks_update' && Array.isArray(message.tracks)) {
              const prevMeta = tabMetaMap[tabId] || {};
              tabMetaMap[tabId] = {
                ...prevMeta,
                mseTracks: message.tracks,
                drm: prevMeta.drm || Boolean(message.drm),
                updatedAt: Date.now()
              };
              scheduleSaveSession();
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_DOWNLOAD_BLOB_URL': {
          const blobUrl = message.blobUrl;
          if (!blobUrl) {
            sendResponse({ ok: false, error: '无效的本地缓存地址' });
            break;
          }
          await ensureNativeStatusFresh();
          const titleForFile = cleanVideoTitle(message.videoTitle || 'video');
          const resolvedFilename = ensureMp4Filename(titleForFile || 'video', message.ext || 'mp4');
          const cleanBase = resolvedFilename.replace(/\.mp4$/i, '');

          // If Native Host is connected, save directly to disk without chrome.downloads so external IDM never hijacks it!
          if (nativeStatus.connected) {
            try {
              const resp = await fetch(blobUrl);
              const ab = await resp.arrayBuffer();
              const bytes = new Uint8Array(ab);
              const saveId = `svb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
              await requestNativeWithReply({
                action: 'save_file',
                stage: 'start',
                saveId,
                title: cleanBase,
                downloadDir: settings.downloadDir || ''
              }, 15000);
              const CHUNK_SIZE = 512 * 1024;
              for (let off = 0; off < bytes.length; off += CHUNK_SIZE) {
                const sub = bytes.subarray(off, Math.min(bytes.length, off + CHUNK_SIZE));
                let bin = '';
                for (let i = 0; i < sub.length; i += 0x8000) {
                  bin += String.fromCharCode.apply(null, sub.subarray(i, i + 0x8000));
                }
                await requestNativeWithReply({
                  action: 'save_file',
                  stage: 'chunk',
                  saveId,
                  data: btoa(bin)
                }, 20000);
              }
              const fin = await requestNativeWithReply({
                action: 'save_file',
                stage: 'finish',
                saveId
              }, 15000);
              const taskId = `b_nat_${Date.now().toString(36)}`;
              nativeTasks[taskId] = {
                taskId,
                engine: 'native',
                title: titleForFile || resolvedFilename,
                filename: resolvedFilename,
                url: blobUrl,
                status: 'completed',
                percent: 100,
                speed: '',
                eta: '',
                totalBytes: fin.size || bytes.length,
                sizeText: fin.sizeText || formatBytes(bytes.length),
                filepath: fin.path || '',
                error: '',
                createdAt: Date.now(),
                updatedAt: Date.now()
              };
              trimTasks();
              scheduleSaveSession();
              broadcastTaskUpdate(nativeTasks[taskId]);
              sendResponse({ ok: true, taskId, method: 'native_blob' });
              break;
            } catch {
              // Fall back to chrome.downloads below if native write fails
            }
          }

          const dlRes = await downloadViaBrowser(blobUrl, resolvedFilename, {
            title: titleForFile || resolvedFilename,
            size: message.size || 0,
            kind: message.kind || 'video'
          });
          sendResponse({ ok: true, ...dlRes });
          break;
        }

        case 'VG_CLEAR_TAB_MEDIA': {
          const tabId = message.tabId;
          if (tabId != null) {
            tabMediaMap[tabId] = [];
            scheduleSaveSession();
            notifyTabMediaUpdated(tabId);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_DOWNLOAD_MEDIA': {
          const item = message.item;
          const mode = message.mode || 'auto'; // 'auto' | 'browser' | 'hls' | 'native'
          if (!item || !item.url) {
            sendResponse({ ok: false, error: '无效的媒体地址' });
            break;
          }

          // Always check native engine freshness before routing (prevents MV3 wake-up race that fell back to Chrome Save As / silent video-only m4s!)
          await ensureNativeStatusFresh();

          const titleForFile = cleanVideoTitle(message.videoTitle || item.videoTitle || item.pageTitle || '');
          if (isDuplicateDownloadClick(item.url, titleForFile)) {
            sendResponse({ ok: true, duplicateIgnored: true });
            break;
          }
          const ext = (item.ext || guessExtFromUrlOrMime(item.url, item.mime) || 'mp4').toLowerCase();
          const resolvedFilename = titleForFile
            ? buildTitleFilename(titleForFile, ext, item.url, '')
            : (item.filename || `video.${ext}`);
          const baseTitle = titleForFile || resolvedFilename.replace(/\.[^.]+$/, '');
          const hasNativeFfmpeg = Boolean(nativeStatus.connected && nativeStatus.ffmpeg);
          const hasNativeYtDlp = Boolean(nativeStatus.connected && nativeStatus.ytDlp);

          // 00. Telegram Web K/A & Service-Worker-backed virtual video URLs (e.g. web.telegram.org/k/stream/... or /a/progressive/...):
          // These URLs ONLY exist inside the webpage's Chrome Service Worker (MTProto decrypted chunks)!
          // Any external downloader (Python/yt-dlp/curl) gets HTTP 302. Always stream through page-hook.js -> Native Host save_file!
          const isPageSwStream = isPageServiceWorkerStreamUrl(item.url, item.pageUrl || sender?.tab?.url || '');
          if (isPageSwStream) {
            let targetTabId = sender?.tab?.id;
            if (typeof targetTabId !== 'number') {
              const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
              targetTabId = activeTab?.id;
            }
            if (typeof targetTabId === 'number') {
              const res = await startPageStreamDownload(targetTabId, {
                url: item.url,
                title: titleForFile || baseTitle,
                filename: resolvedFilename,
                size: item.size || 0,
                referer: item.referer || item.pageUrl || sender?.tab?.url || ''
              });
              sendResponse(res);
              break;
            }
          }

          if (mode === 'native') {
            const res = await startNativeDownload({
              url: item.url,
              audioUrl: item.pairedAudioUrl || '',
              referer: item.referer || item.pageUrl || '',
              origin: item.origin || '',
              title: baseTitle,
              size: item.size || item.estimatedSize || 0,
              formatId: message.formatId || settings.defaultQuality || 'best',
              fallbackHlsItem: item.kind === 'hls' ? { ...item, filename: resolvedFilename, videoTitle: titleForFile } : null
            });
            sendResponse(res);
            break;
          }

          // 0. YouTube & Bilibili split-stream protection:
          // - YouTube googlevideo.com URLs are 1-second video/audio chunks that expire or have no audio!
          // - Bilibili bilivideo.com `.m4s` (or any video stream on bilibili.com/video/bangumi) is ALWAYS video-only without audio!
          // ALWAYS route through yt-dlp+ffmpeg via pageUrl (or exact paired audio+video ffmpeg_mux) so output ALWAYS has sound & never triggers Chrome Save As!
          const isYoutubeChunk = /googlevideo\.com\/videoplayback/i.test(item.url || '') ||
            /(?:youtube\.com\/watch|youtube\.com\/shorts|youtu\.be\/)/i.test(item.pageUrl || '');
          if (mode === 'auto' && isYoutubeChunk && item.pageUrl && /^https?:\/\//i.test(item.pageUrl)) {
            if (hasNativeYtDlp) {
              const res = await startNativeDownload({
                url: item.pageUrl,
                referer: item.pageUrl,
                title: baseTitle,
                size: item.size || 0,
                formatId: settings.defaultQuality || 'best'
              });
              sendResponse(res);
              break;
            } else {
              sendResponse({
                ok: false,
                error: 'YouTube 为加密音画分离分片流，需要连接本地引擎（yt-dlp + ffmpeg）才能完整解析并合并音画。请运行安装脚本（Mac: native-host/install-mac.command，Win: native-host\\install.ps1）！'
              });
              break;
            }
          }

          const isBiliTarget = /(?:bilibili\.com\/(?:video|bangumi|cheese)|b23\.tv)/i.test(item.pageUrl || '') ||
            isBilibiliVideoM4sUrl(item.url || '');
          if (mode === 'auto' && isBiliTarget && item.kind !== 'audio') {
            // Find matching audio track in current tab first for ultra-fast direct ffmpeg_mux
            let biliAudio = item.pairedAudioUrl || '';
            if (!biliAudio) {
              const tabIdForAudio = sender?.tab?.id;
              const listsToSearch = typeof tabIdForAudio === 'number'
                ? [tabMediaMap[tabIdForAudio] || []]
                : Object.values(tabMediaMap).filter((arr) => Array.isArray(arr) && arr.some((x) => x.pageUrl === item.pageUrl));
              const audioCand = listsToSearch
                .flat()
                .filter((x) => (x.kind === 'audio' || isBilibiliAudioM4sUrl(x.url)) && !x.isAd && x.url !== item.url)
                .sort((a, b) => (b.size || 0) - (a.size || 0))[0];
              if (audioCand) biliAudio = audioCand.url;
            }

            if (hasNativeFfmpeg && biliAudio) {
              // Fastest path: already have both 4K/1080P video.m4s + audio.m4s -> direct 2-input ffmpeg lossless mux!
              const res = await startNativeDownload({
                url: item.url,
                audioUrl: biliAudio,
                decoderMode: 'ffmpeg_mux',
                referer: item.referer || item.pageUrl || 'https://www.bilibili.com/',
                origin: 'https://www.bilibili.com',
                title: baseTitle,
                size: item.size || 0
              });
              sendResponse(res);
              break;
            }
            if (hasNativeYtDlp && hasNativeFfmpeg && item.pageUrl && /^https?:\/\//i.test(item.pageUrl)) {
              // Full Bilibili page extraction with browser Cookie -> guaranteed 4K/1080P60 + audio merged into MP4!
              const res = await startNativeDownload({
                url: item.pageUrl,
                referer: item.pageUrl,
                title: baseTitle,
                size: item.size || 0,
                formatId: settings.defaultQuality || 'best'
              });
              sendResponse(res);
              break;
            }
            const diagReason = !nativeStatus.connected
              ? `本地引擎未连上（${nativeStatus.error || '请双击 native-host 里的 双击安装本地引擎.bat'}）`
              : (!hasNativeFfmpeg ? '已连上本地引擎，但未检测到 ffmpeg（请确认 native-host/bin/ffmpeg.exe 存在）'
                : (!hasNativeYtDlp ? '已连上本地引擎，但未检测到 yt-dlp（请重新运行安装脚本）' : '缺少音轨信息'));
            sendResponse({
              ok: false,
              error: `B站 4K/1080P 为音画分离流，直接下视频轨会没有声音！当前原因：${diagReason}`
            });
            break;
          }

          // 0b. Pornhub (P站) & Pinterest:
          // - On Pinterest, pinimg.com fMP4 HLS playlists (V_HLSV3_MOBILE / ftypiso6+moof) trigger yt-dlp's
          //   "ERROR: The downloaded file is empty" bug when assembling byte-range fMP4 fragments!
          //   Route Pinterest HLS DIRECTLY to ffmpeg_remux (or offscreen 16-thread fallback) so it downloads
          //   video+audio into a clean MP4 in ~1-2 seconds with ZERO .part-Frag garbage!
          const isPornhubPage = /pornhub\.com\/view_video/i.test(item.pageUrl || '');
          const isPinterestHost = /(?:pinterest\.|pinimg\.com)/i.test(item.url || '') || /pinterest\./i.test(item.pageUrl || '');
          if (mode === 'auto' && isPornhubPage && item.kind === 'hls' && hasNativeYtDlp) {
            const hlsPayload = { ...item, filename: resolvedFilename, videoTitle: titleForFile };
            const res = await startNativeDownload({
              url: item.url,
              referer: item.referer || item.pageUrl || '',
              origin: item.origin || '',
              title: baseTitle,
              size: item.estimatedSize || item.size || 0,
              fallbackHlsItem: hlsPayload
            });
            sendResponse(res);
            break;
          }
          if (mode === 'auto' && isPinterestHost && item.kind === 'hls') {
            const hlsPayload = { ...item, filename: resolvedFilename, videoTitle: titleForFile };
            if (hasNativeFfmpeg) {
              const res = await startNativeDownload({
                url: item.url,
                decoderMode: 'ffmpeg_remux',
                referer: item.referer || item.pageUrl || 'https://www.pinterest.com/',
                origin: 'https://www.pinterest.com',
                title: baseTitle,
                size: item.estimatedSize || item.size || 0,
                fallbackHlsItem: hlsPayload
              });
              sendResponse(res);
            } else {
              const res = await startOffscreenHlsDownload(hlsPayload);
              sendResponse(res);
            }
            break;
          }

          // 1. HLS (.m3u8, disguised HLS, JS-decrypted Blob M3U8, or PNG-wrapped HLS)
          if (mode === 'hls' || (mode === 'auto' && item.kind === 'hls')) {
            const hlsPayload = { ...item, filename: resolvedFilename, videoTitle: titleForFile };
            const isTrueInlineOnly = Boolean(item.inlineManifest && !/^https?:\/\/.+\.m3u8/i.test(item.url || ''));
            const backgroundBookmark = backgroundBookmarkTabs.has(sender.tab?.id) && sender.tab?.active === false;
            // PNG-wrapped HLS or pure in-memory Blob M3U8 MUST use offscreen-hls unwrapper (and saves directly via Native Host when connected!)
            if (item.pngWrapped || isTrueInlineOnly) {
              const res = await startOffscreenHlsDownload(hlsPayload);
              sendResponse(res);
            } else if (hasNativeYtDlp || (backgroundBookmark && hasNativeFfmpeg)) {
              // A verified bookmark stream already has a playlist URL that FFmpeg can open directly.
              const res = await startNativeDownload({
                url: item.url,
                decoderMode: backgroundBookmark && hasNativeFfmpeg ? 'ffmpeg_remux' : '',
                referer: item.referer || item.pageUrl || '',
                origin: item.origin || '',
                title: baseTitle,
                size: item.estimatedSize || item.size || 0,
                backgroundBookmarkStream: backgroundBookmark,
                fallbackHlsItem: hlsPayload
              });
              sendResponse(res);
            } else {
              const res = await startOffscreenHlsDownload(hlsPayload);
              sendResponse(res);
            }
            break;
          }

          // 2. DASH (.mpd)
          if (mode === 'auto' && item.kind === 'dash') {
            if (hasNativeYtDlp) {
              const res = await startNativeDownload({
                url: item.url,
                referer: item.referer || item.pageUrl || '',
                title: baseTitle,
                size: item.estimatedSize || item.size || 0
              });
              sendResponse(res);
            } else {
              sendResponse({ ok: false, error: 'MPD(DASH) 流媒体需要本地引擎（yt-dlp + ffmpeg）才能解码合并为 MP4。' });
            }
            break;
          }

          // 3. Split Video + Audio tracks (Bilibili / YouTube DASH m4s / fMP4 / WebM):
          // CRITICAL: Never silently download a video-only m4s track without audio!
          // 3a. Look up paired audio (either already on item or live from current tab's sniffed list)
          let pairedAudio = item.pairedAudioUrl || '';
          if (!pairedAudio && (ext === 'm4s' || isBilibiliVideoM4sUrl(item.url) || isSplitDashSiteUrl(item.pageUrl || ''))) {
            const tabIdForAudio = sender?.tab?.id;
            const listsToSearch = typeof tabIdForAudio === 'number'
              ? [tabMediaMap[tabIdForAudio] || []]
              : Object.values(tabMediaMap).filter((arr) => Array.isArray(arr) && arr.some((x) => x.pageUrl === item.pageUrl));
            const audioCand = listsToSearch
              .flat()
              .filter((x) => x.kind === 'audio' && !x.isAd && x.url !== item.url)
              .sort((a, b) => (b.size || 0) - (a.size || 0))[0];
            if (audioCand) pairedAudio = audioCand.url;
          }

          // 3b. If we have BOTH video and audio track AND local ffmpeg -> instant lossless mux with audio!
          if (mode === 'auto' && pairedAudio && hasNativeFfmpeg) {
            const res = await startNativeDownload({
              url: item.url,
              audioUrl: pairedAudio,
              decoderMode: 'ffmpeg_mux',
              referer: item.referer || item.pageUrl || '',
              origin: item.origin || '',
              title: baseTitle,
              size: item.size || 0
            });
            sendResponse(res);
            break;
          }

          // 3c. If this is Bilibili/YouTube split video-only track (e.g. .m4s) and we didn't pair audio yet,
          // automatically delegate the PAGE URL to yt-dlp + ffmpeg so the output ALWAYS has full audio + video!
          const isSplitVideoOnly = isBilibiliVideoM4sUrl(item.url) ||
            (ext === 'm4s' && isSplitDashSiteUrl(item.pageUrl || ''));
          if (mode === 'auto' && isSplitVideoOnly) {
            if (hasNativeYtDlp && hasNativeFfmpeg && item.pageUrl && /^https?:\/\//i.test(item.pageUrl)) {
              const res = await startNativeDownload({
                url: item.pageUrl,
                referer: item.pageUrl,
                title: baseTitle,
                size: item.size || 0,
                formatId: settings.defaultQuality || 'best'
              });
              sendResponse(res);
              break;
            }
            if (!hasNativeFfmpeg) {
              sendResponse({
                ok: false,
                error: 'B站/YouTube 为音画分离流，需要连接本地引擎（ffmpeg）才能合并声音。请运行安装脚本（Mac: native-host/install-mac.command，Win: native-host\\install.ps1）后即可自动下载带声音的完整 MP4！'
              });
              break;
            }
          }

          // 4. Non-MP4 containers (HTTP-FLV, WebM, MKV, TS, MOV, AVI) -> auto lossless remux to .mp4 via local ffmpeg!
          const needsRemuxToMp4 = item.kind === 'flv' || ['flv', 'f4v', 'webm', 'mkv', 'ts', 'm4s', 'mov', 'avi'].includes(ext);
          if (mode === 'auto' && needsRemuxToMp4 && hasNativeFfmpeg) {
            const res = await startNativeDownload({
              url: item.url,
              decoderMode: 'ffmpeg_remux',
              referer: item.referer || item.pageUrl || '',
              origin: item.origin || '',
              tabId: sender?.tab?.id,
              title: baseTitle,
              size: item.size || 0
            });
            sendResponse(res);
            break;
          }

          // 5. Standard progressive MP4 / direct audio:
          // ALWAYS prefer local 12-thread IDM downloader when native engine is connected!
          // Benefits: (a) 12x parallel full-bandwidth speed, (b) NEVER triggers Chrome's "Save As" folder prompt,
          // (c) saves cleanly into Downloads/VideoGrab, (d) immune to Range-403 anti-hotlink CDNs!
          if (mode === 'auto' && nativeStatus.connected && (item.kind === 'video' || item.kind === 'audio')) {
            const res = await startNativeDownload({
              url: item.url,
              decoderMode: 'range_direct',
              referer: item.referer || item.pageUrl || '',
              origin: item.origin || '',
              tabId: sender?.tab?.id,
              title: baseTitle,
              size: item.size || 0
            });
            sendResponse(res);
            break;
          }
          const dlRes = await downloadViaBrowser(item.url, resolvedFilename, {
            title: titleForFile || resolvedFilename,
            size: item.size || 0,
            kind: item.kind,
            referer: item.referer || item.pageUrl || '',
            origin: item.origin || ''
          });
          sendResponse({ ok: true, ...dlRes });
          break;
        }

        case 'VG_ENSURE_REFERER_RULE': {
          await ensureRefererRuleForHost(message.url, message.referer, message.origin || '');
          sendResponse({ ok: true });
          break;
        }

        case 'VG_PAGE_STREAM_EVENT': {
          const result = await handlePageStreamEvent(message);
          sendResponse(result || { ok: true });
          break;
        }

        case 'VG_PREWARM_PAGE': {
          const targetUrl = message.url || sender?.tab?.url || '';
          if (targetUrl) {
            maybePrewarmYoutubeUrl(targetUrl);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_NATIVE_PING': {
          const status = await pingNativeHost();
          sendResponse({ ok: true, status });
          break;
        }

        case 'VG_NATIVE_PROBE': {
          const url = message.url;
          if (!url) {
            sendResponse({ ok: false, error: '缺少网页地址' });
            break;
          }
          const cookieHeader = await getCookieHeaderForUrls([url, message.referer || '']);
          const res = await requestNativeWithReply({
            action: 'probe',
            url,
            referer: message.referer || '',
            cookieHeader,
            userAgent: navigator.userAgent || '',
            cookiesBrowser: message.cookiesBrowser ?? settings.cookiesBrowser ?? ''
          }, 60000);
          sendResponse({ ok: true, info: res.info });
          break;
        }

        case 'VG_NATIVE_DOWNLOAD_PAGE': {
          await ensureNativeStatusFresh();
          const cleanT = cleanVideoTitle(message.title || '');
          if (isDuplicateDownloadClick(message.url, cleanT)) {
            sendResponse({ ok: true, duplicateIgnored: true });
            break;
          }
          // Telegram Web K/A page URLs MUST NEVER go to yt-dlp (they return HTTP 302 or login page)!
          // Always route straight into the page's Service Worker stream extractor!
          if (/web\.telegram\.org/i.test(message.url || '') || /web\.telegram\.org/i.test(message.referer || '')) {
            let targetTabId = sender?.tab?.id;
            if (typeof targetTabId !== 'number') {
              const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
              targetTabId = activeTab?.id;
            }
            if (typeof targetTabId === 'number') {
              const res = await startPageStreamDownload(targetTabId, {
                url: message.url,
                title: cleanT || 'telegram_video',
                filename: ensureMp4Filename(cleanT || 'telegram_video', 'mp4'),
                size: message.size || 0,
                referer: message.referer || sender?.tab?.url || ''
              });
              sendResponse(res);
              break;
            }
          }
          const res = await startNativeDownload({
            url: message.url,
            referer: message.referer || '',
            title: cleanT,
            size: message.size || 0,
            formatId: message.formatId || settings.defaultQuality || 'best',
            downloadDir: message.downloadDir || settings.downloadDir || '',
            cookiesBrowser: message.cookiesBrowser ?? settings.cookiesBrowser ?? ''
          });
          sendResponse(res);
          break;
        }

        case 'VG_OFFSCREEN_HLS_PROGRESS': {
          const taskId = message.taskId;
          if (taskId && nativeTasks[taskId]) {
            nativeTasks[taskId] = {
              ...nativeTasks[taskId],
              ...(message.task || {}),
              updatedAt: Date.now()
            };
            scheduleSaveSession();
            broadcastTaskUpdate(nativeTasks[taskId]);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_OFFSCREEN_HLS_BLOB_READY': {
          const taskId = message.taskId;
          const cleanName = ensureMp4Filename(message.filename || 'video', 'mp4');
          const cleanBase = cleanName.replace(/\.mp4$/i, '');

          // CRITICAL: If Native Host is connected, stream the merged Blob directly to disk via Native Host!
          // This completely bypasses chrome.downloads.download(), so:
          // (1) Third-party IDM extension NEVER hijacks the download or pops up IDM windows!
          // (2) Chrome's "Ask where to save each file" dialog NEVER pops up!
          await ensureNativeStatusFresh();
          if (nativeStatus.connected && message.blobUrl) {
            try {
              const resp = await fetch(message.blobUrl);
              const ab = await resp.arrayBuffer();
              const bytes = new Uint8Array(ab);
              const saveId = `sv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
              await requestNativeWithReply({
                action: 'save_file',
                stage: 'start',
                saveId,
                title: cleanBase,
                downloadDir: settings.downloadDir || ''
              }, 15000);

              // Stream in 1.5MB base64 chunks (safe under Native Messaging 1MB/32MB limits)
              const CHUNK_SIZE = 512 * 1024;
              for (let off = 0; off < bytes.length; off += CHUNK_SIZE) {
                const sub = bytes.subarray(off, Math.min(bytes.length, off + CHUNK_SIZE));
                let bin = '';
                for (let i = 0; i < sub.length; i += 0x8000) {
                  bin += String.fromCharCode.apply(null, sub.subarray(i, i + 0x8000));
                }
                await requestNativeWithReply({
                  action: 'save_file',
                  stage: 'chunk',
                  saveId,
                  data: btoa(bin)
                }, 20000);
              }
              const fin = await requestNativeWithReply({
                action: 'save_file',
                stage: 'finish',
                saveId
              }, 15000);

              if (taskId && nativeTasks[taskId]) {
                nativeTasks[taskId] = {
                  ...nativeTasks[taskId],
                  status: 'completed',
                  percent: 100,
                  eta: '',
                  speed: '',
                  filepath: fin.path || '',
                  totalBytes: fin.size || message.sizeBytes || nativeTasks[taskId].totalBytes,
                  sizeText: fin.sizeText || message.sizeText || nativeTasks[taskId].sizeText,
                  updatedAt: Date.now()
                };
                scheduleSaveSession();
                broadcastTaskUpdate(nativeTasks[taskId]);
              }
              sendResponse({ ok: true, savedViaNative: true });
              break;
            } catch {
              // Fall back to chrome.downloads below if native streaming fails
            }
          }

          pendingUrlNames.set(message.blobUrl, cleanName);
          setTimeout(() => pendingUrlNames.delete(message.blobUrl), 60000);
          chrome.downloads.download(
            {
              url: message.blobUrl,
              filename: cleanName,
              saveAs: false,
              conflictAction: 'uniquify'
            },
            (downloadId) => {
              if (downloadId != null) {
                forcedDownloadNames.set(downloadId, cleanName);
              }
              if (!taskId || !nativeTasks[taskId]) return;
              if (chrome.runtime.lastError) {
                nativeTasks[taskId] = {
                  ...nativeTasks[taskId],
                  status: 'error',
                  error: chrome.runtime.lastError.message,
                  updatedAt: Date.now()
                };
              } else {
                nativeTasks[taskId] = {
                  ...nativeTasks[taskId],
                  downloadId,
                  status: 'completed',
                  percent: 100,
                  eta: '',
                  totalBytes: message.sizeBytes || nativeTasks[taskId].totalBytes,
                  sizeText: message.sizeText || nativeTasks[taskId].sizeText,
                  updatedAt: Date.now()
                };
              }
              scheduleSaveSession();
              broadcastTaskUpdate(nativeTasks[taskId]);
            }
          );
          sendResponse({ ok: true });
          break;
        }

        case 'VG_NATIVE_CANCEL_TASK': {
          const task = message.taskId ? nativeTasks[message.taskId] : null;
          if (task) {
            const pgSt = activePageStreamSaves.get(message.taskId);
            if (pgSt) {
              pgSt.aborted = true;
              activePageStreamSaves.delete(message.taskId);
              if (typeof pgSt.tabId === 'number') {
                chrome.tabs.sendMessage(pgSt.tabId, {
                  type: 'VG_CANCEL_PAGE_STREAM_FETCH',
                  taskId: message.taskId
                }).catch(() => {});
              }
              if (pgSt.saveId) {
                // Keep partial file on disk when user pauses/cancels mid-download so「断点续传」can resume later!
                const keepPartial = Boolean(task.downloadedBytes && task.downloadedBytes > 0);
                try { sendNative({ action: 'save_file', stage: 'abort', saveId: pgSt.saveId, keepPartial }); } catch {}
              }
            } else if (task.engine === 'browser' && task.downloadId != null) {
              chrome.downloads.cancel(task.downloadId).catch(() => {});
            } else if (task.engine === 'hls') {
              chrome.runtime.sendMessage({
                target: 'offscreen',
                type: 'VG_OFFSCREEN_CANCEL_HLS',
                taskId: message.taskId
              }).catch(() => {});
            } else {
              try {
                sendNative({ action: 'cancel', taskId: message.taskId });
              } catch {}
            }
            task.status = 'cancelled';
            scheduleSaveSession();
            broadcastTaskUpdate(task);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'VG_NATIVE_OPEN_FOLDER': {
          const res = await openDownloadFolderOrFile(message);
          sendResponse(res);
          break;
        }

        case 'VG_RESUME_OR_RETRY_TASK': {
          const taskId = message.taskId;
          const task = taskId ? nativeTasks[taskId] : null;
          if (!task || !task.url) {
            sendResponse({ ok: false, error: '找不到该下载任务的原始地址' });
            break;
          }
          await ensureNativeStatusFresh();
          const isPageSw = Boolean(task.isPageStream) || isPageServiceWorkerStreamUrl(task.url, task.referer || '');
          if (isPageSw) {
            // Find the original Telegram tab (or any open web.telegram.org tab) so we can resume seamlessly!
            let targetTabId = null;
            if (typeof task.tabId === 'number') {
              try {
                const existing = await chrome.tabs.get(task.tabId);
                if (existing && existing.id != null) targetTabId = existing.id;
              } catch {}
            }
            if (targetTabId == null) {
              const allTabs = await chrome.tabs.query({});
              const tgTab = allTabs.find((tb) => /web\.telegram\.org/i.test(tb.url || ''))
                || allTabs.find((tb) => tb.active);
              targetTabId = tgTab?.id ?? null;
            }
            if (targetTabId == null) {
              sendResponse({ ok: false, error: '请先打开对应的 Telegram 网页标签页，再点「继续」续传' });
              break;
            }
            try {
              const res = await startPageStreamDownload(targetTabId, {
                url: task.url,
                title: task.title || task.filename || 'video',
                filename: task.filename || `${task.title || 'video'}.mp4`,
                size: task.totalBytes || 0,
                referer: task.referer || '',
                existingTaskId: taskId,
                resumePath: task.filepath || ''
              });
              sendResponse(res);
            } catch (err) {
              sendResponse({ ok: false, error: `续传启动失败（请确认对应网页已刷新未关闭）：${err?.message || err}` });
            }
            break;
          }

          if (task.engine === 'hls') {
            const res = await startOffscreenHlsDownload({
              url: task.url,
              referer: task.referer || '',
              origin: task.origin || '',
              videoTitle: task.title || 'video',
              filename: task.filename || `${task.title || 'video'}.mp4`
            }, task.title || 'video');
            sendResponse(res);
            break;
          }

          // Standard Native Host (yt-dlp / range_direct / ffmpeg_mux): yt-dlp & range automatically continue or re-download cleanly!
          const res = await startNativeDownload({
            existingTaskId: taskId,
            url: task.url,
            audioUrl: task.audioUrl || '',
            referer: task.referer || '',
            origin: task.origin || '',
            title: task.title || '',
            size: task.totalBytes || 0,
            formatId: task.formatId || settings.defaultQuality || 'best',
            fallbackHlsItem: task.fallbackHlsItem || null
          });
          sendResponse(res);
          break;
        }

        case 'VG_CLEAR_FINISHED_TASKS': {
          for (const [id, t] of Object.entries(nativeTasks)) {
            if (['completed', 'error', 'cancelled', 'interrupted'].includes(t.status)) {
              delete nativeTasks[id];
            }
          }
          scheduleSaveSession();
          sendResponse({
            ok: true,
            tasks: getSortedTasks()
          });
          break;
        }

        case 'VG_UPDATE_SETTINGS': {
          const wasEnabled = Boolean(settings.pluginEnabled);
          settings = { ...settings, ...(message.settings || {}) };
          await chrome.storage.local.set({ vg_settings: settings });
          updateGlobalBadgeForPowerState();
          const tabs = await chrome.tabs.query({});
          for (const t of tabs) {
            if (t.id != null) {
              chrome.tabs.sendMessage(t.id, { type: 'VG_SETTINGS_UPDATED', settings }).catch(() => {});
              // When turning ON, immediately prewarm active/open supported video tab so clicking Download is instant!
              if (!wasEnabled && settings.pluginEnabled && t.active && t.url) {
                maybePrewarmYoutubeUrl(t.url, t.id);
              }
            }
          }
          sendResponse({ ok: true, settings });
          break;
        }

        case 'VG_OPEN_POPUP_OR_HELP': {
          if (message.tab === 'hls' && message.item) {
            await startOffscreenHlsDownload(message.item);
          }
          sendResponse({ ok: true });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
