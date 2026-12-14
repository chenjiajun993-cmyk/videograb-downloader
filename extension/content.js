/* VideoGrab IDM - Content Script (IDM-style Shadow DOM Floating Bar + Smart Title Picker) */

(function () {
  if (window.__VG_IDM_LOADED__) return;
  window.__VG_IDM_LOADED__ = true;

  let pluginEnabled = false;
  let enabled = false;
  let sniffedItems = [];
  let nativeConnected = false;
  let activeVideo = null;
  let dismissedForPage = false;

  // Track user's mouse text selection on the page so selecting a title auto-fills the filename
  let lastSelectedTitle = '';
  let cachedCandidates = [];

  // Shadow DOM refs
  let hostEl = null;
  let shadowRoot = null;
  let barEl = null;
  let dropdownEl = null;
  let metaPillEl = null;
  let badgeEl = null;
  let toastEl = null;
  let toastTimer = null;
  let dropdownOpen = false;
  let barHover = false;
  let pinnedVideo = null;       // User explicitly hovered or clicked a video -> hold onto it cleanly
  let lastVideoSwitchAt = 0;    // Hysteresis timestamp to stop jittery hopping on Pinterest / feed grids
  let scanDebounceTimer = null;

  // Pending download action awaiting title confirmation inside the inline picker
  let pendingDownloadAction = null; // { label, metaText, onConfirm(chosenTitle) }

  let lastSentMetaKey = '';

  const MIN_VIDEO_W = 200;
  const MIN_VIDEO_H = 120;

  const CJK_RE = /[\u4e00-\u9fff]/;
  const AD_TEXT_RE = /(澳门|葡京|威尼斯人|新葡京|开元棋牌|彩票|博彩|娱乐城|捕鱼|棋牌|代理|充值|首存|返水|提现|注册送|免费领|扫码下载|下载APP|APP下载|点击进入|立即下载|官方正版|贴片广告|赞助商|广告合作|商务合作|联系客服|微信号|QQ群|TG群|电报群|永久地址|最新地址|防走丢|回家地址|福利导航)/i;

  // Safe wrapper for chrome.runtime.sendMessage:
  // When the extension is reloaded in chrome://extensions/, already-open tabs lose chrome.runtime.id
  // ("Extension context invalidated" / chrome.runtime becomes undefined). Never throw uncaught TypeErrors!
  function isExtensionContextAlive() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function safeSendMessage(payload, callback) {
    if (!isExtensionContextAlive()) {
      if (typeof callback === 'function') {
        try {
          callback(null, new Error('扩展刚已刷新，请刷新当前网页后重试'));
        } catch {}
      }
      return;
    }
    try {
      if (typeof callback === 'function') {
        chrome.runtime.sendMessage(payload, (res) => {
          const err = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome.runtime.lastError : null;
          callback(res, err || null);
        });
      } else {
        const maybePromise = chrome.runtime.sendMessage(payload);
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(() => {});
        }
      }
    } catch (e) {
      if (typeof callback === 'function') {
        try {
          callback(null, e);
        } catch {}
      }
    }
  }

  // ---------- Utils ----------

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(val >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatDuration(sec) {
    if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatKindBadge(kind, ext) {
    if (kind === 'hls') return 'M3U8';
    if (kind === 'dash') return 'DASH';
    if (kind === 'audio') return (ext || 'AUDIO').toUpperCase();
    return (ext || 'MP4').toUpperCase();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function cleanVideoTitle(raw) {
    let t = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    const suffixes = [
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
    for (const re of suffixes) {
      t = t.replace(re, '').trim();
    }
    // Strip trailing file extension if user accidentally copied one
    t = t.replace(/\.(mp4|m4v|webm|ts|mkv|flv|m3u8)$/i, '').trim();
    return t;
  }

  function isNoiseTitleText(txt) {
    if (!txt) return true;
    const s = txt.trim();
    if (s.length < 2 || s.length > 140) return true;
    if (AD_TEXT_RE.test(s)) return true;
    if (/^https?:\/\//i.test(s)) return true;
    if (/^[\d:.\s/\-万亿kKmM次播放观看点赞收藏评论分享秒分时年月日]+$/.test(s)) return true;
    if (/^(播放|暂停|静音|全屏|倍速|清晰度|画质|自动|标清|高清|超清|原画|1080P|720P|480P|360P|4K|下载|分享|收藏|点赞|投币|转发|关注|举报|登录|注册|首页|搜索|更多|展开|收起|广告|跳过广告|跳过|正在播放|相关推荐|猜你喜欢|热门视频|最新视频|切换线路|线路\d+|播放源|报错|刷新|Play|Pause|Mute|Fullscreen|Settings|Download|Share|Like|Subscribe|Follow|Login|Sign in|Home|Search|Menu)$/i.test(s)) {
      return true;
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('#videograb-idm-host')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 12 && r.height > 8;
  }

  function findPlayerAnchorBox(videoEl) {
    if (videoEl && document.contains(videoEl)) {
      const r = videoEl.getBoundingClientRect();
      if (r.width >= 150 && r.height >= 100) return r;
    }
    // Many Chinese video sites embed the player in a large <iframe> on the top page
    let bestIframeRect = null;
    let bestArea = 0;
    const iframes = document.querySelectorAll('iframe');
    for (const f of iframes) {
      if (!isElementVisible(f)) continue;
      const r = f.getBoundingClientRect();
      if (r.width >= 300 && r.height >= 180) {
        const area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          bestIframeRect = r;
        }
      }
    }
    return bestIframeRect;
  }

  function getDirectOrLeafText(el) {
    // Prefer full `title` attribute if text is visually truncated
    const attrTitle = (el.getAttribute('title') || '').trim();
    const inner = (el.innerText || el.textContent || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (attrTitle && attrTitle.length >= inner.length && attrTitle.length <= 140) {
      return attrTitle;
    }
    return inner;
  }

  /**
   * Collect ranked candidate titles on the page, heavily favoring:
   *  - Chinese text (中文)
   *  - Positioned directly at the bottom-left below the video player OR directly above the video player
   *  - Heading tags (h1/h2/h3) & title-like classes, while aggressively rejecting banner/ad blocks
   */
  function collectTitleCandidates(videoEl) {
    const vRect = findPlayerAnchorBox(videoEl);
    const results = [];
    const textMap = new Map(); // normalized text -> best candidate record

    function addCandidate(rawText, score, sourceTag) {
      const cleaned = cleanVideoTitle(rawText);
      if (isNoiseTitleText(cleaned)) return;
      // Extra boost for Chinese text since user specifically wants Chinese webpage video titles
      const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
      const cjkBonus = cjkCount >= 4 ? 55 : cjkCount >= 2 ? 32 : cjkCount >= 1 ? 15 : -10;
      const finalScore = score + cjkBonus;

      const prev = textMap.get(cleaned);
      if (!prev || finalScore > prev.score) {
        textMap.set(cleaned, { text: cleaned, score: finalScore, source: sourceTag });
      }
    }

    // 0. If the user currently highlighted text with mouse, always put it at the very top!
    const liveSel = getLiveSelectionText();
    if (liveSel) {
      lastSelectedTitle = liveSel;
    }
    if (lastSelectedTitle) {
      addCandidate(lastSelectedTitle, 500, '已选中文字');
    }

    // 1. High-precision site-specific selectors
    const siteSelectors = [
      'h1.video-title',
      '.video-info-title h1',
      '.video-info-title-inner h1',
      'ytd-watch-metadata h1 yt-formatted-string',
      '#title h1 yt-formatted-string',
      'h1.ytd-video-primary-info-renderer',
      '[data-e2e="video-desc"]',
      '.video-title',
      '.player-title',
      '.module-info-heading h1',
      '.detail-title',
      '.vod-title',
      '.fed-part-eone'
    ];
    for (const sel of siteSelectors) {
      try {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          if (!isElementVisible(el)) continue;
          addCandidate(getDirectOrLeafText(el), 180, '标题节点');
        }
      } catch {}
    }

    // 2. Spatial scan across the visible page around the video player (works even across sibling wrappers & ad banners!)
    const scanSel = 'h1, h2, h3, h4, [class*="title" i], [id*="title" i], [class*="name" i], [class*="desc" i], [class*="caption" i], [class*="subject" i], [class*="head" i], p, span, div, a';
    const allNodes = document.querySelectorAll(scanSel);
    const maxScan = Math.min(allNodes.length, 650);

    for (let i = 0; i < maxScan; i++) {
      const el = allNodes[i];
      if (!isElementVisible(el)) continue;
      if (videoEl && (el.contains(videoEl) || videoEl.contains(el))) continue;
      if (el.closest('nav, footer, button, script, style, .vg-wrap')) continue;
      // Skip large wrapper containers; only keep leaf-ish text elements
      if (el.children.length > 3) continue;

      const raw = getDirectOrLeafText(el);
      if (!raw || raw.length < 3 || raw.length > 140) continue;

      const clsAndId = `${el.className || ''} ${el.id || ''} ${el.getAttribute('data-e2e') || ''}`.toLowerCase();
      // Reject ad / banner / recommend / sidebar / comment / button elements
      if (/(^|[\s_-])(ad|ads|adv|banner|sponsor|promo|popup|float|recommend|related|sidebar|hot-list|rank|comment|reply|danmaku|barrage|footer|copyright|login|register|nav|menu|breadcrumb|crumb)([\s_-]|$)/i.test(clsAndId)) {
        continue;
      }

      const r = el.getBoundingClientRect();
      const tag = el.tagName.toUpperCase();
      const style = window.getComputedStyle(el);
      const fontSize = parseFloat(style.fontSize) || 14;
      const fontWeight = parseInt(style.fontWeight, 10) || 400;

      // Skip if this is a link pointing to an external ad domain
      if (tag === 'A' && el.href) {
        try {
          const linkHost = new URL(el.href, location.href).host;
          if (linkHost && linkHost !== location.host) continue;
        } catch {}
      }

      let score = 0;
      let posLabel = '页面文字';

      if (vRect) {
        // Horizontal alignment check relative to the video player box
        const overlapX = Math.min(r.right, vRect.right + 80) - Math.max(r.left, vRect.left - 80);
        if (overlapX <= 0) continue;

        const leftDelta = Math.abs(r.left - vRect.left);

        if (r.top >= vRect.bottom - 35 && r.top <= vRect.bottom + 260) {
          // Directly BELOW the video player (especially bottom-left!)
          const distY = Math.max(0, r.top - vRect.bottom);
          const bottomLeftBonus = leftDelta <= 120 ? 75 : (r.left < vRect.left + vRect.width * 0.45 ? 45 : 10);
          score += 95 + bottomLeftBonus - distY * 0.25;
          posLabel = '视频左下角';
        } else if (r.bottom <= vRect.top + 35 && r.bottom >= vRect.top - 260) {
          // Directly ABOVE the video player
          const distY = Math.max(0, vRect.top - r.bottom);
          const alignBonus = leftDelta <= 160 ? 50 : 20;
          score += 85 + alignBonus - distY * 0.25;
          posLabel = '视频正上方';
        } else if (r.top >= vRect.top - 10 && r.bottom <= vRect.bottom + 10 && r.top >= vRect.top + vRect.height * 0.55) {
          // Inside lower-left overlay of player (common on short-video sites)
          score += 55 + (leftDelta <= 120 ? 30 : 0);
          posLabel = '视频左下角';
        } else {
          // Too far from video player: only keep if it's an H1/H2
          if (tag !== 'H1' && tag !== 'H2') continue;
          score += 20;
        }
      } else {
        // No video rect available (e.g. player is inside cross-origin iframe): rely on H1/H2/title semantics
        if (tag !== 'H1' && tag !== 'H2' && tag !== 'H3' && !/(title|name|subject|heading)/i.test(clsAndId)) {
          continue;
        }
        score += 40;
      }

      if (tag === 'H1') score += 80;
      else if (tag === 'H2') score += 55;
      else if (tag === 'H3' || tag === 'H4') score += 35;

      if (/(video[-_]?title|title|headline|subject|caption|vod[-_]?name)/i.test(clsAndId)) {
        score += 48;
      }

      score += Math.min(40, Math.max(0, (fontSize - 13) * 3.5));
      if (fontWeight >= 600) score += 16;

      // Natural title length sweet spot (6 ~ 65 chars)
      if (raw.length >= 6 && raw.length <= 65) score += 20;
      else if (raw.length < 4) score -= 25;

      addCandidate(raw, score, posLabel);
    }

    // 3. Lowest-priority fallback: cleaned document.title (marked clearly so user knows)
    const docTitle = cleanVideoTitle(document.title);
    if (docTitle && !isNoiseTitleText(docTitle)) {
      addCandidate(docTitle, 10, '网页标签名');
    }

    for (const rec of textMap.values()) {
      results.push(rec);
    }
    results.sort((a, b) => b.score - a.score);
    cachedCandidates = results.slice(0, 8);
    return cachedCandidates;
  }

  function extractBestTitle(videoEl) {
    const list = collectTitleCandidates(videoEl);
    if (list.length > 0) return list[0].text;
    return cleanVideoTitle(document.title) || 'video';
  }

  function getLiveSelectionText() {
    try {
      const sel = window.getSelection ? window.getSelection().toString() : '';
      const cleaned = cleanVideoTitle(sel);
      if (cleaned && cleaned.length >= 2 && cleaned.length <= 120) {
        return cleaned;
      }
    } catch {}
    return '';
  }

  // Listen to user selecting text on the webpage -> auto-capture as preferred video title!
  document.addEventListener('mouseup', () => {
    const sel = getLiveSelectionText();
    if (sel) {
      lastSelectedTitle = sel;
      // Sync to background immediately so popup also receives the selected text!
      const target = activeVideo || findBestVisibleVideo();
      syncActiveVideoMetaToBackground(target, true);
      if (dropdownOpen && pendingDownloadAction) {
        const input = dropdownEl?.querySelector('#vgTitleInput');
        if (input) input.value = sel;
      }
    }
  }, true);

  function formatItemSize(item) {
    if (!item) return '';
    if (item.size > 0) return formatBytes(item.size);
    if (item.estimatedSize > 0) return `约 ${formatBytes(item.estimatedSize)}`;
    if (item.segmentCount > 0) return `${item.segmentCount} 分片`;
    return item.kind === 'hls' ? 'M3U8流' : '大小未知';
  }

  function extractExactPinUrlForVideo(videoEl) {
    if (!videoEl || !/pinterest\./i.test(location.hostname)) return '';
    // Walk up ancestors of the hovered <video> to find its exact /pin/<id>/ link!
    let node = videoEl;
    for (let depth = 0; depth < 12 && node && node !== document.body; depth++) {
      if (node.tagName === 'A' && node.href && /\/pin\/\d+/i.test(node.href)) {
        return node.href;
      }
      if (node.querySelector) {
        const a = node.querySelector('a[href*="/pin/"]');
        if (a && a.href && /\/pin\/\d+/i.test(a.href)) {
          return a.href;
        }
      }
      node = node.parentElement;
    }
    if (/\/pin\/\d+/i.test(location.href)) return location.href;
    return '';
  }

  function extractExactCardVideoUrl(videoEl) {
    if (!videoEl) return '';
    // 1. Direct src or <source> on THIS exact <video>
    const direct = videoEl.currentSrc || videoEl.src || '';
    if (/^https?:\/\//i.test(direct)) return direct;
    const srcEl = videoEl.querySelector('source[src^="http"]');
    if (srcEl && srcEl.src) return srcEl.src;

    // 2. Pinterest embeds poster URL like https://i.pinimg.com/videos/thumbnails/originals/xx/yy/zz/HASH.0000000.jpg
    //    The EXACT matching stream URL in sniffedItems shares that exact 32-char HASH!
    const poster = videoEl.poster || '';
    if (poster) {
      const hm = poster.match(/([a-f0-9]{20,})/i);
      if (hm) {
        const hash = hm[1].toLowerCase();
        // Prefer direct MP4 with that exact hash, then HLS m3u8 with that exact hash!
        const hashMp4 = sniffedItems.find((x) => x.url.toLowerCase().includes(hash) && /\.mp4/i.test(x.url));
        if (hashMp4) return hashMp4.url;
        const hashHls = sniffedItems.find((x) => x.url.toLowerCase().includes(hash) && /\.m3u8/i.test(x.url));
        if (hashHls) return hashHls.url;
      }
    }
    return '';
  }

  function getBestMatchingItem(videoEl) {
    if (!sniffedItems || sniffedItems.length === 0) return null;
    const directSrc = videoEl && (videoEl.currentSrc || videoEl.src);
    const domDur = videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0;

    // 0. Exact per-card video match (CRITICAL on Pinterest / waterfall feeds where 20 videos exist on one page!)
    const exactCardUrl = extractExactCardVideoUrl(videoEl);
    if (exactCardUrl) {
      const byCard = sniffedItems.find((x) => x.url === exactCardUrl);
      if (byCard) return byCard;
    }

    // 1. Exact HTTP(S) src match with the active <video>
    if (directSrc && /^https?:\/\//i.test(directSrc)) {
      const exact = sniffedItems.find((x) => x.url === directSrc);
      if (exact) return exact;
    }

    // Filter out audio-only and suspected ads first!
    const nonAdVideos = sniffedItems.filter((x) => x.kind !== 'audio' && !x.isAd);
    const pool = nonAdVideos.length > 0 ? nonAdVideos : sniffedItems.filter((x) => x.kind !== 'audio');
    if (pool.length === 0) return sniffedItems[0] || null;

    // 2. If active <video> is MSE (blob:), strongly prefer HLS/DASH streams over random direct MP4s on the page!
    const isBlobPlayer = Boolean(directSrc && directSrc.startsWith('blob:'));
    if (isBlobPlayer) {
      const streams = pool.filter((x) => x.kind === 'hls' || x.kind === 'dash');
      if (streams.length > 0) {
        // Prefer the stream whose parsed duration matches the player's duration
        if (domDur > 0) {
          const durMatched = streams.find((x) => x.duration > 0 && Math.abs(x.duration - domDur) <= Math.max(8, domDur * 0.12));
          if (durMatched) return durMatched;
        }
        return streams[0]; // Already sorted by mainScore in background.js
      }
    }

    // 3. Respect background.js main-video scoring (isMainCandidate / mainScore)
    const mainCand = pool.find((x) => x.isMainCandidate);
    if (mainCand) return mainCand;

    // 4. Duration match fallback
    if (domDur > 0) {
      const durMatch = pool.find((x) => x.duration > 0 && Math.abs(x.duration - domDur) <= Math.max(8, domDur * 0.12));
      if (durMatch) return durMatch;
    }

    return pool[0];
  }

  function getActiveVideoSummary() {
    const matched = getBestMatchingItem(activeVideo);
    const domDur = activeVideo && Number.isFinite(activeVideo.duration) && activeVideo.duration > 0
      ? activeVideo.duration
      : 0;
    const duration = domDur || matched?.duration || 0;
    // Never combine a 20-min player duration with a suspected ad's 1MB size!
    const safeMatched = matched && !matched.isAd ? matched : null;
    const size = safeMatched ? (safeMatched.size || 0) : 0;
    const estimatedSize = safeMatched ? (safeMatched.estimatedSize || 0) : 0;
    const height = (activeVideo?.videoHeight || 0) || safeMatched?.height || 0;
    const candidates = collectTitleCandidates(activeVideo);
    const title = candidates[0]?.text || cleanVideoTitle(document.title) || 'video';
    return { duration, size, estimatedSize, height, title, candidates, matched };
  }

  // ---------- Shadow DOM Floating Bar ----------

  function ensureBar() {
    if (hostEl && document.documentElement.contains(hostEl)) return;

    hostEl = document.createElement('div');
    hostEl.id = 'videograb-idm-host';
    hostEl.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; }
      .vg-wrap {
        position: fixed;
        pointer-events: auto;
        display: none;
        user-select: none;
        filter: drop-shadow(0 8px 20px rgba(0, 0, 0, 0.34));
      }
      .vg-bar {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 30px;
        padding: 0 6px 0 10px;
        border-radius: 8px;
        background: rgba(24, 26, 31, 0.8);
        backdrop-filter: blur(20px) saturate(135%);
        -webkit-backdrop-filter: blur(20px) saturate(135%);
        color: #f1f2f5;
        font-size: 12px;
        font-weight: 500;
        border: 1px solid rgba(255, 255, 255, 0.13);
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.11);
        cursor: pointer;
        white-space: nowrap;
      }
      .vg-bar:hover {
        background: rgba(32, 34, 40, 0.88);
        border-color: rgba(255, 255, 255, 0.22);
      }
      .vg-icon { width: 13px; height: 13px; flex-shrink: 0; color: #f2f3f5; }
      .vg-label { font-weight: 500; letter-spacing: -0.01em; }
      .vg-meta-pill {
        background: rgba(255, 255, 255, 0.1);
        padding: 2px 7px;
        border-radius: 999px;
        font-size: 10.5px;
        font-weight: 500;
        color: #c5cad4;
        display: none;
        font-variant-numeric: tabular-nums;
      }
      .vg-count {
        background: rgba(255, 255, 255, 0.16);
        color: #ffffff;
        padding: 1px 6px;
        border-radius: 999px;
        font-size: 10px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .vg-tool-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.08);
        color: #c5cad4;
        font-size: 11px;
        line-height: 1;
        transition: background 0.14s ease, color 0.14s ease;
      }
      .vg-tool-btn:hover { background: rgba(255, 255, 255, 0.16); color: #ffffff; }
      .vg-close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border-radius: 999px;
        font-size: 13px;
        line-height: 1;
        color: #8f96a3;
        transition: background 0.14s ease, color 0.14s ease;
      }
      .vg-close:hover { background: rgba(255, 255, 255, 0.14); color: #ffffff; }

      .vg-dropdown {
        position: absolute;
        top: 40px;
        right: 0;
        width: 372px;
        max-height: 440px;
        overflow-y: auto;
        background: rgba(24, 26, 31, 0.88);
        backdrop-filter: blur(24px) saturate(140%);
        -webkit-backdrop-filter: blur(24px) saturate(140%);
        color: #f1f2f5;
        border: 1px solid rgba(255, 255, 255, 0.13);
        border-radius: 12px;
        padding: 12px;
        display: none;
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.11), 0 18px 42px rgba(0, 0, 0, 0.5);
      }
      .vg-dropdown.open { display: block; }
      .vg-dd-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 1px 2px 9px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        margin-bottom: 9px;
        font-size: 11.5px;
        color: #a1a6b3;
      }
      .vg-folder-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        background: rgba(255, 255, 255, 0.07);
        color: #e2e5ec;
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 999px;
        padding: 3.5px 9px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
      }
      .vg-folder-chip:hover { background: rgba(255, 255, 255, 0.14); border-color: rgba(255, 255, 255, 0.2); color: #ffffff; }
      .vg-native-btn {
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        margin-bottom: 8px;
        border-radius: 11px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.075);
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.1);
        color: #f2f3f5;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        text-align: left;
        transition: background 0.14s ease, border-color 0.14s ease;
      }
      .vg-native-btn:hover { background: rgba(255, 255, 255, 0.12); border-color: rgba(255, 255, 255, 0.22); }
      .vg-native-sub { font-size: 11px; font-weight: 400; color: #a1a6b3; margin-top: 2px; }
      .vg-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.045);
        margin-bottom: 6px;
        border: 1px solid rgba(255, 255, 255, 0.07);
        transition: background 0.14s ease, border-color 0.14s ease;
      }
      .vg-item:hover { background: rgba(255, 255, 255, 0.085); border-color: rgba(255, 255, 255, 0.15); }
      .vg-item-info { min-width: 0; flex: 1; }
      .vg-item-name { font-size: 12px; font-weight: 500; color: #f2f3f5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .vg-item-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-top: 4px; font-size: 10.5px; color: #a1a6b3; font-variant-numeric: tabular-nums; }
      .vg-tag { padding: 1.5px 6px; border-radius: 5px; font-weight: 600; background: rgba(255, 255, 255, 0.1); color: #d4d8e2; }
      .vg-tag.hls { background: rgba(59, 130, 246, 0.18); color: #8ab8ff; }
      .vg-tag.dash { background: rgba(255, 255, 255, 0.12); color: #e2e5ec; }
      .vg-tag.main { background: rgba(48, 209, 88, 0.16); color: #5ee27f; }
      .vg-tag.ad { background: rgba(255, 214, 10, 0.14); color: #f4d36e; }
      .vg-item.is-ad { opacity: 0.54; }
      .vg-dl-btn {
        flex-shrink: 0;
        padding: 5px 11px;
        border-radius: 7.5px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: #3b82f6;
        color: #ffffff;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.14);
      }
      .vg-dl-btn:hover { background: #4c8ff8; }
      .vg-empty { padding: 16px 8px; text-align: center; font-size: 12px; color: #a1a6b3; }

      /* Title confirmation picker step */
      .vg-picker-title { font-size: 13px; font-weight: 600; color: #f2f3f5; margin-bottom: 6px; }
      .vg-picker-hint { font-size: 11px; color: #8f96a3; margin-bottom: 9px; line-height: 1.45; }
      .vg-input-row {
        display: flex;
        align-items: center;
        background: rgba(0, 0, 0, 0.28);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 9px;
        padding-right: 9px;
        margin-bottom: 9px;
      }
      .vg-input-row:focus-within { border-color: rgba(59, 130, 246, 0.75); box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.18); }
      .vg-title-input {
        flex: 1;
        background: transparent;
        border: none;
        color: #f2f3f5;
        padding: 8px 10px;
        font-size: 12px;
        outline: none;
        user-select: text;
      }
      .vg-ext-badge { font-size: 11px; font-weight: 600; color: #a1a6b3; flex-shrink: 0; }
      .vg-cand-label { font-size: 11px; color: #8f96a3; margin-bottom: 6px; }
      .vg-cand-list { display: flex; flex-direction: column; gap: 4px; margin-bottom: 11px; max-height: 185px; overflow-y: auto; }
      .vg-cand-btn {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        width: 100%;
        text-align: left;
        padding: 7px 9px;
        border-radius: 8.5px;
        border: 1px solid rgba(255, 255, 255, 0.07);
        background: rgba(255, 255, 255, 0.045);
        color: #f2f3f5;
        font-size: 11.5px;
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease;
      }
      .vg-cand-btn:hover { background: rgba(255, 255, 255, 0.1); border-color: rgba(255, 255, 255, 0.18); }
      .vg-cand-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
      .vg-cand-src {
        flex-shrink: 0;
        font-size: 10px;
        padding: 2px 6px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.08);
        color: #a1a6b3;
      }
      .vg-picker-actions { display: flex; justify-content: flex-end; gap: 7px; }
      .vg-btn-cancel {
        padding: 6px 12px;
        border-radius: 8.5px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(255, 255, 255, 0.06);
        color: #d4d8e2;
        font-size: 12px;
        cursor: pointer;
      }
      .vg-btn-cancel:hover { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
      .vg-btn-confirm {
        padding: 6px 14px;
        border-radius: 8.5px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: #3b82f6;
        color: #ffffff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.22);
      }
      .vg-btn-confirm:hover { background: #4f90f8; }

      .vg-toast {
        position: fixed;
        bottom: 24px;
        right: 24px;
        background: rgba(26, 28, 34, 0.92);
        backdrop-filter: blur(22px) saturate(150%);
        -webkit-backdrop-filter: blur(22px) saturate(150%);
        color: #f2f3f5;
        border: 1px solid rgba(255, 255, 255, 0.14);
        padding: 10px 14px;
        border-radius: 13px;
        font-size: 12.5px;
        font-weight: 500;
        pointer-events: auto;
        display: none;
        align-items: center;
        gap: 10px;
        max-width: 440px;
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.12), 0 14px 36px rgba(0, 0, 0, 0.52);
      }
      .vg-toast.show { display: inline-flex; animation: vgDropIn 0.16s ease-out; }
      .vg-toast.is-ok { border-color: rgba(48, 209, 88, 0.36); }
      .vg-toast.is-err { border-color: rgba(255, 69, 58, 0.42); }
      .vg-toast-open {
        padding: 4px 10px;
        border-radius: 7.5px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.1);
        color: #f2f3f5;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
      }
      .vg-toast-open:hover { background: rgba(255, 255, 255, 0.18); color: #ffffff; }
      .vg-fly-icon {
        position: fixed;
        width: 34px;
        height: 34px;
        border-radius: 10px;
        background: rgba(34, 36, 44, 0.92);
        border: 1px solid rgba(255, 255, 255, 0.24);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        pointer-events: none;
        z-index: 2147483647;
        box-shadow: 0 1px 0 inset rgba(255, 255, 255, 0.2), 0 10px 26px rgba(0, 0, 0, 0.45);
      }
      .vg-fly-icon svg { width: 16px; height: 16px; }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'vg-wrap';
    wrap.innerHTML = `
      <div class="vg-bar" title="点击确认标题并下载当前视频">
        <svg class="vg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 4v11"/>
          <path d="m7.5 10.5 4.5 4.5 4.5-4.5"/>
          <path d="M5 19h14"/>
        </svg>
        <span class="vg-label">下载</span>
        <span class="vg-meta-pill"></span>
        <span class="vg-count"></span>
        <span class="vg-tool-btn vg-folder-btn" title="打开下载文件夹">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>
          </svg>
        </span>
        <span class="vg-tool-btn vg-caret" title="展开视频源">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="m6 9 6 6 6-6"/>
          </svg>
        </span>
        <span class="vg-close" title="本页暂时隐藏">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
            <path d="M18 6 6 18M6 6l12 12"/>
          </svg>
        </span>
      </div>
      <div class="vg-dropdown"></div>
    `;

    toastEl = document.createElement('div');
    toastEl.className = 'vg-toast';

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(wrap);
    shadowRoot.appendChild(toastEl);
    document.documentElement.appendChild(hostEl);

    barEl = wrap;
    dropdownEl = wrap.querySelector('.vg-dropdown');
    metaPillEl = wrap.querySelector('.vg-meta-pill');
    badgeEl = wrap.querySelector('.vg-count');

    wrap.addEventListener('mouseenter', () => {
      barHover = true;
      // Predictive hover pre-warm: start parsing YouTube / Bilibili the instant mouse touches the bar!
      if (/(?:youtube\.com\/(?:watch|shorts)|youtu\.be\/|bilibili\.com\/(?:video|bangumi))/i.test(location.href)) {
        safeSendMessage({ type: 'VG_PREWARM_PAGE', url: location.href });
      }
    });
    wrap.addEventListener('mouseleave', () => { barHover = false; });

    // Prevent clicks inside dropdown from bubbling and closing it
    dropdownEl.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    wrap.querySelector('.vg-bar').addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.closest('.vg-close')) {
        dismissedForPage = true;
        hideBar();
        return;
      }
      if (e.target.closest('.vg-folder-btn')) {
        openDownloadFolder();
        return;
      }
      if (e.target.closest('.vg-caret')) {
        pendingDownloadAction = null;
        toggleDropdown();
        return;
      }
      handleQuickDownload();
    });

    document.addEventListener('click', (e) => {
      if (dropdownOpen && !hostEl.contains(e.target)) {
        // Keep picker open if user just selected text on the page so they can auto-fill!
        const liveSel = getLiveSelectionText();
        if (pendingDownloadAction && liveSel) {
          const input = dropdownEl?.querySelector('#vgTitleInput');
          if (input) input.value = liveSel;
          return;
        }
        dropdownOpen = false;
        pendingDownloadAction = null;
        dropdownEl.classList.remove('open');
      }
    });
  }

  function showToast(text, duration = 3600) {
    ensureBar();
    toastEl.className = 'vg-toast show';
    toastEl.textContent = text;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show', 'is-ok', 'is-err');
    }, duration);
  }

  function openDownloadFolder() {
    safeSendMessage({ type: 'VG_NATIVE_OPEN_FOLDER' }, (res, err) => {
      if (err || !res?.ok) {
        showToast(res?.error || err?.message || '无法打开下载文件夹');
      }
    });
  }

  function updateBarIndicators() {
    if (!metaPillEl || !badgeEl) return;
    const summary = getActiveVideoSummary();
    const parts = [];
    if (summary.duration > 0) parts.push(`⏱ ${formatDuration(summary.duration)}`);
    if (summary.size > 0) parts.push(formatBytes(summary.size));
    else if (summary.estimatedSize > 0) parts.push(`约 ${formatBytes(summary.estimatedSize)}`);

    if (parts.length > 0) {
      metaPillEl.textContent = parts.join(' · ');
      metaPillEl.style.display = 'inline-block';
    } else {
      metaPillEl.style.display = 'none';
    }

    const nonAdCount = sniffedItems.filter((x) => !x.isAd).length;
    const count = nonAdCount > 0 ? nonAdCount : sniffedItems.length;
    if (count > 0) {
      badgeEl.textContent = String(count);
      badgeEl.style.display = 'inline-block';
    } else {
      badgeEl.style.display = 'none';
    }
  }

  function openTitlePicker({ defaultTitle, metaText, onConfirm }) {
    ensureBar();
    const candidates = collectTitleCandidates(activeVideo);
    const liveSel = getLiveSelectionText();
    const initialTitle = liveSel || lastSelectedTitle || defaultTitle || candidates[0]?.text || 'video';

    pendingDownloadAction = { metaText, onConfirm };
    dropdownOpen = true;
    dropdownEl.classList.add('open');

    const candHtml = candidates.length > 0
      ? candidates.map((c, idx) => `
          <button type="button" class="vg-cand-btn" data-cidx="${idx}" title="${escapeHtml(c.text)}">
            <span class="vg-cand-text">${escapeHtml(c.text)}</span>
            <span class="vg-cand-src">${escapeHtml(c.source)}</span>
          </button>
        `).join('')
      : `<div class="vg-empty" style="padding:8px;">未自动识别到候选标题，请直接输入或用鼠标选中网页上的标题文字。</div>`;

    dropdownEl.innerHTML = `
      <div class="vg-dd-header">
        <span>保存为 .mp4</span>
        <button type="button" class="vg-folder-chip" data-action="back-list">返回列表</button>
      </div>
      <div class="vg-picker-title">确认视频标题${metaText ? ` · ${escapeHtml(metaText)}` : ''}</div>
      <div class="vg-input-row">
        <input type="text" id="vgTitleInput" class="vg-title-input" value="${escapeHtml(initialTitle)}" placeholder="输入视频文件名">
        <span class="vg-ext-badge">.mp4</span>
      </div>
      <div class="vg-picker-hint">在网页上直接划选标题文字，打开时会自动填入。</div>
      <div class="vg-cand-label">识别到的标题</div>
      <div class="vg-cand-list">${candHtml}</div>
      <div class="vg-picker-actions">
        <button type="button" class="vg-btn-cancel" data-action="cancel-picker">取消</button>
        <button type="button" class="vg-btn-confirm" data-action="confirm-picker">开始下载</button>
      </div>
    `;

    const inputEl = dropdownEl.querySelector('#vgTitleInput');
    if (inputEl) {
      setTimeout(() => {
        inputEl.focus();
        inputEl.select();
      }, 20);
      inputEl.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          doConfirm();
        } else if (e.key === 'Escape') {
          closePicker();
        }
      });
    }

    function closePicker() {
      pendingDownloadAction = null;
      dropdownOpen = false;
      dropdownEl.classList.remove('open');
    }

    function doConfirm() {
      const chosen = cleanVideoTitle(inputEl?.value || '') || initialTitle || 'video';
      const cb = pendingDownloadAction?.onConfirm;
      closePicker();
      if (cb) cb(chosen);
    }

    dropdownEl.querySelector('[data-action="back-list"]')?.addEventListener('click', () => {
      pendingDownloadAction = null;
      renderDropdown();
    });
    dropdownEl.querySelector('[data-action="cancel-picker"]')?.addEventListener('click', closePicker);
    dropdownEl.querySelector('[data-action="confirm-picker"]')?.addEventListener('click', doConfirm);

    dropdownEl.querySelectorAll('.vg-cand-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-cidx'), 10);
        if (!Number.isNaN(idx) && candidates[idx] && inputEl) {
          inputEl.value = candidates[idx].text;
          inputEl.focus();
        }
      });
    });
  }

  function renderDropdown() {
    if (!dropdownEl) return;
    const summary = getActiveVideoSummary();
    const folderMiniSvg = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>`;
    const chevronSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`;

    const durBadge = summary.duration > 0 ? formatDuration(summary.duration) : '';
    const sizeBadge = summary.size > 0
      ? formatBytes(summary.size)
      : (summary.estimatedSize > 0 ? `约 ${formatBytes(summary.estimatedSize)}` : '');
    const infoLine = [durBadge, sizeBadge, summary.height ? `${summary.height}p` : ''].filter(Boolean).join(' · ');

    const nativeStatusText = nativeConnected
      ? `自动合并最高画质 MP4${infoLine ? ` · ${infoLine}` : ''}`
      : '请先安装本地引擎，或点击浏览器扩展图标查看状态';

    let html = `
      <div class="vg-dd-header">
        <span>VideoGrab · ${sniffedItems.length} 个媒体源</span>
        <button type="button" class="vg-folder-chip" data-action="open-folder">${folderMiniSvg}<span>下载文件夹</span></button>
      </div>
      <button type="button" class="vg-native-btn" data-action="native-page">
        <div>
          <div>下载当前视频</div>
          <div class="vg-native-sub">${escapeHtml(nativeStatusText)}</div>
        </div>
        ${chevronSvg}
      </button>
    `;

    if (sniffedItems.length === 0) {
      html += `<div class="vg-empty">暂未捕获到直链，可先播放视频或直接点上方下载。</div>`;
    } else {
      const top = sniffedItems.slice(0, 12);
      for (const item of top) {
        const tag = formatKindBadge(item.kind, item.ext);
        const tagClass = item.kind === 'hls' ? 'hls' : item.kind === 'dash' ? 'dash' : '';
        // Only show EACH item's OWN real duration (never borrow main video's duration onto an ad!)
        const durStr = formatDuration(item.duration || 0);
        const sizeStr = formatItemSize(item);
        const resStr = item.height ? `${item.height}p` : '';
        const metaParts = [
          durStr,
          sizeStr,
          resStr
        ].filter(Boolean).join(' · ');

        const roleBadge = item.isAd
          ? `<span class="vg-tag ad" title="${escapeHtml(item.adReason || '疑似广告')}">疑似广告</span>`
          : (item.isMainCandidate ? `<span class="vg-tag main">主视频</span>` : '');

        html += `
          <div class="vg-item ${item.isAd ? 'is-ad' : ''}">
            <div class="vg-item-info">
              <div class="vg-item-name" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</div>
              <div class="vg-item-meta">
                ${roleBadge}
                <span class="vg-tag ${tagClass}">${escapeHtml(tag)}</span>
                <span>${escapeHtml(metaParts)}</span>
              </div>
            </div>
            <button type="button" class="vg-dl-btn" data-id="${escapeHtml(item.id)}">下载</button>
          </div>
        `;
      }
    }

    dropdownEl.innerHTML = html;

    dropdownEl.querySelector('[data-action="open-folder"]')?.addEventListener('click', () => {
      openDownloadFolder();
    });

    dropdownEl.querySelector('[data-action="native-page"]')?.addEventListener('click', () => {
      openTitlePicker({
        defaultTitle: summary.title,
        metaText: infoLine,
        onConfirm: (chosenTitle) => triggerNativePageDownload({ ...summary, title: chosenTitle })
      });
    });

    dropdownEl.querySelectorAll('.vg-dl-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-id');
        const item = sniffedItems.find((x) => x.id === id);
        if (item) {
          const itemMeta = [
            formatDuration(item.duration || 0) ? `⏱ ${formatDuration(item.duration || 0)}` : '',
            formatItemSize(item),
            item.isAd ? '⚠️ 疑似广告' : ''
          ].filter(Boolean).join(' · ');
          openTitlePicker({
            defaultTitle: summary.title,
            metaText: itemMeta,
            onConfirm: (chosenTitle) => triggerMediaDownload(item, chosenTitle)
          });
        }
      });
    });
  }

  function toggleDropdown() {
    ensureBar();
    dropdownOpen = !dropdownOpen;
    if (dropdownOpen) {
      renderDropdown();
      dropdownEl.classList.add('open');
    } else {
      dropdownEl.classList.remove('open');
    }
  }

  function handleQuickDownload() {
    const summary = getActiveVideoSummary();
    const sizeText = summary.size > 0
      ? formatBytes(summary.size)
      : (summary.estimatedSize > 0 ? `约 ${formatBytes(summary.estimatedSize)}` : '');
    const infoLine = [
      summary.duration > 0 ? `⏱ ${formatDuration(summary.duration)}` : '',
      sizeText
    ].filter(Boolean).join(' · ');

    const isYtPage = /(?:youtube\.com\/(?:watch|shorts)|youtu\.be\/)/i.test(location.href);
    const isBiliPage = /(?:bilibili\.com\/(?:video|bangumi|cheese)|b23\.tv)/i.test(location.href);
    const isPinterestPage = /pinterest\./i.test(location.hostname);

    // YouTube always needs native page yt-dlp extraction (googlevideo chunks are split/expiring)
    if (isYtPage) {
      if (nativeConnected) {
        // Trigger immediate background prewarm the moment the title picker opens (saves 3-5s while user reads title!)
        safeSendMessage({ type: 'VG_PREWARM_PAGE', url: location.href });
        openTitlePicker({
          defaultTitle: summary.title,
          metaText: infoLine || 'YouTube 高清音画合并',
          onConfirm: (chosenTitle) => triggerNativePageDownload({ ...summary, title: chosenTitle })
        });
      } else {
        showToast('YouTube 为音画分离加密流，请先运行本地引擎安装脚本（Mac: install-mac.command / Win: install.ps1）', 5200);
        toggleDropdown();
      }
      return;
    }

    // Pinterest: NEVER download a random feed video! Match the exact hovered card via poster hash -> exact /pin/<id>/ -> never fallback to unrelated card!
    if (isPinterestPage) {
      const exactCardUrl = extractExactCardVideoUrl(activeVideo);
      if (exactCardUrl) {
        const matched = sniffedItems.find((x) => x.url === exactCardUrl) || {
          url: exactCardUrl,
          filename: `${summary.title}.mp4`,
          videoTitle: summary.title,
          kind: /\.m3u8/i.test(exactCardUrl) ? 'hls' : 'video',
          ext: /\.m3u8/i.test(exactCardUrl) ? 'm3u8' : 'mp4',
          size: summary.size || 0,
          duration: summary.duration || 0,
          pageTitle: summary.title,
          pageUrl: location.href,
          referer: location.href
        };
        openTitlePicker({
          defaultTitle: summary.title,
          metaText: infoLine || '精准匹配当前卡片视频',
          onConfirm: (chosenTitle) => triggerMediaDownload(matched, chosenTitle)
        });
        return;
      }
      const exactPinUrl = extractExactPinUrlForVideo(activeVideo);
      if (exactPinUrl && nativeConnected) {
        openTitlePicker({
          defaultTitle: summary.title,
          metaText: infoLine || '精准解析当前 Pin 视频',
          onConfirm: (chosenTitle) => triggerNativePageDownload({ ...summary, title: chosenTitle, pageUrl: exactPinUrl })
        });
        return;
      }
    }

    const directSrc = activeVideo && (activeVideo.currentSrc || activeVideo.src);
    const isBlobSrc = Boolean(directSrc && /^blob:/i.test(directSrc));
    const isTelegramPage = /web\.telegram\.org/i.test(location.hostname);
    // On Telegram Web (or non-MSE pages), blob: src is often a real cached MP4 blob; on Bili/HLS/MSE sites skip blob: so we use matched stream!
    if (directSrc && ((/^https?:\/\//i.test(directSrc) && !/\.m3u8/i.test(directSrc)) || (isBlobSrc && (isTelegramPage || (!summary.matched && !isBiliPage))))) {
      if (isBlobSrc) {
        // Blob-backed video (e.g. Telegram Web short video / restricted channel blob MP4)
        openTitlePicker({
          defaultTitle: summary.title,
          metaText: infoLine || '页面缓存视频',
          onConfirm: (chosenTitle) => {
            launchFlyToExtensionAnimation();
            safeSendMessage({
              type: 'VG_DOWNLOAD_MEDIA',
              item: {
                url: directSrc,
                filename: `${chosenTitle}.mp4`,
                videoTitle: chosenTitle,
                kind: 'video',
                ext: 'mp4',
                size: summary.size || 0,
                duration: summary.duration || 0,
                pageTitle: summary.title,
                pageUrl: location.href,
                referer: location.href
              },
              videoTitle: chosenTitle,
              mode: 'auto'
            }, (res, err) => {
              if (!err && res?.ok) {
                showToast(`已加入下载：${chosenTitle}.mp4`, 3000);
              } else {
                showToast(`下载失败：${res?.error || err?.message || '未知错误'}`, 4000);
              }
            });
          }
        });
        return;
      }
      const matched = sniffedItems.find((x) => x.url === directSrc) || {
        url: directSrc,
        filename: `${summary.title}.mp4`,
        videoTitle: summary.title,
        kind: 'video',
        ext: 'mp4',
        size: summary.size || 0,
        duration: summary.duration || 0,
        pageTitle: summary.title,
        pageUrl: location.href,
        referer: location.href
      };
      openTitlePicker({
        defaultTitle: summary.title,
        metaText: infoLine,
        onConfirm: (chosenTitle) => triggerMediaDownload(matched, chosenTitle)
      });
      return;
    }

    // Bilibili: if native engine is connected and we don't have a paired audio track on the matched stream,
    // use native page download directly so the output ALWAYS has crystal-clear audio + best quality!
    if (isBiliPage && nativeConnected && (!summary.matched || !summary.matched.pairedAudioUrl)) {
      safeSendMessage({ type: 'VG_PREWARM_PAGE', url: location.href });
      openTitlePicker({
        defaultTitle: summary.title,
        metaText: infoLine || 'B站高清音画合并',
        onConfirm: (chosenTitle) => triggerNativePageDownload({ ...summary, title: chosenTitle })
      });
      return;
    }

    // Never auto-pick a suspected ad for the main download button!
    if (summary.matched && !summary.matched.isAd) {
      const m = summary.matched;
      const matchedMeta = [
        formatDuration(m.duration || summary.duration) ? `⏱ ${formatDuration(m.duration || summary.duration)}` : '',
        formatItemSize(m)
      ].filter(Boolean).join(' · ');
      openTitlePicker({
        defaultTitle: summary.title,
        metaText: matchedMeta || infoLine,
        onConfirm: (chosenTitle) => triggerMediaDownload(m, chosenTitle)
      });
      return;
    }

    // Only suspected ads were sniffed so far -> open dropdown so user can inspect or use Native page parse
    if (sniffedItems.length > 0 && sniffedItems.every((x) => x.isAd)) {
      showToast('当前嗅探到的多为小体积疑似广告，已展开列表供选择（建议点击播放正片后再点下载）', 4500);
      toggleDropdown();
      return;
    }

    // No sniffed stream yet -> let user confirm title and use native page download, or open list
    if (nativeConnected) {
      openTitlePicker({
        defaultTitle: summary.title,
        metaText: infoLine,
        onConfirm: (chosenTitle) => triggerNativePageDownload({ ...summary, title: chosenTitle })
      });
    } else {
      toggleDropdown();
    }
  }

  function launchFlyToExtensionAnimation() {
    // Kept intentionally quiet/static per user preference (no flying/bouncing icon motion).
  }

  function triggerMediaDownload(item, chosenTitle) {
    if (!isExtensionContextAlive()) {
      showToast('扩展刚刚更新，请先按 F5 刷新一下当前网页再点击下载', 4500);
      return;
    }
    const title = chosenTitle || extractBestTitle(activeVideo);
    launchFlyToExtensionAnimation();
    safeSendMessage({
      type: 'VG_DOWNLOAD_MEDIA',
      item,
      videoTitle: title,
      mode: 'auto'
    }, (res, err) => {
      if (err) {
        showToast(err.message || '触发下载失败：请刷新当前网页后重试', 4500);
        return;
      }
      if (res?.duplicateIgnored) return;
      if (res?.ok) {
        showToast(`🚀 已加入下载队列：${title}.mp4（下载完成会自动弹窗提醒）`, 3600);
      } else {
        showToast(`❌ 下载失败：${res?.error || '未知错误'}`, 5000);
      }
    });
  }

  function triggerNativePageDownload(summary) {
    if (!isExtensionContextAlive()) {
      showToast('扩展刚刚更新，请先按 F5 刷新一下当前网页再点击下载', 4500);
      return;
    }
    const info = summary || getActiveVideoSummary();
    const targetUrl = info.pageUrl || location.href;
    launchFlyToExtensionAnimation();
    safeSendMessage({
      type: 'VG_NATIVE_DOWNLOAD_PAGE',
      url: targetUrl,
      referer: location.href,
      title: info.title,
      size: info.size || 0
    }, (res, err) => {
      if (res?.duplicateIgnored) return;
      if (err || !res?.ok) {
        showToast(res?.error || err?.message || '本地引擎未连接，请点击右上角插件图标查看', 4800);
      } else {
        showToast(`🚀 已加入下载队列：${info.title}.mp4（下载完成会自动弹窗提醒）`, 3600);
      }
    });
  }

  function isVideoVisible(video) {
    if (!video || !document.contains(video)) return false;
    const rect = video.getBoundingClientRect();
    return (
      rect.width >= MIN_VIDEO_W &&
      rect.height >= MIN_VIDEO_H &&
      rect.bottom > 40 &&
      rect.top < window.innerHeight - 40 &&
      rect.right > 40 &&
      rect.left < window.innerWidth - 40
    );
  }

  function isInteractionLocked() {
    // Freeze bar position & activeVideo completely whenever user opened dropdown/title picker or hovers the bar!
    return Boolean(dropdownOpen || pendingDownloadAction || barHover);
  }

  function hideBar() {
    if (barEl) {
      barEl.style.display = 'none';
      dropdownOpen = false;
      pendingDownloadAction = null;
      dropdownEl?.classList.remove('open');
    }
  }

  function positionBarOverVideo(video, { force = false } = {}) {
    // NEVER move or hide the bar while the user has opened the download menu / title picker!
    if (!force && (dropdownOpen || pendingDownloadAction)) {
      return;
    }

    if (!enabled || dismissedForPage || !video || !document.contains(video)) {
      if (!isInteractionLocked()) hideBar();
      return;
    }

    const rect = video.getBoundingClientRect();
    const inViewport =
      rect.width >= MIN_VIDEO_W &&
      rect.height >= MIN_VIDEO_H &&
      rect.bottom > 40 &&
      rect.top < window.innerHeight - 40 &&
      rect.right > 40 &&
      rect.left < window.innerWidth - 40;

    if (!inViewport) {
      if (!isInteractionLocked()) hideBar();
      return;
    }

    ensureBar();
    updateBarIndicators();

    barEl.style.display = 'block';
    const barRect = barEl.querySelector('.vg-bar').getBoundingClientRect();
    const barWidth = Math.max(170, barRect.width || 220);

    const top = Math.max(8, Math.min(window.innerHeight - 46, rect.top + 8));
    const left = Math.max(8, Math.min(window.innerWidth - barWidth - 12, rect.right - barWidth - 10));

    barEl.style.top = `${Math.round(top)}px`;
    barEl.style.left = `${Math.round(left)}px`;
  }

  // ---------- Video Element Detection ----------

  function findBestVisibleVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    let best = null;
    let bestScore = -1;

    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      if (rect.width < MIN_VIDEO_W || rect.height < MIN_VIDEO_H) continue;
      if (rect.bottom <= 40 || rect.top >= window.innerHeight - 40) continue;
      if (rect.right <= 40 || rect.left >= window.innerWidth - 40) continue;
      const area = rect.width * rect.height;
      // On Pinterest/waterfall feeds, multiple videos autoplay silently; give unmuted playing videos highest priority,
      // and give the current activeVideo strong stickiness so the bar doesn't jump around!
      const isPlaying = !v.paused && !v.ended;
      const playingBonus = isPlaying ? (v.muted ? 2.5 : 10) : 1;
      const stickyBonus = (v === activeVideo) ? 2.2 : 1;
      const score = area * playingBonus * stickyBonus;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  const reportedDomUrls = new Set();

  function syncActiveVideoMetaToBackground(videoEl, force = false) {
    const candidates = collectTitleCandidates(videoEl);
    const title = candidates[0]?.text || '';
    const duration = videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? Math.round(videoEl.duration) : 0;
    const width = videoEl?.videoWidth || 0;
    const height = videoEl?.videoHeight || 0;
    const activeVideoSrc = videoEl ? (videoEl.currentSrc || videoEl.src || '') : '';
    const key = `${title}|${lastSelectedTitle}|${candidates.length}|${duration}|${width}x${height}|${activeVideoSrc}`;
    if (!force && key === lastSentMetaKey) return;
    lastSentMetaKey = key;

    safeSendMessage({
      type: 'VG_PAGE_VIDEO_META',
      videoTitle: title,
      titleCandidates: candidates,
      selectedText: lastSelectedTitle,
      activeVideoSrc,
      duration,
      width,
      height
    });
  }

  function attachVideoMetadataListeners(videoEl) {
    if (!videoEl || videoEl.__vgBound) return;
    videoEl.__vgBound = true;
    const onMeta = () => {
      if (activeVideo === videoEl) {
        syncActiveVideoMetaToBackground(videoEl);
        positionBarOverVideo(videoEl);
      }
    };
    videoEl.addEventListener('loadedmetadata', onMeta);
    videoEl.addEventListener('durationchange', onMeta);
    videoEl.addEventListener('play', onMeta);
  }

  function scanDomVideos() {
    const videos = Array.from(document.querySelectorAll('video'));
    const newlyFound = [];

    for (const v of videos) {
      attachVideoMetadataListeners(v);
      const thisVideoTitle = extractBestTitle(v);
      const candidates = [];
      if (v.currentSrc) candidates.push({ url: v.currentSrc, mime: '' });
      if (v.src && v.src !== v.currentSrc) candidates.push({ url: v.src, mime: '' });
      v.querySelectorAll('source').forEach((s) => {
        if (s.src) candidates.push({ url: s.src, mime: s.type || '' });
      });

      for (const c of candidates) {
        if (/^https?:\/\//i.test(c.url) && !reportedDomUrls.has(c.url)) {
          reportedDomUrls.add(c.url);
          newlyFound.push({
            url: c.url,
            mime: c.mime,
            videoTitle: thisVideoTitle,
            width: v.videoWidth || 0,
            height: v.videoHeight || 0,
            duration: Number.isFinite(v.duration) ? v.duration : 0
          });
        }
      }
    }

    if (newlyFound.length > 0) {
      safeSendMessage({
        type: 'VG_DOM_VIDEO_FOUND',
        videos: newlyFound
      });
    }

    // CRITICAL: When user opened the download menu / title confirmation picker or hovers the bar,
    // NEVER switch activeVideo or move the bar (fixes jumping on Pinterest / multi-video feeds)!
    if (isInteractionLocked()) {
      return;
    }

    // If user explicitly hovered/pinned a video and it is still visible on screen, keep the bar glued to it!
    if (pinnedVideo && isVideoVisible(pinnedVideo)) {
      activeVideo = pinnedVideo;
      syncActiveVideoMetaToBackground(pinnedVideo);
      positionBarOverVideo(pinnedVideo);
      return;
    }
    if (pinnedVideo && !isVideoVisible(pinnedVideo)) {
      pinnedVideo = null;
    }

    // Hysteresis: if current activeVideo is still visible, don't let random feed videos hijack it every few ms
    if (activeVideo && isVideoVisible(activeVideo) && Date.now() - lastVideoSwitchAt < 1800) {
      positionBarOverVideo(activeVideo);
      return;
    }

    const best = findBestVisibleVideo();
    if (best) {
      if (best !== activeVideo) {
        activeVideo = best;
        lastVideoSwitchAt = Date.now();
      }
      syncActiveVideoMetaToBackground(best);
      positionBarOverVideo(activeVideo);
    } else {
      // Even when video lives in an iframe, the top frame still holds the Chinese page titles!
      if (window === window.top) {
        syncActiveVideoMetaToBackground(null);
      }
      if (!isInteractionLocked()) {
        activeVideo = null;
        hideBar();
      }
    }
  }

  document.addEventListener('mouseover', (e) => {
    if (!enabled || dismissedForPage) return;
    // Freeze completely while user has dropdown/title picker open or is moving mouse over the floating bar!
    if (isInteractionLocked()) return;
    const v = e.target?.closest ? e.target.closest('video') : null;
    if (v && isVideoVisible(v)) {
      pinnedVideo = v;
      activeVideo = v;
      lastVideoSwitchAt = Date.now();
      attachVideoMetadataListeners(v);
      syncActiveVideoMetaToBackground(v);
      positionBarOverVideo(v);
    }
  }, true);

  let scrollRaf = null;
  function scheduleReposition() {
    if (isInteractionLocked()) return;
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      if (isInteractionLocked()) return;
      if (activeVideo && isVideoVisible(activeVideo)) {
        positionBarOverVideo(activeVideo);
      } else {
        pinnedVideo = null;
        const best = findBestVisibleVideo();
        if (best) {
          activeVideo = best;
          lastVideoSwitchAt = Date.now();
          positionBarOverVideo(best);
        } else {
          activeVideo = null;
          hideBar();
        }
      }
    });
  }

  window.addEventListener('scroll', scheduleReposition, true);
  window.addEventListener('resize', scheduleReposition);

  const observer = new MutationObserver(() => {
    if (isInteractionLocked()) return;
    if (scanDebounceTimer) return;
    scanDebounceTimer = setTimeout(() => {
      scanDebounceTimer = null;
      if (!isInteractionLocked()) scanDomVideos();
    }, 350);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src']
  });

  setInterval(() => {
    if (!isInteractionLocked()) scanDomVideos();
  }, 2200);

  // ---------- Bridge MAIN-world page-hook.js Events ----------
  const pendingMseExports = new Map(); // reqId -> { resolve }
  const pendingRecorderReplies = new Map(); // reqId -> { resolve }

  window.addEventListener('__VG_HOOK_EVENT__', (e) => {
    const d = e.detail;
    if (!d || !d.kind) return;

    if (d.kind === 'mse_export_result' && d.reqId) {
      const waiter = pendingMseExports.get(d.reqId);
      if (waiter) {
        pendingMseExports.delete(d.reqId);
        waiter.resolve(d);
      }
      return;
    }

    if (d.kind === 'recorder_reply' && d.reqId) {
      const waiter = pendingRecorderReplies.get(d.reqId);
      if (waiter) {
        pendingRecorderReplies.delete(d.reqId);
        waiter.resolve(d);
      }
      return;
    }

    if (d.kind === 'url_discovered' && d.url) {
      if (!pluginEnabled) return;
      safeSendMessage({
        type: 'VG_HOOK_DISCOVERY',
        kind: 'url_discovered',
        url: d.url,
        mediaKind: d.mediaKind || '',
        mime: d.mime || '',
        height: d.height || 0,
        disguised: Boolean(d.disguised),
        pngWrapped: Boolean(d.pngWrapped),
        inlineManifest: d.inlineManifest || '',
        encapsulation: d.encapsulation || ''
      });
    } else if (d.kind === 'drm_detected') {
      safeSendMessage({
        type: 'VG_HOOK_DISCOVERY',
        kind: 'drm_detected',
        keySystem: d.keySystem || ''
      });
    } else if (d.kind === 'mse_tracks_update' && Array.isArray(d.tracks)) {
      safeSendMessage({
        type: 'VG_HOOK_DISCOVERY',
        kind: 'mse_tracks_update',
        tracks: d.tracks,
        drm: Boolean(d.drm)
      });
    } else if (d.kind === 'page_stream_event' && d.taskId) {
      safeSendMessage({
        type: 'VG_PAGE_STREAM_EVENT',
        taskId: d.taskId,
        seq: d.seq || 0,
        stage: d.stage,
        data: d.data || '',
        loaded: d.loaded || 0,
        totalBytes: d.totalBytes || 0,
        remux: Boolean(d.remux),
        error: d.error || ''
      }, (res, err) => {
        if (d.seq) {
          window.dispatchEvent(new CustomEvent('__VG_PAGE_STREAM_ACK__', {
            detail: {
              seq: d.seq,
              ok: !err && res?.ok !== false,
              error: res?.error || err?.message || ''
            }
          }));
        }
      });
    }
  });

  function sendRecorderCmdToPage(cmd) {
    return new Promise((resolve) => {
      const reqId = `rec_req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        pendingRecorderReplies.delete(reqId);
        resolve({ ok: false, error: '录制指令超时' });
      }, 15000);
      pendingRecorderReplies.set(reqId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        }
      });
      window.dispatchEvent(new CustomEvent('__VG_RECORDER_CMD__', { detail: { cmd, reqId } }));
    });
  }

  function exportMseTrackFromPage(trackId) {
    return new Promise((resolve) => {
      const reqId = `mse_req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        pendingMseExports.delete(reqId);
        resolve({ ok: false, error: '提取播放器缓存超时' });
      }, 15000);
      pendingMseExports.set(reqId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        }
      });
      window.dispatchEvent(new CustomEvent('__VG_EXPORT_MSE__', { detail: { trackId, reqId } }));
    });
  }

  // ---------- Background Sync ----------

  if (isExtensionContextAlive() && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return false;
      if (msg.type === 'VG_MEDIA_UPDATED') {
        sniffedItems = Array.isArray(msg.items) ? msg.items : [];
        if (typeof msg.nativeConnected === 'boolean') {
          nativeConnected = msg.nativeConnected;
        }
        if (activeVideo) {
          positionBarOverVideo(activeVideo);
        } else {
          updateBarIndicators();
        }
        if (dropdownOpen && !pendingDownloadAction) renderDropdown();
      } else if (msg.type === 'VG_TASK_FINISHED_TOAST') {
        if (window !== window.top) return false;
        ensureBar();
        toastEl.className = `vg-toast show ${msg.ok ? 'is-ok' : 'is-err'}`;
        toastEl.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = msg.message || (msg.ok ? '✅ 下载完成' : '❌ 下载失败');
        toastEl.appendChild(span);
        if (msg.ok) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'vg-toast-open';
          btn.textContent = '打开文件夹';
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            safeSendMessage({
              type: 'VG_NATIVE_OPEN_FOLDER',
              downloadId: msg.downloadId,
              path: msg.filepath || '',
              title: msg.title || '',
              selectFile: true
            });
          });
          toastEl.appendChild(btn);
        }
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          toastEl.classList.remove('show', 'is-ok', 'is-err');
        }, 6500);
        return false;
      } else if (msg.type === 'VG_SETTINGS_UPDATED' && msg.settings) {
        pluginEnabled = Boolean(msg.settings.pluginEnabled);
        enabled = pluginEnabled && msg.settings.showFloatingBar !== false;
        if (!enabled) hideBar();
        else scanDomVideos();
      } else if (msg.type === 'VG_REQUEST_MSE_EXPORT' && msg.trackId) {
        exportMseTrackFromPage(msg.trackId).then((res) => {
          sendResponse(res);
        });
        return true;
      } else if (msg.type === 'VG_RECORDER_ACTION' && msg.cmd) {
        sendRecorderCmdToPage(msg.cmd).then((res) => {
          sendResponse(res);
        });
        return true;
      } else if (msg.type === 'VG_START_PAGE_STREAM_FETCH' && msg.taskId && msg.url) {
        window.dispatchEvent(new CustomEvent('__VG_FETCH_PAGE_STREAM__', {
          detail: { taskId: msg.taskId, url: msg.url, resumeOffset: Number(msg.resumeOffset) || 0 }
        }));
        sendResponse({ ok: true });
        return false;
      } else if (msg.type === 'VG_CANCEL_PAGE_STREAM_FETCH' && msg.taskId) {
        window.dispatchEvent(new CustomEvent('__VG_CANCEL_PAGE_STREAM__', {
          detail: { taskId: msg.taskId }
        }));
        sendResponse({ ok: true });
        return false;
      } else if (msg.type === 'VG_QUERY_ACTIVE_VIDEO_TITLE') {
        // Only let top frame answer if we have no video in a child frame, or always return best candidates
        const targetVideo = activeVideo || findBestVisibleVideo() || document.querySelector('video');
        const candidates = collectTitleCandidates(targetVideo);
        const liveSel = getLiveSelectionText();
        if (liveSel) lastSelectedTitle = liveSel;
        const videoTitle = lastSelectedTitle || candidates[0]?.text || '';
        const duration = targetVideo && Number.isFinite(targetVideo.duration) ? Math.round(targetVideo.duration) : 0;
        syncActiveVideoMetaToBackground(targetVideo, true);
        sendResponse({
          ok: true,
          isTopFrame: window === window.top,
          videoTitle,
          selectedText: lastSelectedTitle,
          titleCandidates: candidates,
          duration
        });
        return false;
      }
      return false;
    });
  }

  safeSendMessage({ type: 'VG_GET_TAB_STATE' }, (res, err) => {
    if (err || !res?.ok) return;
    sniffedItems = res.items || [];
    pluginEnabled = Boolean(res.settings?.pluginEnabled);
    enabled = pluginEnabled && res.settings?.showFloatingBar !== false;
    nativeConnected = Boolean(res.nativeStatus?.connected);
    if (enabled) scanDomVideos();
    else hideBar();
  });
})();
