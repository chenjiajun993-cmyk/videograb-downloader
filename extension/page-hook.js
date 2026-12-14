/* VideoGrab IDM - MAIN-world Universal Page Hook
 * Runs at document_start in the webpage's MAIN world across ALL frames to catch every non-DRM video mechanism:
 *  1. Disguised HLS (#EXTM3U) or DASH (<MPD) under fake extensions (.png/.txt/.jpg/.bin/api)
 *  2. PNG-container wrapped manifests/segments (e.g. PNG 'roUd' deflate chunk)
 *  3. JS-decrypted / memory-assembled Blob M3U8/MPD manifests (via URL.createObjectURL & Blob)
 *  4. Encrypted/obfuscated JSON API responses carrying real video URLs (m3u8/mpd/flv/mp4/webm)
 *  5. Direct HTMLMediaElement src assignments & dynamically created/detached <video> elements
 *  6. MediaSource / SourceBuffer (MSE) dual-track (video+audio) buffer capture for proprietary streams
 *  7. Universal <video>.captureStream() recorder fallback for custom WebAssembly/Canvas/proprietary players
 *  8. EME (Widevine / PlayReady / FairPlay) DRM detection
 */
(function () {
  if (window.__VG_PAGE_HOOK__) return;
  window.__VG_PAGE_HOOK__ = true;

  const MAX_MSE_TRACK_BYTES = 220 * 1024 * 1024; // 220MB per track safety cap
  const reportedUrls = new Set();
  const mseTracks = new Map(); // trackId -> { id, kind, mime, chunks: Uint8Array[], totalBytes, updatedAt }
  const capturedHlsPlaylists = []; // { url, text, isMaster, durationSec, segmentCount, updatedAt }
  let mseTrackSeq = 0;
  let drmDetected = false;
  let mseReportTimer = null;

  // Live captureStream recorder state
  let activeRecorder = null;
  let recorderChunks = [];
  let recorderStartedAt = 0;

  const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  const PNG_CHUNK_ROUD = 0x726f5564; // 'roUd'

  function emit(detail) {
    try {
      window.dispatchEvent(new CustomEvent('__VG_HOOK_EVENT__', { detail }));
    } catch {}
  }

  function reportDiscoveredUrl(url, kind, mime, extra = {}) {
    if (!url || typeof url !== 'string') return;
    if (!/^https?:\/\//i.test(url) && !extra.inlineManifest) return;
    const key = extra.inlineManifest
      ? `inline|${kind}|${extra.inlineManifest.slice(0, 180)}`
      : `${kind}|${url}`;
    if (reportedUrls.has(key)) return;
    reportedUrls.add(key);
    if (reportedUrls.size > 800) reportedUrls.clear();
    emit({
      kind: 'url_discovered',
      url,
      mediaKind: kind,
      mime: mime || '',
      ...extra
    });
  }

  function resolveUrl(u) {
    try {
      return new URL(u, location.href).toString();
    } catch {
      return '';
    }
  }

  function isPngBuffer(buf) {
    if (!buf || buf.byteLength < PNG_SIG.length) return false;
    const u8 = new Uint8Array(buf, 0, PNG_SIG.length);
    for (let i = 0; i < PNG_SIG.length; i++) {
      if (u8[i] !== PNG_SIG[i]) return false;
    }
    return true;
  }

  async function unwrapPngPayloadIfPresent(buf) {
    if (!isPngBuffer(buf)) return null;
    try {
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
            return await new Response(stream).arrayBuffer();
          }
          return raw;
        }
        pos = dataStart + len + 4;
      }
    } catch {}
    return null;
  }

  // Inspect response body text for disguised M3U8, DASH MPD, or embedded JSON media URLs
  function inspectTextPayload(url, contentType, text, extraMeta = {}) {
    if (!text || text.length < 16) return;
    const head = text.slice(0, 800).trimStart();

    // 1. Disguised or standard HLS playlist (also carry the live manifest text as inlineManifest fallback for one-time-token / P2P-rebuilt playlists!)
    if (head.startsWith('#EXTM3U') && /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE)|#EXTINF:/i.test(text)) {
      const isInline = Boolean(extraMeta.inlineManifest) || !/^https?:\/\//i.test(url);
      const isStandardM3u8 = /\.m3u8(\?|$)/i.test(url) || /mpegurl/i.test(contentType || '');
      // Record live HLS playlist in memory (used by Telegram Web HLS 2-hour streaming videos!)
      try {
        const isMaster = /#EXT-X-STREAM-INF:/i.test(text);
        let durationSec = 0;
        let segmentCount = 0;
        if (!isMaster) {
          const reDur = /#EXTINF:\s*([\d.]+)/gi;
          let m;
          while ((m = reDur.exec(text)) !== null) {
            durationSec += parseFloat(m[1]) || 0;
            segmentCount++;
          }
        }
        const entry = {
          url: isInline ? (extraMeta.baseUrl || location.href) : url,
          text,
          isMaster,
          durationSec,
          segmentCount,
          updatedAt: Date.now()
        };
        const idx = capturedHlsPlaylists.findIndex((x) => x.url === entry.url && x.isMaster === entry.isMaster);
        if (idx >= 0) capturedHlsPlaylists.splice(idx, 1);
        capturedHlsPlaylists.push(entry);
        if (capturedHlsPlaylists.length > 24) capturedHlsPlaylists.shift();
      } catch {}
      reportDiscoveredUrl(
        isInline ? (extraMeta.baseUrl || location.href) : url,
        'hls',
        'application/vnd.apple.mpegurl',
        {
          disguised: !isStandardM3u8,
          encapsulation: extraMeta.encapsulation || (isInline ? 'HLS (JS解密内存流)' : isStandardM3u8 ? 'HLS (M3U8)' : 'HLS (伪装后缀)'),
          inlineManifest: text.length < 512 * 1024 ? text : undefined,
          ...extraMeta
        }
      );
      return;
    }

    // 2. Disguised DASH MPD manifest
    if ((head.startsWith('<?xml') || head.startsWith('<MPD') || /<MPD[\s>]/i.test(head)) &&
        /<MPD[\s>]/i.test(head) &&
        /AdaptationSet|Representation|SegmentTemplate|BaseURL/i.test(text.slice(0, 6000))) {
      reportDiscoveredUrl(url, 'dash', 'application/dash+xml', {
        disguised: true,
        encapsulation: extraMeta.encapsulation || 'DASH (MPD)',
        ...extraMeta
      });
      return;
    }

    // 3. JSON / JS API response carrying real video links (playurl, m3u8, flv, mp4, mpd, webm)
    if (text.length < 400000 && (/json|javascript|text/i.test(contentType || '') || head.startsWith('{') || head.startsWith('['))) {
      const unescaped = text.replace(/\\\//g, '/').replace(/\\u002[fF]/g, '/').replace(/\\u0026/g, '&');
      const urlRe = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mpd|flv|f4v|mp4|m4v|webm)(?:\?[^\s"'<>\\]*)?/gi;
      let match;
      let count = 0;
      while ((match = urlRe.exec(unescaped)) !== null && count < 10) {
        const found = match[0];
        if (/\.(png|jpg|jpeg|gif|webp|svg|css|js)(\?|$)/i.test(found)) continue;
        const low = found.toLowerCase();
        const mk = low.includes('.m3u8') ? 'hls' : low.includes('.mpd') ? 'dash' : (low.includes('.flv') || low.includes('.f4v')) ? 'flv' : 'video';
        reportDiscoveredUrl(found, mk, '', { fromApi: true });
        count++;
      }
    }
  }

  async function inspectBinaryPayload(url, contentType, arrayBuf) {
    if (!arrayBuf || arrayBuf.byteLength < 16 || arrayBuf.byteLength > 2 * 1024 * 1024) return;
    if (isPngBuffer(arrayBuf)) {
      const unwrapped = await unwrapPngPayloadIfPresent(arrayBuf);
      if (unwrapped && unwrapped.byteLength > 16) {
        const u8 = new Uint8Array(unwrapped, 0, Math.min(32, unwrapped.byteLength));
        const prefix = String.fromCharCode(...u8);
        if (prefix.includes('#EXTM3U') || prefix.includes('<MPD') || prefix.includes('<?xml')) {
          const text = new TextDecoder('utf-8', { fatal: false }).decode(unwrapped);
          inspectTextPayload(url, contentType, text, {
            pngWrapped: true,
            encapsulation: 'PNG伪装封装 HLS'
          });
        }
      }
      return;
    }

    const u8 = new Uint8Array(arrayBuf, 0, Math.min(40, arrayBuf.byteLength));
    const prefix = String.fromCharCode(...u8);
    if (prefix.includes('#EXTM3U') || prefix.includes('<MPD') || prefix.includes('<?xml')) {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(arrayBuf);
      inspectTextPayload(url, contentType, text);
    }
  }

  // ---------- 1. Hook window.fetch ----------
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      const fullUrl = resolveUrl(reqUrl);
      const promise = origFetch.apply(this, args);
      promise.then((resp) => {
        try {
          if (!resp || !resp.ok || resp.type === 'opaque') return;
          const finalUrl = resp.url || fullUrl;
          const ct = (resp.headers.get('content-type') || '').toLowerCase();
          const len = parseInt(resp.headers.get('content-length') || '0', 10) || 0;

          const looksInspectable =
            /mpegurl|dash\+xml|xml|json|text\/plain|javascript|octet-stream|image\/png/i.test(ct) ||
            /\.(m3u8|mpd|txt|json|png|key|list)(\?|$)/i.test(finalUrl) ||
            /(m3u8|playlist|manifest|playurl|videoinfo|getvideo|hls|hls_quality|stream|vod|\/media\/|\/api\/)/i.test(finalUrl);

          if (looksInspectable && (len === 0 || len < 2 * 1024 * 1024)) {
            if (/image\/png/i.test(ct) || /\.png(\?|$)/i.test(finalUrl)) {
              resp.clone().arrayBuffer().then((buf) => {
                inspectBinaryPayload(finalUrl, ct, buf);
              }).catch(() => {});
            } else if (/octet-stream/i.test(ct)) {
              resp.clone().arrayBuffer().then((buf) => {
                inspectBinaryPayload(finalUrl, ct, buf);
              }).catch(() => {});
            } else {
              resp.clone().text().then((txt) => {
                inspectTextPayload(finalUrl, ct, txt);
              }).catch(() => {});
            }
          }
        } catch {}
      }).catch(() => {});
      return promise;
    };
  }

  // ---------- 2. Hook XMLHttpRequest ----------
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__vgUrl = resolveUrl(typeof url === 'string' ? url : String(url || ''));
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const finalUrl = this.responseURL || this.__vgUrl || '';
        const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
        if (this.responseType === '' || this.responseType === 'text') {
          if (typeof this.responseText === 'string' && this.responseText.length < 2 * 1024 * 1024) {
            inspectTextPayload(finalUrl, ct, this.responseText);
          }
        } else if (this.responseType === 'arraybuffer' && this.response && this.response.byteLength > 16 && this.response.byteLength < 2 * 1024 * 1024) {
          inspectBinaryPayload(finalUrl, ct, this.response);
        } else if (this.responseType === 'blob' && this.response && this.response.size > 16 && this.response.size < 2 * 1024 * 1024) {
          this.response.arrayBuffer().then((buf) => {
            inspectBinaryPayload(finalUrl, ct, buf);
          }).catch(() => {});
        }
      } catch {}
    });
    return origXhrSend.apply(this, args);
  };

  // ---------- 3. Hook HTMLMediaElement.prototype.src (catches JS-set src & detached videos) ----------
  try {
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (srcDesc && srcDesc.set) {
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        enumerable: srcDesc.enumerable,
        get: srcDesc.get,
        set: function (val) {
          try {
            const s = typeof val === 'string' ? val.trim() : '';
            if (/^https?:\/\//i.test(s)) {
              const low = s.toLowerCase();
              const mk = low.includes('.m3u8') ? 'hls' : low.includes('.mpd') ? 'dash' : low.includes('.flv') ? 'flv' : 'video';
              reportDiscoveredUrl(s, mk, '', { fromMediaSrc: true });
            }
          } catch {}
          return srcDesc.set.call(this, val);
        }
      });
    }
  } catch {}

  // ---------- 4. Hook MediaSource / SourceBuffer (MSE Capture) ----------
  function scheduleMseStatusEmit() {
    if (mseReportTimer) return;
    mseReportTimer = setTimeout(() => {
      mseReportTimer = null;
      const tracks = [];
      for (const t of mseTracks.values()) {
        tracks.push({
          id: t.id,
          kind: t.kind,
          mime: t.mime,
          totalBytes: t.totalBytes,
          chunkCount: t.chunks.length,
          drm: drmDetected
        });
      }
      if (tracks.length > 0) {
        emit({ kind: 'mse_tracks_update', tracks, drm: drmDetected });
      }
    }, 900);
  }

  if (window.MediaSource && typeof MediaSource.prototype.addSourceBuffer === 'function') {
    const origAddSB = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mimeType) {
      const sb = origAddSB.call(this, mimeType);
      try {
        const mime = String(mimeType || '');
        const isAudio = /^audio\//i.test(mime);
        const trackId = `mse_${++mseTrackSeq}`;
        const track = {
          id: trackId,
          kind: isAudio ? 'audio' : 'video',
          mime,
          chunks: [],
          totalBytes: 0,
          capped: false,
          updatedAt: Date.now()
        };
        mseTracks.set(trackId, track);

        const origAppend = sb.appendBuffer;
        if (typeof origAppend === 'function') {
          sb.appendBuffer = function (data) {
            try {
              if (!drmDetected && !track.capped && data) {
                let bytes = null;
                if (data instanceof ArrayBuffer) {
                  bytes = new Uint8Array(data.slice(0));
                } else if (ArrayBuffer.isView(data)) {
                  bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
                }
                if (bytes && bytes.byteLength > 0) {
                  if (track.totalBytes + bytes.byteLength <= MAX_MSE_TRACK_BYTES) {
                    track.chunks.push(bytes);
                    track.totalBytes += bytes.byteLength;
                    track.updatedAt = Date.now();
                    scheduleMseStatusEmit();
                  } else {
                    track.capped = true;
                  }
                }
              }
            } catch {}
            return origAppend.call(this, data);
          };
        }
      } catch {}
      return sb;
    };
  }

  // ---------- 5. Hook URL.createObjectURL (JS-decrypted Blob M3U8/MPD + Direct Video Blobs + Keep Blob Ref!) ----------
  // CRITICAL: Telegram Web often calls URL.revokeObjectURL(blobUrl) right after <video> loads it,
  // or caches video blobs in memory! Keeping a weak/bounded map of `blobUrl -> Blob` ensures we can
  // ALWAYS read the exact MP4 bytes even if Telegram revoked the blobUrl or attached a MediaSource!
  const capturedBlobMap = new Map(); // blobUrl -> Blob
  const capturedMediaSourceBlobSet = new Set(); // blobUrl -> MediaSource (cannot be fetched!)

  const origCreateObjectURL = URL.createObjectURL;
  if (typeof origCreateObjectURL === 'function') {
    URL.createObjectURL = function (obj) {
      const blobUrl = origCreateObjectURL.call(this, obj);
      try {
        if (window.MediaSource && obj instanceof MediaSource) {
          capturedMediaSourceBlobSet.add(blobUrl);
          if (capturedMediaSourceBlobSet.size > 60) capturedMediaSourceBlobSet.clear();
        } else if (obj instanceof Blob) {
          const btype = (obj.type || '').toLowerCase();
          if (obj.size > 16 * 1024 && (/^(video|audio)\//i.test(btype) || btype === '' || btype === 'application/octet-stream')) {
            capturedBlobMap.set(blobUrl, obj);
            if (capturedBlobMap.size > 24) {
              const firstKey = capturedBlobMap.keys().next().value;
              capturedBlobMap.delete(firstKey);
            }
          }
          // A. Catch JS-decrypted M3U8 or DASH MPD placed in a Blob (e.g. encrypted API -> JS decrypt -> Blob -> hls.js/shaka)
          if (obj.size >= 24 && obj.size < 1.5 * 1024 * 1024 &&
              (/mpegurl|dash\+xml|xml|text\/plain|application\/octet-stream|^$/i.test(btype))) {
            obj.text().then((txt) => {
              const trimmed = txt.trimStart();
              if (trimmed.startsWith('#EXTM3U') && /#EXTINF:|#EXT-X-STREAM-INF:/i.test(txt)) {
                inspectTextPayload(blobUrl, 'application/vnd.apple.mpegurl', txt, {
                  inlineManifest: txt,
                  baseUrl: location.href,
                  encapsulation: 'HLS (JS解密内存流)'
                });
              } else if ((trimmed.startsWith('<?xml') || trimmed.startsWith('<MPD')) && /<MPD[\s>]/i.test(trimmed)) {
                inspectTextPayload(blobUrl, 'application/dash+xml', txt, {
                  inlineManifest: txt,
                  baseUrl: location.href,
                  encapsulation: 'DASH (JS解密内存流)'
                });
              }
            }).catch(() => {});
          }
          // B. Direct video/audio blob
          if (obj.size > 50 * 1024 && /^(video|audio)\//i.test(btype)) {
            emit({
              kind: 'blob_video_created',
              blobUrl,
              mime: obj.type,
              size: obj.size
            });
          }
        }
      } catch {}
      return blobUrl;
    };
  }

  // ---------- 6. Detect DRM (EME: Widevine / PlayReady / FairPlay) ----------
  if (navigator.requestMediaKeySystemAccess) {
    const origRMKSA = navigator.requestMediaKeySystemAccess.bind(navigator);
    navigator.requestMediaKeySystemAccess = function (keySystem, configs) {
      drmDetected = true;
      emit({ kind: 'drm_detected', keySystem: String(keySystem || '') });
      return origRMKSA(keySystem, configs);
    };
  }

  // ---------- 7. Listen for MSE Export & Universal Stream Recorder Commands ----------
  window.addEventListener('__VG_EXPORT_MSE__', (e) => {
    const detail = e.detail || {};
    const trackId = detail.trackId;
    const reqId = detail.reqId;
    const track = mseTracks.get(trackId);
    if (!track || track.chunks.length === 0) {
      emit({ kind: 'mse_export_result', reqId, ok: false, error: '缓存为空，请先播放视频让播放器加载片段' });
      return;
    }
    try {
      const cleanMime = (track.mime || 'video/mp4').split(';')[0].trim();
      const blob = new Blob(track.chunks, { type: cleanMime });
      const blobUrl = origCreateObjectURL.call(URL, blob);
      emit({
        kind: 'mse_export_result',
        reqId,
        ok: true,
        blobUrl,
        mime: cleanMime,
        size: blob.size,
        trackKind: track.kind
      });
    } catch (err) {
      emit({ kind: 'mse_export_result', reqId, ok: false, error: String(err) });
    }
  });

  // Universal non-DRM live stream capture (<video>.captureStream()) for exotic WebAssembly/Canvas/custom players
  function pickBestVideoForCapture() {
    const videos = Array.from(document.querySelectorAll('video'));
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const r = v.getBoundingClientRect();
      if (r.width < 120 || r.height < 80) continue;
      const score = r.width * r.height * (!v.paused && !v.ended ? 10 : 1);
      if (score > bestScore) { bestScore = score; best = v; }
    }
    return best;
  }

  window.addEventListener('__VG_RECORDER_CMD__', (e) => {
    const detail = e.detail || {};
    const cmd = detail.cmd;
    const reqId = detail.reqId;

    if (cmd === 'start') {
      if (activeRecorder && activeRecorder.state === 'recording') {
        emit({ kind: 'recorder_reply', reqId, ok: true, recording: true, startedAt: recorderStartedAt });
        return;
      }
      const video = pickBestVideoForCapture();
      if (!video) {
        emit({ kind: 'recorder_reply', reqId, ok: false, error: '未找到正在播放的视频元素' });
        return;
      }
      const captureFn = video.captureStream || video.mozCaptureStream;
      if (typeof captureFn !== 'function') {
        emit({ kind: 'recorder_reply', reqId, ok: false, error: '当前浏览器不支持 captureStream 录制' });
        return;
      }
      try {
        const stream = captureFn.call(video);
        const preferredMimes = [
          'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
          'video/mp4',
          'video/webm;codecs=vp9,opus',
          'video/webm;codecs=vp8,opus',
          'video/webm'
        ];
        const mimeType = preferredMimes.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
        recorderChunks = [];
        const mr = mimeType ? new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4000000 }) : new MediaRecorder(stream);
        mr.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) recorderChunks.push(ev.data);
        };
        mr.start(1000);
        activeRecorder = mr;
        recorderStartedAt = Date.now();
        emit({ kind: 'recorder_reply', reqId, ok: true, recording: true, mimeType: mr.mimeType || mimeType, startedAt: recorderStartedAt });
      } catch (err) {
        emit({ kind: 'recorder_reply', reqId, ok: false, error: `无法捕获画面（可能跨域受限或已启用 DRM）：${err.message || err}` });
      }
    } else if (cmd === 'stop') {
      if (!activeRecorder) {
        emit({ kind: 'recorder_reply', reqId, ok: false, error: '当前没有进行中的录制' });
        return;
      }
      const mr = activeRecorder;
      activeRecorder = null;
      mr.onstop = () => {
        try {
          const outMime = mr.mimeType || 'video/webm';
          const blob = new Blob(recorderChunks, { type: outMime });
          recorderChunks = [];
          const blobUrl = origCreateObjectURL.call(URL, blob);
          emit({ kind: 'recorder_reply', reqId, ok: true, recording: false, blobUrl, size: blob.size, mime: outMime });
        } catch (err) {
          emit({ kind: 'recorder_reply', reqId, ok: false, error: String(err) });
        }
      };
      try { mr.stop(); } catch (err) {
        emit({ kind: 'recorder_reply', reqId, ok: false, error: String(err) });
      }
    } else if (cmd === 'status') {
      emit({
        kind: 'recorder_reply',
        reqId,
        ok: true,
        recording: Boolean(activeRecorder && activeRecorder.state === 'recording'),
        startedAt: recorderStartedAt
      });
    }
  });

  // ---------- 8. Site-specific Page State Sniffer (Pornhub flashvars / Pinterest initial JSON) ----------
  function scanSitePlayerGlobals() {
    try {
      // Pornhub exposes window.flashvars_<id>.mediaDefinitions with direct MP4 & HLS URLs + quality
      if (/pornhub\./i.test(location.hostname)) {
        for (const key of Object.keys(window)) {
          if (!/^flashvars_/i.test(key)) continue;
          const fv = window[key];
          const defs = fv && fv.mediaDefinitions;
          if (!Array.isArray(defs)) continue;
          for (const d of defs) {
            const u = d && typeof d.videoUrl === 'string' ? d.videoUrl.trim() : '';
            if (!u || !/^https?:\/\//i.test(u)) continue;
            const fmt = String(d.format || '').toLowerCase();
            if (fmt === 'mp4' || /\.mp4(\?|$)/i.test(u)) {
              // If videoUrl points to a media JSON list (get_media?s=...), fetch it to grab real MP4s!
              if (/get_media/i.test(u)) {
                origFetch.call(window, u, { credentials: 'include' })
                  .then((r) => r.ok ? r.json() : null)
                  .then((arr) => {
                    if (!Array.isArray(arr)) return;
                    for (const entry of arr) {
                      if (entry && typeof entry.videoUrl === 'string' && /^https?:\/\//i.test(entry.videoUrl)) {
                        const h = parseInt(entry.quality, 10) || 0;
                        reportDiscoveredUrl(entry.videoUrl, 'video', 'video/mp4', {
                          height: h,
                          fromApi: true
                        });
                      }
                    }
                  })
                  .catch(() => {});
              } else {
                reportDiscoveredUrl(u, 'video', 'video/mp4', {
                  height: parseInt(d.quality, 10) || 0,
                  fromApi: true
                });
              }
            } else if (fmt === 'hls' || /\.m3u8(\?|$)/i.test(u)) {
              reportDiscoveredUrl(u, 'hls', 'application/vnd.apple.mpegurl', {
                height: parseInt(d.quality, 10) || 0,
                fromApi: true
              });
            }
          }
        }
      }
    } catch {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(scanSitePlayerGlobals, 600), { once: true });
  } else {
    setTimeout(scanSitePlayerGlobals, 600);
  }

  // ---------- 9. Service-Worker / Page-Origin Stream Fetcher (Telegram Web K/A `/stream/` & `/progressive/`!) ----------
  // Telegram Web serves videos (even "restricted / no-download" channel videos!) through a local Service Worker
  // at `https://web.telegram.org/k/stream/{...}` or `https://web.telegram.org/a/progressive/...`.
  // External tools (Python/yt-dlp) hit HTTP 302 because that URL only exists inside Chrome's Service Worker!
  // Fetching it inside the page's MAIN world with Range chunks bypasses the 302 completely and reads the exact MP4 bytes!
  // CRITICAL: Wait for chunk ack from background (`__VG_PAGE_STREAM_ACK__`) so we have proper backpressure
  // and NEVER flood chrome.runtime.sendMessage or overflow Native Host stdio!
  const activePageStreamCancels = new Set();
  const pageStreamChunkAcks = new Map(); // seq -> resolve()
  let pageStreamSeq = 0;

  function u8ToBase64(u8) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(u8.length, i + step)));
    }
    return btoa(bin);
  }

  window.addEventListener('__VG_CANCEL_PAGE_STREAM__', (ev) => {
    const taskId = ev?.detail?.taskId;
    if (taskId) activePageStreamCancels.add(taskId);
  });

  window.addEventListener('__VG_PAGE_STREAM_ACK__', (ev) => {
    const seq = ev?.detail?.seq;
    if (seq && pageStreamChunkAcks.has(seq)) {
      const fn = pageStreamChunkAcks.get(seq);
      pageStreamChunkAcks.delete(seq);
      fn(ev?.detail);
    }
  });

  function sendChunkWithBackpressure(taskId, u8Slice, loaded, totalBytes) {
    return new Promise((resolve, reject) => {
      const seq = ++pageStreamSeq;
      const timer = setTimeout(() => {
        pageStreamChunkAcks.delete(seq);
        reject(new Error('写入本地磁盘超时，请检查本地引擎是否运行'));
      }, 30000);
      pageStreamChunkAcks.set(seq, (ack) => {
        clearTimeout(timer);
        if (ack && ack.ok === false) {
          reject(new Error(ack.error || '写入本地文件失败'));
        } else {
          resolve();
        }
      });
      emit({
        kind: 'page_stream_event',
        taskId,
        seq,
        stage: 'chunk',
        data: u8ToBase64(u8Slice),
        loaded,
        totalBytes
      });
    });
  }

  // Helper: fetch a URL with Range using XHR / fetch!
  // CRITICAL: Telegram Web K Service Worker checks `event.request.headers.get('range')` AND
  // if `url` is a same-origin `/k/stream/...` or `/a/progressive/...`, we MUST preserve exact URL encoding
  // and pass `mode: 'same-origin'` (or XHR). Never send extra custom headers that trigger CORS preflight!
  function fetchRangeViaXhrOrFetch(url, rangeHeader) {
    return new Promise((resolve, reject) => {
      const isSameOrigin = (() => {
        try { return new URL(url, location.href).origin === location.origin; } catch { return true; }
      })();
      const tryXhr = (prevErr) => {
        try {
          const xhr = new XMLHttpRequest();
          origXhrOpen.call(xhr, 'GET', url, true);
          xhr.responseType = 'arraybuffer';
          xhr.withCredentials = isSameOrigin;
          if (rangeHeader) {
            try { xhr.setRequestHeader('Range', rangeHeader); } catch {}
          }
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve({
                status: xhr.status,
                contentRange: xhr.getResponseHeader('Content-Range') || '',
                contentLength: parseInt(xhr.getResponseHeader('Content-Length') || '0', 10) || 0,
                contentType: (xhr.getResponseHeader('Content-Type') || '').toLowerCase(),
                bytes: new Uint8Array(xhr.response || new ArrayBuffer(0))
              });
            } else {
              reject(new Error(`XHR HTTP ${xhr.status} (${url.slice(0, 60)})`));
            }
          };
          xhr.onerror = () => reject(new Error(`XHR网络失败 | fetch: ${prevErr?.message || ''} | url: ${url.slice(0, 75)}`));
          xhr.ontimeout = () => reject(new Error('XHR读取超时(30s)'));
          xhr.timeout = 30000;
          origXhrSend.call(xhr);
        } catch (e) {
          reject(e);
        }
      };

      const opts = { credentials: isSameOrigin ? 'include' : 'omit' };
      if (rangeHeader) opts.headers = { Range: rangeHeader };
      origFetch.call(window, url, opts)
        .then(async (resp) => {
          if (!resp.ok && resp.status !== 206) {
            throw new Error(`HTTP ${resp.status}`);
          }
          const bytes = new Uint8Array(await resp.arrayBuffer());
          resolve({
            status: resp.status,
            contentRange: resp.headers.get('Content-Range') || '',
            contentLength: parseInt(resp.headers.get('Content-Length') || '0', 10) || 0,
            contentType: (resp.headers.get('Content-Type') || '').toLowerCase(),
            bytes
          });
        })
        .catch((err) => {
          // If cross-origin omit failed with 403/CORS, try once with credentials: 'include' before XHR
          if (!isSameOrigin) {
            const incOpts = { credentials: 'include' };
            if (rangeHeader) incOpts.headers = { Range: rangeHeader };
            origFetch.call(window, url, incOpts)
              .then(async (resp) => {
                if (!resp.ok && resp.status !== 206) throw new Error(`HTTP ${resp.status}`);
                const bytes = new Uint8Array(await resp.arrayBuffer());
                resolve({
                  status: resp.status,
                  contentRange: resp.headers.get('Content-Range') || '',
                  contentLength: parseInt(resp.headers.get('Content-Length') || '0', 10) || 0,
                  contentType: (resp.headers.get('Content-Type') || '').toLowerCase(),
                  bytes
                });
              })
              .catch(() => tryXhr(err));
          } else {
            tryXhr(err);
          }
        });
    });
  }

  // Helper: check browser CacheStorage (Telegram Web K/A caches progressive/stream chunks & blobs in `caches`!)
  async function findInCacheStorage(url) {
    if (!window.caches || typeof caches.keys !== 'function') return null;
    try {
      const names = await caches.keys();
      for (const name of names) {
        const cache = await caches.open(name);
        const direct = await cache.match(url);
        if (direct) return direct;
        // Also try matching by pathname (Telegram Web A stores progressive URLs with varying query params)
        try {
          const targetPath = new URL(url, location.href).pathname;
          const reqs = await cache.keys();
          for (const req of reqs) {
            if (req.url && req.url.includes(targetPath)) {
              const hit = await cache.match(req);
              if (hit) return hit;
            }
          }
        } catch {}
      }
    } catch {}
    return null;
  }

  // Helper: extract real stream URL from a Telegram Web K/A <video> element or active DOM!
  // On non-Telegram sites, ALWAYS trust an explicit http(s) URL passed by caller (e.g. 403 fallback for CDN video)!
  function resolveLiveTelegramStreamUrl(url) {
    if (url && /^https?:\/\//i.test(url) && !/web\.telegram\.org\/(?:[ka]\/)?(?:#|$)/i.test(url)) return url;
    // If caller passed a specific stream/progressive URL, keep it (unless it's a revoked blob)
    if (url && /\/(?:stream|progressive)\//i.test(url)) return url;
    const vids = Array.from(document.querySelectorAll('video'));
    const scored = vids
      .map((v) => {
        const src = v.currentSrc || v.src || (v.querySelector('source')?.src) || '';
        const rect = v.getBoundingClientRect();
        const area = Math.max(0, rect.width) * Math.max(0, rect.height);
        const inViewer = Boolean(v.closest('.media-viewer-whole, #MediaViewer, .MediaViewer, .ckin__player'));
        return { v, src, area, inViewer, playing: !v.paused && !v.ended, hasDur: Number.isFinite(v.duration) && v.duration > 0 };
      })
      .filter((x) => x.src && (/^blob:/i.test(x.src) || /\/(?:stream|progressive)\//i.test(x.src) || /^https?:\/\//i.test(x.src)))
      .sort((a, b) => (b.inViewer - a.inViewer) || (b.playing - a.playing) || (b.hasDur - a.hasDur) || (b.area - a.area));
    return scored[0]?.src || url;
  }

  // Helper: pick best MSE buffered video track if the <video> uses MediaSource (where fetch(blob:) ALWAYS throws Failed to fetch!)
  function getBestMseTrackBlob() {
    let best = null;
    for (const t of mseTracks.values()) {
      if (t.chunks.length > 0 && t.totalBytes > 32 * 1024) {
        if (!best || (t.kind === 'video' && best.kind !== 'video') || t.totalBytes > best.totalBytes) {
          best = t;
        }
      }
    }
    if (!best) return null;
    const cleanMime = (best.mime || 'video/mp4').split(';')[0].trim();
    return new Blob(best.chunks, { type: cleanMime });
  }

  // Helper: parse an HLS media playlist (handling #EXT-X-MAP init segment + #EXT-X-BYTERANGE + regular URI segments)
  function parseHlsMediaPlaylist(playlistText, baseUrl) {
    const lines = String(playlistText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let initMap = null; // { url, byteRange? }
    const segments = []; // { url, byteRange?, duration }
    let pendingDur = 0;
    let pendingRange = null; // { len, off }
    let lastRangeEnd = 0;

    const parseByteRange = (val) => {
      const m = String(val || '').match(/^(\d+)(?:@(\d+))?$/);
      if (!m) return null;
      const len = parseInt(m[1], 10);
      const off = m[2] !== undefined ? parseInt(m[2], 10) : lastRangeEnd;
      lastRangeEnd = off + len;
      return { start: off, end: off + len - 1, len };
    };

    for (const line of lines) {
      if (line.startsWith('#EXT-X-MAP:')) {
        const uriM = line.match(/URI="([^"]+)"/i);
        const brM = line.match(/BYTERANGE="([^"]+)"/i);
        if (uriM) {
          let mapUrl = uriM[1];
          try { mapUrl = new URL(mapUrl, baseUrl).toString(); } catch {}
          let mapRange = null;
          if (brM) {
            const bm = brM[1].match(/^(\d+)(?:@(\d+))?$/);
            if (bm) {
              const len = parseInt(bm[1], 10);
              const off = bm[2] !== undefined ? parseInt(bm[2], 10) : 0;
              mapRange = { start: off, end: off + len - 1, len };
            }
          }
          initMap = { url: mapUrl, byteRange: mapRange };
        }
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        const dm = line.match(/#EXTINF:\s*([\d.]+)/i);
        pendingDur = dm ? parseFloat(dm[1]) : 0;
        continue;
      }
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length).trim());
        continue;
      }
      if (line.startsWith('#')) continue;

      let segUrl = line;
      try { segUrl = new URL(line, baseUrl).toString(); } catch {}
      segments.push({
        url: segUrl,
        byteRange: pendingRange,
        duration: pendingDur
      });
      pendingDur = 0;
      pendingRange = null;
    }

    return { initMap, segments };
  }

  // Helper: pick best captured HLS playlist (preferring highest quality media playlist; auto-resolve master playlist!)
  async function resolveBestCapturedHls(explicitUrl = '') {
    // 1. If explicitUrl itself is an m3u8 / hls playlist, fetch it first!
    const tryText = async (u) => {
      const r = await fetchRangeViaXhrOrFetch(u, '');
      const txt = new TextDecoder('utf-8', { fatal: false }).decode(r.bytes);
      if (txt.trimStart().startsWith('#EXTM3U')) return { url: u, text: txt };
      return null;
    };

    let candidate = null;
    if (explicitUrl && (/\.m3u8|hls_quality|hls_playlist|master\.m3u8/i.test(explicitUrl))) {
      try { candidate = await tryText(explicitUrl); } catch {}
    }

    // 2. Otherwise inspect capturedHlsPlaylists (most recent media playlist first, or master playlist!)
    if (!candidate && capturedHlsPlaylists.length > 0) {
      // Sort: recent media playlists with many segments first, then master playlists
      const sorted = [...capturedHlsPlaylists].sort((a, b) => {
        if (b.updatedAt - a.updatedAt > 120000) return 1;
        if (a.updatedAt - b.updatedAt > 120000) return -1;
        if (a.isMaster !== b.isMaster) return a.isMaster ? 1 : -1;
        return (b.segmentCount - a.segmentCount) || (b.updatedAt - a.updatedAt);
      });
      candidate = sorted[0];
    }

    // 2b. Also scan `performance.getEntriesByType('resource')` for Telegram HLS m3u8/hls_quality URLs
    //     (catches playlists fetched inside Web Workers / hls.js before our fetch/XHR hook or via SW!)
    if (!candidate && typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      try {
        const entries = performance.getEntriesByType('resource') || [];
        const hlsUrls = entries
          .map((e) => e && e.name ? String(e.name) : '')
          .filter((u) => /web\.telegram\.org/i.test(u) && /(?:hls_quality|hls_playlist|\.m3u8)/i.test(u))
          .reverse();
        for (const u of hlsUrls.slice(0, 6)) {
          try {
            const found = await tryText(u);
            if (found) {
              candidate = found;
              break;
            }
          } catch {}
        }
      } catch {}
    }

    // 2c. Also scan CacheStorage for any cached `.m3u8` / `#EXTM3U` Telegram HLS playlist!
    if (!candidate && window.caches && typeof caches.keys === 'function') {
      try {
        const names = await caches.keys();
        outerCache: for (const name of names) {
          const cache = await caches.open(name);
          const reqs = await cache.keys();
          for (let i = reqs.length - 1; i >= 0; i--) {
            const reqUrl = reqs[i]?.url || '';
            if (/(?:hls_quality|hls_playlist|\.m3u8)/i.test(reqUrl)) {
              const hit = await cache.match(reqs[i]);
              if (hit) {
                const txt = await hit.clone().text();
                if (txt.trimStart().startsWith('#EXTM3U')) {
                  candidate = { url: reqUrl, text: txt };
                  break outerCache;
                }
              }
            }
          }
        }
      } catch {}
    }

    if (!candidate || !candidate.text) return null;

    // 3. If it's a master playlist (#EXT-X-STREAM-INF), pick highest bandwidth variant and fetch its media playlist!
    if (/#EXT-X-STREAM-INF:/i.test(candidate.text)) {
      const lines = candidate.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const variants = [];
      let bw = 0;
      for (const line of lines) {
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
          const m = line.match(/BANDWIDTH=(\d+)/i);
          bw = m ? parseInt(m[1], 10) : 0;
        } else if (!line.startsWith('#')) {
          let vUrl = line;
          try { vUrl = new URL(line, candidate.url).toString(); } catch {}
          variants.push({ url: vUrl, bw });
          bw = 0;
        }
      }
      variants.sort((a, b) => b.bw - a.bw);
      if (variants.length > 0) {
        try {
          const sub = await tryText(variants[0].url);
          if (sub) candidate = sub;
        } catch {}
      }
    }

    const parsed = parseHlsMediaPlaylist(candidate.text, candidate.url);
    if (!parsed.segments.length) return null;
    return { url: candidate.url, ...parsed };
  }

  // Download an ENTIRE Telegram Web / page-SW HLS video (even 2-hour movies!) straight from the page's Service Worker!
  // Handles both:
  //   - Single-file BYTERANGE HLS (where all segments point to one full MP4 file -> 6-way parallel contiguous 1MB chunks!)
  //   - Multi-segment HLS (.ts / .m4s segments -> 6-way parallel lookahead prefetch + async disk pipeline!)
  async function downloadPageHlsStream(taskId, hls, emitStream) {
    const { initMap, segments } = hls;

    // Fast path: Check if EVERY segment points to the SAME underlying video URL with BYTERANGE (Telegram Web K/A HLS over single MP4)!
    const uniqueUrls = new Set(segments.map((s) => s.url));
    const allByteRange = segments.length > 0 && segments.every((s) => s.byteRange && s.byteRange.len > 0);
    if (uniqueUrls.size === 1 && allByteRange) {
      let maxEnd = 0;
      if (initMap?.byteRange) maxEnd = Math.max(maxEnd, initMap.byteRange.end);
      for (const s of segments) maxEnd = Math.max(maxEnd, s.byteRange.end);
      const estimatedTotal = maxEnd + 1;

      emitStream({ stage: 'meta', totalBytes: estimatedTotal });
      let loaded = 0;
      let writeChain = Promise.resolve();
      const enqueuePushBuf = (buf) => {
        writeChain = writeChain.then(async () => {
          const SLICE = 512 * 1024; // 512KB raw -> ~682KB base64 (safe & light on RAM!)
          for (let i = 0; i < buf.length; i += SLICE) {
            if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
            const sub = buf.subarray(i, Math.min(buf.length, i + SLICE));
            loaded += sub.length;
            await sendChunkWithBackpressure(taskId, sub, loaded, Math.max(estimatedTotal, loaded));
          }
        });
        return writeChain;
      };

      const fetchOneRange = async (u, br) => {
        const rng = br ? `bytes=${br.start}-${br.end}` : '';
        let lastErr = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
          try {
            const r = await fetchRangeViaXhrOrFetch(u, rng);
            if (r.bytes && r.bytes.length > 0) return r.bytes;
          } catch (e) {
            lastErr = e;
            await new Promise((res) => setTimeout(res, 350 * (attempt + 1)));
          }
        }
        throw lastErr || new Error('HLS 分片读取失败');
      };

      // Merge contiguous small byte-ranges into ~1MB batches to minimize Telegram MTProto round-trips,
      // then run 16 concurrent workers (true worker pool, ZERO head-of-line blocking!)
      const batches = [];
      if (initMap) {
        batches.push({ url: initMap.url, byteRange: initMap.byteRange });
      }
      const BATCH_TARGET = 1024 * 1024; // 1MB aligned batch
      for (const seg of segments) {
        const prev = batches[batches.length - 1];
        if (
          prev &&
          prev.url === seg.url &&
          prev.byteRange &&
          seg.byteRange &&
          prev.byteRange.end + 1 === seg.byteRange.start &&
          (seg.byteRange.end - prev.byteRange.start + 1) <= BATCH_TARGET
        ) {
          prev.byteRange = {
            start: prev.byteRange.start,
            end: seg.byteRange.end,
            len: seg.byteRange.end - prev.byteRange.start + 1
          };
        } else {
          batches.push({ url: seg.url, byteRange: { ...seg.byteRange } });
        }
      }

      // True out-of-order worker pool + bounded memory (prevents Chrome tab OOM on 1GB+ movies!)
      const CONCURRENCY = 6;
      const MAX_BUFFERED_AHEAD = 12;
      const readyMap = new Map();
      let nextToFetch = 0;
      let nextToWrite = 0;
      let fatalErr = null;
      let notifyWrite = null;
      const wakeWriter = () => { if (notifyWrite) { const fn = notifyWrite; notifyWrite = null; fn(); } };

      const worker = async () => {
        while (!fatalErr && !activePageStreamCancels.has(taskId)) {
          if (nextToFetch - nextToWrite >= MAX_BUFFERED_AHEAD) {
            await new Promise((r) => setTimeout(r, 30));
            continue;
          }
          const idx = nextToFetch++;
          if (idx >= batches.length) break;
          try {
            const bytes = await fetchOneRange(batches[idx].url, batches[idx].byteRange);
            readyMap.set(idx, bytes);
            wakeWriter();
          } catch (e) {
            fatalErr = e;
            wakeWriter();
            break;
          }
        }
      };

      const workers = Array.from({ length: Math.min(CONCURRENCY, batches.length) }, () => worker());
      let pendingWrites = 0;
      while (nextToWrite < batches.length) {
        if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
        if (fatalErr) throw fatalErr;
        if (readyMap.has(nextToWrite)) {
          const bytes = readyMap.get(nextToWrite);
          readyMap.delete(nextToWrite);
          nextToWrite++;
          pendingWrites++;
          const wp = enqueuePushBuf(bytes).finally(() => { pendingWrites--; });
          if (pendingWrites >= 4) await wp;
        } else {
          await new Promise((r) => { notifyWrite = r; setTimeout(r, 80); });
        }
      }
      await Promise.all(workers);
      await writeChain;
      emitStream({ stage: 'done', totalBytes: loaded, remux: true });
      return;
    }

    // Standard multi-segment HLS (e.g. Telegram Web K/A `/k/stream/...` or `.ts`/`.m4s` segments)
    // True 6-worker parallel pool + non-blocking ordered disk flusher
    const totalSegs = segments.length;
    let totalBytesSoFar = 0;
    let estTotalBytes = 0;
    let writeChain = Promise.resolve();
    const enqueuePushSegBuf = (buf, doneSegs) => {
      writeChain = writeChain.then(async () => {
        const SLICE = 512 * 1024;
        for (let i = 0; i < buf.length; i += SLICE) {
          if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
          const sub = buf.subarray(i, Math.min(buf.length, i + SLICE));
          totalBytesSoFar += sub.length;
          if (doneSegs > 0) {
            estTotalBytes = Math.max(totalBytesSoFar, Math.round((totalBytesSoFar / doneSegs) * totalSegs));
          }
          await sendChunkWithBackpressure(taskId, sub, totalBytesSoFar, estTotalBytes || totalBytesSoFar);
        }
      });
      return writeChain;
    };

    const fetchSeg = async (seg) => {
      const rng = seg.byteRange ? `bytes=${seg.byteRange.start}-${seg.byteRange.end}` : '';
      let lastErr = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
        try {
          const r = await fetchRangeViaXhrOrFetch(seg.url, rng);
          if (r.bytes && r.bytes.length > 0) return r.bytes;
        } catch (e) {
          lastErr = e;
          await new Promise((res) => setTimeout(res, 350 * (attempt + 1)));
        }
      }
      throw lastErr || new Error('HLS 分片读取失败');
    };

    if (initMap) {
      const initBytes = await fetchSeg(initMap);
      await enqueuePushSegBuf(initBytes, 0);
    }

    const CONCURRENCY = 6;
    const MAX_BUFFERED_AHEAD = 18;
    const readyMap = new Map();
    let nextToFetch = 0;
    let nextToWrite = 0;
    let fatalErr = null;
    let notifyWrite = null;
    const wakeWriter = () => { if (notifyWrite) { const fn = notifyWrite; notifyWrite = null; fn(); } };

    const worker = async () => {
      while (!fatalErr && !activePageStreamCancels.has(taskId)) {
        if (nextToFetch - nextToWrite >= MAX_BUFFERED_AHEAD) {
          await new Promise((r) => setTimeout(r, 30));
          continue;
        }
        const idx = nextToFetch++;
        if (idx >= totalSegs) break;
        try {
          const bytes = await fetchSeg(segments[idx]);
          readyMap.set(idx, bytes);
          wakeWriter();
        } catch (e) {
          fatalErr = e;
          wakeWriter();
          break;
        }
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, totalSegs) }, () => worker());
    let pendingWrites = 0;
    while (nextToWrite < totalSegs) {
      if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
      if (fatalErr) throw fatalErr;
      if (readyMap.has(nextToWrite)) {
        const bytes = readyMap.get(nextToWrite);
        readyMap.delete(nextToWrite);
        nextToWrite++;
        pendingWrites++;
        const wp = enqueuePushSegBuf(bytes, nextToWrite).finally(() => { pendingWrites--; });
        if (pendingWrites >= 4) await wp;
      } else {
        await new Promise((r) => { notifyWrite = r; setTimeout(r, 80); });
      }
    }
    await Promise.all(workers);
    await writeChain;
    emitStream({ stage: 'done', totalBytes: totalBytesSoFar, remux: true });
  }

  window.addEventListener('__VG_FETCH_PAGE_STREAM__', async (ev) => {
    const taskId = ev?.detail?.taskId;
    const rawUrl = ev?.detail?.url;
    const resumeOffset = Math.max(0, Number(ev?.detail?.resumeOffset) || 0);
    if (!taskId || !rawUrl) return;
    activePageStreamCancels.delete(taskId);

    const emitStream = (payload) => emit({ kind: 'page_stream_event', taskId, ...payload });
    let url = resolveLiveTelegramStreamUrl(rawUrl);

    const streamUint8ToHost = async (u8, remux = false) => {
      const totalBytes = u8.length;
      emitStream({ stage: 'meta', totalBytes });
      const SLICE = 512 * 1024;
      const startAt = resumeOffset > 0 && resumeOffset < totalBytes ? resumeOffset : 0;
      for (let off = startAt; off < totalBytes; off += SLICE) {
        if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
        const sub = u8.subarray(off, Math.min(totalBytes, off + SLICE));
        await sendChunkWithBackpressure(taskId, sub, off + sub.length, totalBytes);
      }
      emitStream({ stage: 'done', totalBytes, remux });
    };

    try {
      // Special case 0: If the explicit URL is an HLS playlist (.m3u8 / hls_quality), download ALL HLS segments!
      if (/\.m3u8|hls_quality|hls_playlist/i.test(url)) {
        const hls = await resolveBestCapturedHls(url);
        if (hls) {
          await downloadPageHlsStream(taskId, hls, emitStream);
          return;
        }
      }

      // Special case A: page-origin `blob:` URL!
      // CRITICAL FIX for 2-hour Telegram videos that only downloaded ~1 minute:
      // Telegram Web plays long videos via HLS (hls.js -> MediaSource -> `blob:https://web.telegram.org/...`)!
      // Previously, we fell back to `getBestMseTrackBlob()` FIRST — which only holds the ~1 minute
      // already buffered in Chrome's SourceBuffer instead of the FULL 2-hour video!
      // NEW PRIORITY:
      //   1. If this `blob:` is a MediaSource (MSE) OR we captured a live HLS playlist on this page,
      //      download the COMPLETE HLS playlist from segment 1 to segment N (all 2 hours!)
      //   2. Check if any `<video>` has a real `/stream/` or `/progressive/` full-file URL!
      //   3. If it's a real non-MSE static Blob (short clip), read the full Blob from `capturedBlobMap` / `origFetch`!
      //   4. Only as a LAST resort use `getBestMseTrackBlob()`!
      if (/^blob:/i.test(url)) {
        const isMseBlob = capturedMediaSourceBlobSet.has(url) || !capturedBlobMap.has(url);

        // 1) Check captured HLS playlist (or performance/CacheStorage HLS playlist) FIRST whenever blob is MSE!
        if (isMseBlob) {
          const hls = await resolveBestCapturedHls();
          if (hls && hls.segments.length > 0) {
            await downloadPageHlsStream(taskId, hls, emitStream);
            return;
          }
        }

        // 2) Check if any <video> on the page has a real `/stream/` or `/progressive/` full-file URL!
        if (isMseBlob) {
          const altVid = Array.from(document.querySelectorAll('video'))
            .map((v) => v.currentSrc || v.src || '')
            .find((s) => /\/(?:stream|progressive)\//i.test(s));
          if (altVid) {
            url = altVid;
          }
        }

        // 3) If still blob:, try real static Blob (short video, non-MSE)
        if (/^blob:/i.test(url)) {
          let blobObj = capturedBlobMap.get(url) || null;
          if (!blobObj && !capturedMediaSourceBlobSet.has(url)) {
            try {
              const resp = await origFetch.call(window, url);
              if (resp.ok) blobObj = await resp.blob();
            } catch {}
          }
          if (blobObj && blobObj.size > 0) {
            const buf = new Uint8Array(await blobObj.arrayBuffer());
            await streamUint8ToHost(buf, false);
            return;
          }
          // 4) Last resort: MSE buffered track — NEVER silently export a 1-minute partial buffer for a 2-hour video!
          const mseBlob = getBestMseTrackBlob();
          if (mseBlob && mseBlob.size > 0) {
            // Check active video duration: if duration > 180s (3 min) and we have no HLS playlist,
            // warn clearly instead of pretending a 1-min buffered fragment is the whole 2-hour movie!
            const activeV = Array.from(document.querySelectorAll('video'))
              .find((v) => (v.currentSrc || v.src) === url) || document.querySelector('video');
            const dur = activeV && Number.isFinite(activeV.duration) ? activeV.duration : 0;
            if (dur > 180 && capturedHlsPlaylists.length === 0) {
              throw new Error(`未捕获到该 ${Math.round(dur / 60)} 分钟视频的完整流清单（当前仅截到播放缓存，非整部影片）：请先按 F5 刷新页面，再重新点开该视频播放 2 秒后点下载！`);
            }
            const buf = new Uint8Array(await mseBlob.arrayBuffer());
            await streamUint8ToHost(buf, true);
            return;
          }
          throw new Error('该 Telegram 视频为流式分段播放，未捕获到完整清单：请关闭视频重新点开播放 1 秒后再点下载');
        }
      }

      // Special case B: Check CacheStorage ONLY if the cached entry is a COMPLETE 200 response (NOT a partial 206 1-minute chunk!!).
      // CRITICAL BUG FIX: Telegram Service Worker caches individual 206 partial chunks in CacheStorage!
      // Previously, `findInCacheStorage(url)` returned a cached 206 chunk (only ~1 minute of a 2-hour video) and exited immediately!
      const cachedResp = await findInCacheStorage(url);
      if (cachedResp && cachedResp.status === 200 && !cachedResp.headers.get('Content-Range')) {
        const buf = new Uint8Array(await cachedResp.clone().arrayBuffer());
        // Only trust CacheStorage shortcut if we also verify Content-Length matches and isn't tiny vs duration
        const cl = parseInt(cachedResp.headers.get('Content-Length') || '0', 10) || 0;
        if (buf.length > 16 * 1024 && (cl === 0 || buf.length >= cl)) {
          await streamUint8ToHost(buf, false);
          return;
        }
      }

      // Step 1: Probe Range via fetch -> XHR fallback!
      // CRITICAL Telegram Web K/A quirk:
      // Telegram Web K's Service Worker parses `bytes=0-` (open-ended!) cleanly, OR `bytes=0-1048575`,
      // and ALWAYS returns `206 Partial Content` with exact `Content-Range: bytes START-END/TOTAL`!
      const CHUNK = 1024 * 1024; // 1MB chunks for fast 2-hour video download
      let firstRes = null;
      const probeRanges = ['bytes=0-', 'bytes=0-524287', 'bytes=0-1048575', ''];
      let lastProbeErr = null;
      for (const rng of probeRanges) {
        try {
          const r = await fetchRangeViaXhrOrFetch(url, rng);
          if (r && r.bytes && r.bytes.length > 0 && !r.contentType.includes('text/html')) {
            firstRes = r;
            break;
          }
        } catch (e) {
          lastProbeErr = e;
        }
      }
      if (!firstRes) {
        throw new Error(`无法读取视频流（${lastProbeErr?.message || '无响应'}）`);
      }

      // Check if the returned payload is actually an HLS playlist (#EXTM3U)!
      if (firstRes.bytes.length < 512 * 1024) {
        const headStr = new TextDecoder('utf-8', { fatal: false }).decode(firstRes.bytes.subarray(0, 64)).trimStart();
        if (headStr.startsWith('#EXTM3U')) {
          const fullTxt = new TextDecoder('utf-8', { fatal: false }).decode(firstRes.bytes);
          const parsed = parseHlsMediaPlaylist(fullTxt, url);
          if (parsed.segments.length > 0) {
            await downloadPageHlsStream(taskId, { url, ...parsed }, emitStream);
            return;
          }
        }
      }

      const crMatch = firstRes.contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
      let totalBytes = 0;
      if (crMatch && crMatch[3] !== '*') {
        totalBytes = parseInt(crMatch[3], 10) || 0;
      } else if (firstRes.status === 200 && firstRes.bytes.length > 0) {
        totalBytes = firstRes.bytes.length;
      }

      // Also check if Telegram Web K encoded `"size": 1234567890` right inside the `/k/stream/{JSON}` URL!
      // That gives us the 100% EXACT full file size even if Content-Range says `/*` or was stripped!
      if (totalBytes <= 0 || totalBytes === firstRes.bytes.length) {
        try {
          const decodedUrl = decodeURIComponent(url);
          const szMatch = decodedUrl.match(/"size"\s*:\s*(\d{5,})/);
          if (szMatch) {
            const urlSize = parseInt(szMatch[1], 10) || 0;
            if (urlSize > totalBytes) totalBytes = urlSize;
          }
        } catch {}
      }

      const firstBuf = firstRes.bytes;
      if (!firstBuf || firstBuf.length === 0) {
        throw new Error('Telegram 视频流返回空数据，请先点开播放视频 1 秒后再重试');
      }
      if (totalBytes <= 0) totalBytes = firstBuf.length;
      emitStream({ stage: 'meta', totalBytes });

      // CRITICAL: Auto-pause active playing Telegram <video> while downloading so the player does NOT
      // compete for Telegram's strict per-DC MTProto download connection pool!
      try {
        document.querySelectorAll('video').forEach((v) => {
          if (!v.paused && !v.ended) v.pause();
        });
      } catch {}

      let offset = 0;
      let writeChain = Promise.resolve();
      const enqueuePushBuf = (buf) => {
        writeChain = writeChain.then(async () => {
          const SLICE = 512 * 1024; // 512KB raw -> ~682KB base64 (safe & light on RAM!)
          for (let i = 0; i < buf.length; i += SLICE) {
            if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
            const sub = buf.subarray(i, Math.min(buf.length, i + SLICE));
            offset += sub.length;
            await sendChunkWithBackpressure(taskId, sub, offset, totalBytes);
          }
        });
        return writeChain;
      };

      // TRUE RESUME SUPPORT: if partial file already exists on disk (`resumeOffset > 0` and `< totalBytes`),
      // skip already-saved bytes and continue fetching straight from `resumeOffset`!
      if (resumeOffset > 0 && resumeOffset < totalBytes) {
        if (resumeOffset < firstBuf.length) {
          offset = resumeOffset;
          await enqueuePushBuf(firstBuf.subarray(resumeOffset));
        } else {
          offset = resumeOffset;
        }
      } else if (resumeOffset >= totalBytes && totalBytes > 0) {
        emitStream({ stage: 'done', totalBytes, remux: false });
        return;
      } else {
        await enqueuePushBuf(firstBuf);
      }

      // Keep fetching contiguous chunks in PARALLEL (6 concurrent Range workers!) until we reach TRUE `totalBytes`!
      // CRITICAL SPEED BOOST for Telegram Web K/A:
      // Previously, single-threaded serial `while (offset < totalBytes)` waited for 1 chunk's MTProto RTT + disk ACK
      // before requesting the next -> stuck at ~40-60 KB/s (331 minutes for 897MB)!
      // Telegram Web K/A Service Worker returns exact MTProto-aligned chunks (typically 512KB or 1MB per request).
      // We detect the SW's exact natural chunk stride from `firstBuf.length` (clamped to 256KB..1MB, aligned to 128KB/512KB)
      // and launch 6 concurrent Range requests ahead in a sliding window, while writing in-order to disk asynchronously!
      if (offset < totalBytes) {
        // CRITICAL: Match Telegram Service Worker's EXACT natural chunk size (typically 512KB = 524288)!
        // Requesting 1MB when SW returns 512KB forces 2 serial MTProto round-trips per worker AND splits chunks!
        // Also keep CONCURRENCY = 6 (Telegram Web K/A uses 1-2 WebSocket connections per DC; 16 floods & causes FLOOD_WAIT backoff!).
        let stride = firstBuf.length;
        if (stride < 262144 || stride > 2097152) {
          stride = 524288; // exact 512KB Telegram MTProto part size
        } else if (stride > 524288 && stride < 1048576) {
          stride = 524288;
        }

        // Build contiguous range jobs from current `offset` to `totalBytes - 1`
        const ranges = [];
        for (let pos = offset; pos < totalBytes; pos += stride) {
          ranges.push({ start: pos, end: Math.min(totalBytes - 1, pos + stride - 1) });
        }

        const fetchExactRange = async (startPos, endPos) => {
          let collected = [];
          let collectedLen = 0;
          let cur = startPos;
          while (cur <= endPos) {
            if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
            let got = null;
            let lastErr = null;
            for (let attempt = 0; attempt < 6; attempt++) {
              if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
              const rngHeader = attempt < 4 ? `bytes=${cur}-${endPos}` : `bytes=${cur}-`;
              try {
                const r = await fetchRangeViaXhrOrFetch(url, rngHeader);
                if (r.bytes && r.bytes.length > 0) {
                  const need = endPos - cur + 1;
                  got = r.bytes.length > need ? r.bytes.subarray(0, need) : r.bytes;
                  break;
                }
              } catch (e) {
                lastErr = e;
                await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
              }
            }
            if (!got || got.length === 0) {
              throw lastErr || new Error(`分段 ${cur}-${endPos} 读取失败`);
            }
            collected.push(got);
            collectedLen += got.length;
            cur += got.length;
          }
          if (collected.length === 1) return collected[0];
          const merged = new Uint8Array(collectedLen);
          let p = 0;
          for (const b of collected) { merged.set(b, p); p += b.length; }
          return merged;
        };

        // True out-of-order 6-worker pool + bounded memory (prevents Chrome tab OOM on 1GB+ movies!)
        const CONCURRENCY = 6;
        const MAX_BUFFERED_AHEAD = 12; // max ~6MB in RAM ahead of writer -> ZERO OOM crash risk!
        const readyMap = new Map();
        let nextToFetch = 0;
        let nextToWrite = 0;
        let fatalErr = null;
        let notifyWrite = null;
        const wakeWriter = () => { if (notifyWrite) { const fn = notifyWrite; notifyWrite = null; fn(); } };

        const worker = async () => {
          while (!fatalErr && !activePageStreamCancels.has(taskId)) {
            if (nextToFetch - nextToWrite >= MAX_BUFFERED_AHEAD) {
              await new Promise((r) => setTimeout(r, 30));
              continue;
            }
            const idx = nextToFetch++;
            if (idx >= ranges.length) break;
            try {
              const buf = await fetchExactRange(ranges[idx].start, ranges[idx].end);
              readyMap.set(idx, buf);
              wakeWriter();
            } catch (e) {
              fatalErr = e;
              wakeWriter();
              break;
            }
          }
        };

        const workers = Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, () => worker());
        let pendingWrites = 0;
        while (nextToWrite < ranges.length) {
          if (activePageStreamCancels.has(taskId)) throw new Error('已取消');
          if (fatalErr) throw fatalErr;
          if (readyMap.has(nextToWrite)) {
            const buf = readyMap.get(nextToWrite);
            readyMap.delete(nextToWrite);
            nextToWrite++;
            pendingWrites++;
            const wp = enqueuePushBuf(buf).finally(() => { pendingWrites--; });
            if (pendingWrites >= 4) await wp;
          } else {
            await new Promise((r) => { notifyWrite = r; setTimeout(r, 80); });
          }
        }
        await Promise.all(workers);
        await writeChain;
      }

      emitStream({ stage: 'done', totalBytes: offset, remux: /\.(?:flv|f4v|webm|mkv|ts|m4s|mov|avi)(\?|$)/i.test(url) });
    } catch (err) {
      emitStream({ stage: 'error', error: err?.message || String(err) });
    } finally {
      activePageStreamCancels.delete(taskId);
    }
  });
})();
