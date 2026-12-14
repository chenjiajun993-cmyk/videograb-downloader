/* VideoGrab IDM - Offscreen Background HLS (.m3u8) Downloader (no new tab opened) */

const activeControllers = new Map(); // taskId -> AbortController
const keyCache = new Map();

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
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
  return `${h}小时${m % 60}分`;
}

function resolveUrl(base, rel) {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    attrs[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [];
  const audioTracks = [];
  const segments = [];
  let mediaSeq = 0;
  let currentKey = null;
  let initMapUrl = null;

  let currentByteRange = null;
  let lastByteEnd = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSeq = parseInt(line.split(':')[1], 10) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if ((attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs.URI) {
        audioTracks.push({
          groupId: attrs['GROUP-ID'] || '',
          uri: resolveUrl(baseUrl, attrs.URI),
          isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES'
        });
      }
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const spec = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      const [lenStr, offStr] = spec.split('@');
      const length = parseInt(lenStr, 10) || 0;
      const offset = offStr !== undefined ? (parseInt(offStr, 10) || 0) : lastByteEnd;
      if (length > 0) {
        currentByteRange = { start: offset, end: offset + length - 1 };
        lastByteEnd = offset + length;
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const next = lines[i + 1];
      if (next && !next.startsWith('#')) {
        variants.push({
          url: resolveUrl(baseUrl, next),
          bandwidth: parseInt(attrs.BANDWIDTH || '0', 10),
          resolution: attrs.RESOLUTION || '',
          audioGroup: attrs.AUDIO || ''
        });
        i++;
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      if (attrs.METHOD === 'NONE') {
        currentKey = null;
      } else {
        currentKey = {
          method: attrs.METHOD || 'NONE',
          uri: attrs.URI ? resolveUrl(baseUrl, attrs.URI) : null,
          iv: attrs.IV || null
        };
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        let mapRange = null;
        if (attrs.BYTERANGE) {
          const [lenStr, offStr] = attrs.BYTERANGE.split('@');
          const length = parseInt(lenStr, 10) || 0;
          const offset = parseInt(offStr || '0', 10) || 0;
          if (length > 0) mapRange = { start: offset, end: offset + length - 1 };
        }
        initMapUrl = { url: resolveUrl(baseUrl, attrs.URI), byteRange: mapRange };
      }
    } else if (!line.startsWith('#')) {
      segments.push({
        index: segments.length,
        seq: mediaSeq + segments.length,
        url: resolveUrl(baseUrl, line),
        byteRange: currentByteRange,
        key: currentKey ? { ...currentKey } : null
      });
      currentByteRange = null;
    }
  }

  return { variants, audioTracks, segments, initMapUrl };
}

function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, '').padStart(32, '0');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function seqToIv(seq) {
  const iv = new Uint8Array(16);
  let n = BigInt(seq);
  for (let i = 15; i >= 0; i--) {
    iv[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return iv;
}

async function safeFetch(url, opts = {}) {
  try {
    return await fetch(url, { credentials: 'include', ...opts });
  } catch {
    return await fetch(url, { ...opts, credentials: 'omit' });
  }
}

async function getCryptoKey(uri, signal) {
  if (keyCache.has(uri)) return keyCache.get(uri);
  const resp = await safeFetch(uri, { signal });
  if (!resp.ok) throw new Error(`获取密钥失败 HTTP ${resp.status}`);
  const raw = await resp.arrayBuffer();
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
  keyCache.set(uri, key);
  return key;
}

async function fetchWithRetry(url, signal, retries = 3, byteRange = null) {
  let lastErr = null;
  const headers = {};
  if (byteRange && Number.isFinite(byteRange.start) && Number.isFinite(byteRange.end)) {
    headers['Range'] = `bytes=${byteRange.start}-${byteRange.end}`;
  }
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      let resp;
      try {
        resp = await fetch(url, { signal, credentials: 'include', headers });
      } catch (corsErr) {
        // Fallback: if CDN sends Access-Control-Allow-Origin: *, credentials:'include' fails with TypeError; retry with 'omit'!
        resp = await fetch(url, { signal, credentials: 'omit', headers });
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.arrayBuffer();
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      await new Promise((r) => setTimeout(r, 350 * attempt));
    }
  }
  throw lastErr;
}

function reportProgress(taskId, taskPatch) {
  chrome.runtime.sendMessage({
    type: 'VG_OFFSCREEN_HLS_PROGRESS',
    taskId,
    task: taskPatch
  }).catch(() => {});
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_CHUNK_ROUD = 0x726f5564; // 'roUd'

function isPngBuffer(buf) {
  if (!buf || buf.byteLength < PNG_SIG.length) return false;
  const u8 = new Uint8Array(buf, 0, PNG_SIG.length);
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (u8[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

// Unwrap PNG-container disguised payloads (e.g. Shaka responseFilter 'roUd' chunk + deflate)
async function unwrapPngWrappedBuffer(buf) {
  if (!isPngBuffer(buf)) return buf;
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
  return buf;
}

// Strip fake PNG/JPEG/GIF/BMP header prepended by anti-hotlink CDNs before the MPEG-TS 0x47 sync byte
function stripDisguisedTsHeader(bytes) {
  if (!bytes || bytes.length < 376) return bytes;
  // Already valid MPEG-TS (0x47 every 188 bytes)
  if (bytes[0] === 0x47 && bytes[188] === 0x47) return bytes;
  // Check for fMP4 box ('ftyp' / 'styp' / 'moof' / 'mdat') -> do not touch
  if (bytes.length >= 8) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (['ftyp', 'styp', 'moof', 'mdat', 'sidx'].includes(box)) return bytes;
  }
  // Scan first 4KB for 3 consecutive MPEG-TS sync bytes spaced 188 bytes apart
  const scanLimit = Math.min(4096, bytes.length - 377);
  for (let i = 1; i < scanLimit; i++) {
    if (bytes[i] === 0x47 && bytes[i + 188] === 0x47 && bytes[i + 376] === 0x47) {
      return bytes.subarray(i);
    }
  }
  return bytes;
}

async function ensureRefererRule(targetUrl, referer, origin = '') {
  if (!targetUrl || !referer) return;
  try {
    await chrome.runtime.sendMessage({
      type: 'VG_ENSURE_REFERER_RULE',
      url: targetUrl,
      referer,
      origin
    });
  } catch {}
}

function appendQueryIfMissing(segUrl, playlistUrl) {
  try {
    const p = new URL(playlistUrl);
    if (!p.search) return null;
    const s = new URL(segUrl);
    if (s.search) return null;
    s.search = p.search;
    return s.toString();
  } catch {
    return null;
  }
}

async function runHlsJob({ taskId, url, referer = '', origin = '', inlineManifest = '', filename, concurrency = 16 }) {
  const controller = new AbortController();
  const signal = controller.signal;
  activeControllers.set(taskId, controller);

  try {
    reportProgress(taskId, { status: 'downloading', percent: 0, error: '' });

    let playlistUrl = url;
    let parsed = null;
    let networkErr = null;

    // Prefer fresh fetch when url is a real HTTP(S) playlist (to follow master -> media variants),
    // and fall back to the captured inlineManifest if the server rejects re-fetching (e.g. one-time signed M3U8 token or Blob URL).
    if (/^https?:\/\//i.test(playlistUrl)) {
      try {
        for (let depth = 0; depth < 3; depth++) {
          await ensureRefererRule(playlistUrl, referer, origin);
          const resp = await safeFetch(playlistUrl, { signal });
          if (!resp.ok) throw new Error(`拉取 M3U8 失败 HTTP ${resp.status}`);
          const rawBuf = await resp.arrayBuffer();
          const unwrappedBuf = await unwrapPngWrappedBuffer(rawBuf);
          const text = new TextDecoder('utf-8', { fatal: false }).decode(unwrappedBuf);
          parsed = parseM3U8(text, playlistUrl);
          if (parsed.variants.length > 0 && parsed.segments.length === 0) {
            parsed.variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
            playlistUrl = parsed.variants[0].url;
          } else {
            break;
          }
        }
      } catch (err) {
        networkErr = err;
        parsed = null;
      }
    }

    if ((!parsed || parsed.segments.length === 0) && inlineManifest && inlineManifest.includes('#EXTM3U')) {
      parsed = parseM3U8(inlineManifest, playlistUrl);
      if (parsed.variants.length > 0 && parsed.segments.length === 0) {
        parsed.variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        const subUrl = parsed.variants[0].url;
        await ensureRefererRule(subUrl, referer, origin);
        const resp = await safeFetch(subUrl, { signal });
        if (resp.ok) {
          const rawBuf = await resp.arrayBuffer();
          const unwrappedBuf = await unwrapPngWrappedBuffer(rawBuf);
          const text = new TextDecoder('utf-8', { fatal: false }).decode(unwrappedBuf);
          playlistUrl = subUrl;
          parsed = parseM3U8(text, playlistUrl);
        }
      }
    }

    if (!parsed && networkErr) {
      throw networkErr;
    }

    const total = parsed?.segments?.length || 0;
    if (total === 0) {
      throw new Error('未在 M3U8 中解析到视频分片');
    }

    // Ensure Referer/Origin rule covers EVERY unique CDN host across all segments & keys (important for multi-CDN / P2P fallback playlists!)
    if (referer) {
      const seenHosts = new Set();
      const hostSampleUrls = [];
      const addHostUrl = (u) => {
        if (!u) return;
        try {
          const host = new URL(u).host;
          if (host && !seenHosts.has(host)) {
            seenHosts.add(host);
            hostSampleUrls.push(u);
          }
        } catch {}
      };
      addHostUrl(parsed.initMapUrl?.url);
      for (const s of parsed.segments) {
        addHostUrl(s.url);
        if (s.key?.uri) addHostUrl(s.key.uri);
      }
      for (const hUrl of hostSampleUrls) {
        await ensureRefererRule(hUrl, referer, origin);
      }
    }

    const offset = parsed.initMapUrl ? 1 : 0;
    const buffers = new Array(total + offset).fill(null);
    let totalBytes = 0;

    if (parsed.initMapUrl) {
      const rawInit = await fetchWithRetry(parsed.initMapUrl.url, signal, 3, parsed.initMapUrl.byteRange);
      const initBuf = await unwrapPngWrappedBuffer(rawInit);
      buffers[0] = new Uint8Array(initBuf);
      totalBytes += initBuf.byteLength;
    }

    let nextIdx = 0;
    let finished = 0;
    let failed = 0;
    let lastSegError = '';
    const startedAt = Date.now();
    let lastEmitTs = 0;

    async function worker() {
      while (true) {
        if (signal.aborted) return;
        const idx = nextIdx++;
        if (idx >= total) return;
        const seg = parsed.segments[idx];
        try {
          let buf;
          try {
            buf = await fetchWithRetry(seg.url, signal, 3, seg.byteRange);
          } catch (firstErr) {
            // Some HLS CDNs require inheriting the signed query token from the playlist URL onto relative .ts segment URLs
            const altUrl = appendQueryIfMissing(seg.url, playlistUrl);
            if (altUrl && !signal.aborted) {
              buf = await fetchWithRetry(altUrl, signal, 2, seg.byteRange);
            } else {
              throw firstErr;
            }
          }
          buf = await unwrapPngWrappedBuffer(buf);
          if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
            const cryptoKey = await getCryptoKey(seg.key.uri, signal);
            const iv = seg.key.iv ? hexToBytes(seg.key.iv) : seqToIv(seg.seq);
            buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buf);
          } else if (seg.key && seg.key.method && seg.key.method !== 'NONE') {
            throw new Error(`暂不支持加密方式: ${seg.key.method}`);
          }
          const cleanBytes = parsed.initMapUrl ? new Uint8Array(buf) : stripDisguisedTsHeader(new Uint8Array(buf));
          buffers[idx + offset] = cleanBytes;
          totalBytes += cleanBytes.byteLength;
          finished++;
        } catch (err) {
          if (signal.aborted) return;
          failed++;
          lastSegError = err?.message || String(err);
        }

        const now = Date.now();
        const done = finished + failed;
        if (now - lastEmitTs >= 350 || done === total) {
          lastEmitTs = now;
          const elapsed = Math.max(0.1, (now - startedAt) / 1000);
          const pct = (done / total) * 98;
          const estTotalBytes = finished > 0 ? (totalBytes / finished) * total : 0;
          const speedBps = totalBytes / elapsed;
          const remSec = done > 0 ? (elapsed / done) * (total - done) : -1;
          const sizeText = estTotalBytes > 0
            ? `${formatBytes(totalBytes)} / 约 ${formatBytes(estTotalBytes)}`
            : formatBytes(totalBytes);

          reportProgress(taskId, {
            status: 'downloading',
            percent: pct,
            speed: speedBps > 0 ? `${formatBytes(speedBps)}/s` : '',
            eta: formatEta(remSec),
            sizeText,
            totalBytes: Math.round(estTotalBytes || totalBytes),
            downloadedBytes: totalBytes
          });
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (signal.aborted) {
      reportProgress(taskId, { status: 'cancelled', eta: '' });
      return;
    }

    const nonNull = buffers.filter(Boolean);
    if (nonNull.length === 0) {
      throw new Error(`所有分片均下载失败${lastSegError ? ` (${lastSegError})` : ''}`);
    }

    reportProgress(taskId, { status: 'merging', percent: 99, eta: '' });

    const baseName = (filename || 'video').replace(/\.(m3u8|ts|mp4|webm|mkv|flv)$/i, '');
    const finalFilename = `${baseName}.mp4`;
    const mime = 'video/mp4';
    const blob = new Blob(nonNull, { type: mime });
    const blobUrl = URL.createObjectURL(blob);

    chrome.runtime.sendMessage({
      type: 'VG_OFFSCREEN_HLS_BLOB_READY',
      taskId,
      blobUrl,
      filename: finalFilename,
      sizeBytes: blob.size,
      sizeText: formatBytes(blob.size)
    }).catch(() => {});

    // Release object URL after browser has saved it
    setTimeout(() => URL.revokeObjectURL(blobUrl), 180000);
  } catch (err) {
    if (!signal.aborted) {
      reportProgress(taskId, { status: 'error', error: err?.message || String(err), eta: '' });
    }
  } finally {
    activeControllers.delete(taskId);
  }
}

// Direct Range-enabled multi-connection fetch downloader (saturates bandwidth with 8 parallel chunks + bypasses 403 CDNs)
async function runRangeDirectJob({ taskId, url, referer = '', origin = '', filename }) {
  const controller = new AbortController();
  const signal = controller.signal;
  activeControllers.set(taskId, controller);

  try {
    reportProgress(taskId, { status: 'downloading', percent: 0, speed: '多线程 Range 加速中...', error: '' });
    if (referer) {
      await ensureRefererRule(url, referer, origin);
    }

    // Step 1: Probe first 64KB with Range to check total length & 206 support
    const probeResp = await safeFetch(url, {
      signal,
      headers: { Range: 'bytes=0-65535' }
    });

    const cr = probeResp.headers.get('content-range') || '';
    const crMatch = cr.match(/\/(\d+)$/);
    const totalBytes = crMatch ? parseInt(crMatch[1], 10) : 0;

    let finalParts = [];
    let downloaded = 0;
    const startedAt = Date.now();
    let lastEmitTs = 0;

    if (probeResp.status === 206 && totalBytes >= 2 * 1024 * 1024 && totalBytes <= 800 * 1024 * 1024) {
      // Multi-connection 8-way parallel chunk download (IDM style!)
      const firstBuf = new Uint8Array(await probeResp.arrayBuffer());
      downloaded = firstBuf.byteLength;

      const chunkBytes = Math.max(1024 * 1024, Math.min(4 * 1024 * 1024, Math.ceil((totalBytes - downloaded) / 16)));
      const ranges = [];
      let pos = downloaded;
      while (pos < totalBytes) {
        const end = Math.min(totalBytes - 1, pos + chunkBytes - 1);
        ranges.push({ start: pos, end });
        pos = end + 1;
      }

      finalParts = new Array(ranges.length + 1).fill(null);
      finalParts[0] = firstBuf;

      let nextIdx = 0;
      let chunkFailed = null;
      const CONCURRENCY = Math.min(8, ranges.length);

      async function chunkWorker() {
        while (!signal.aborted && !chunkFailed) {
          const i = nextIdx++;
          if (i >= ranges.length) return;
          const r = ranges[i];
          try {
            const ab = await fetchWithRetry(url, signal, 3, r);
            finalParts[i + 1] = new Uint8Array(ab);
            downloaded += ab.byteLength;
            const now = Date.now();
            if (now - lastEmitTs >= 300 || downloaded >= totalBytes) {
              lastEmitTs = now;
              const elapsed = Math.max(0.1, (now - startedAt) / 1000);
              const bps = downloaded / elapsed;
              const pct = Math.min(99, (downloaded / totalBytes) * 100);
              const remSec = (totalBytes > downloaded && bps > 0) ? (totalBytes - downloaded) / bps : -1;
              reportProgress(taskId, {
                status: 'downloading',
                percent: pct,
                speed: bps > 0 ? `${formatBytes(bps)}/s` : '',
                eta: formatEta(remSec),
                sizeText: `${formatBytes(downloaded)} / ${formatBytes(totalBytes)}`,
                totalBytes,
                downloadedBytes: downloaded
              });
            }
          } catch (err) {
            chunkFailed = err;
            return;
          }
        }
      }

      await Promise.all(Array.from({ length: CONCURRENCY }, () => chunkWorker()));
      if (chunkFailed) throw chunkFailed;
    } else {
      // Single-stream fallback (small file or non-Range server)
      let resp = probeResp;
      if (probeResp.status === 206 && totalBytes > 0 && totalBytes < 2 * 1024 * 1024) {
        // Small file: just fetch full Range bytes=0-
        resp = await safeFetch(url, { signal, headers: { Range: 'bytes=0-' } });
      } else if (!probeResp.ok && probeResp.status !== 206) {
        resp = await safeFetch(url, { signal });
      }
      if (!resp.ok && resp.status !== 206) throw new Error(`HTTP ${resp.status}`);

      const cl = parseInt(resp.headers.get('content-length') || '0', 10) || totalBytes;
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            finalParts.push(value);
            downloaded += value.byteLength;
          }
          const now = Date.now();
          if (now - lastEmitTs >= 350) {
            lastEmitTs = now;
            const elapsed = Math.max(0.1, (now - startedAt) / 1000);
            const bps = downloaded / elapsed;
            const pct = cl > 0 ? Math.min(99, (downloaded / cl) * 100) : 50;
            const remSec = (cl > downloaded && bps > 0) ? (cl - downloaded) / bps : -1;
            reportProgress(taskId, {
              status: 'downloading',
              percent: pct,
              speed: bps > 0 ? `${formatBytes(bps)}/s` : '',
              eta: formatEta(remSec),
              sizeText: cl > 0 ? `${formatBytes(downloaded)} / ${formatBytes(cl)}` : formatBytes(downloaded),
              totalBytes: cl || downloaded,
              downloadedBytes: downloaded
            });
          }
        }
      } else {
        const ab = await resp.arrayBuffer();
        finalParts.push(new Uint8Array(ab));
        downloaded = ab.byteLength;
      }
    }

    if (signal.aborted) {
      reportProgress(taskId, { status: 'cancelled', eta: '' });
      return;
    }
    if (downloaded < 1024) {
      throw new Error('下载文件为空或被拦截');
    }

    reportProgress(taskId, { status: 'merging', percent: 99, eta: '' });
    const baseName = (filename || 'video').replace(/\.(m3u8|ts|mp4|webm|mkv|flv)$/i, '');
    const finalFilename = `${baseName}.mp4`;
    const blob = new Blob(finalParts.filter(Boolean), { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(blob);

    chrome.runtime.sendMessage({
      type: 'VG_OFFSCREEN_HLS_BLOB_READY',
      taskId,
      blobUrl,
      filename: finalFilename,
      sizeBytes: blob.size,
      sizeText: formatBytes(blob.size)
    }).catch(() => {});

    setTimeout(() => URL.revokeObjectURL(blobUrl), 180000);
  } catch (err) {
    if (!signal.aborted) {
      reportProgress(taskId, { status: 'error', error: err?.message || String(err), eta: '' });
    }
  } finally {
    activeControllers.delete(taskId);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (msg.type === 'VG_OFFSCREEN_START_HLS') {
    runHlsJob(msg);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'VG_OFFSCREEN_START_RANGE_DIRECT') {
    runRangeDirectJob(msg);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'VG_OFFSCREEN_CANCEL_HLS') {
    const ctrl = activeControllers.get(msg.taskId);
    if (ctrl) ctrl.abort();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
