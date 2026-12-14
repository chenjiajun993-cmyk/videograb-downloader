/* VideoGrab IDM - Built-in Pure-Browser HLS (.m3u8) Downloader with AES-128 Decryption */

const $ = (id) => document.getElementById(id);

let abortController = null;
let segmentBuffers = [];
let totalDownloadedBytes = 0;

function log(msg) {
  const box = $('logBox');
  const ts = new Date().toLocaleTimeString();
  box.textContent += `[${ts}] ${msg}\n`;
  box.scrollTop = box.scrollHeight;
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
  const segments = [];
  let mediaSeq = 0;
  let currentKey = null;
  let initMapUrl = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSeq = parseInt(line.split(':')[1], 10) || 0;
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const next = lines[i + 1];
      if (next && !next.startsWith('#')) {
        variants.push({
          url: resolveUrl(baseUrl, next),
          bandwidth: parseInt(attrs.BANDWIDTH || '0', 10),
          resolution: attrs.RESOLUTION || '',
          codecs: attrs.CODECS || ''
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
        initMapUrl = resolveUrl(baseUrl, attrs.URI);
      }
    } else if (!line.startsWith('#')) {
      segments.push({
        index: segments.length,
        seq: mediaSeq + segments.length,
        url: resolveUrl(baseUrl, line),
        key: currentKey ? { ...currentKey } : null
      });
    }
  }

  return { variants, segments, initMapUrl };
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

const keyCache = new Map();

async function getCryptoKey(uri, signal) {
  if (keyCache.has(uri)) return keyCache.get(uri);
  const resp = await fetch(uri, { signal });
  if (!resp.ok) throw new Error(`获取密钥失败 HTTP ${resp.status}`);
  const raw = await resp.arrayBuffer();
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
  keyCache.set(uri, key);
  return key;
}

async function fetchWithRetry(url, signal, retries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, { signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.arrayBuffer();
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
}

function triggerBlobSave(chunks, filename) {
  const nonNull = chunks.filter(Boolean);
  if (nonNull.length === 0) {
    log('没有可导出的分片数据');
    return;
  }
  const cleanName = filename.replace(/[<>:"/\\|?*]/g, '_');
  const blob = new Blob(nonNull, { type: 'video/mp2t' });
  const blobUrl = URL.createObjectURL(blob);
  chrome.downloads.download(
    {
      url: blobUrl,
      filename: cleanName,
      saveAs: false,
      conflictAction: 'uniquify'
    },
    () => {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }
  );
  log(`已触发浏览器保存：${cleanName} (${(blob.size / 1024 / 1024).toFixed(2)} MB)`);
}

async function startDownload(playlistUrl) {
  abortController = new AbortController();
  const signal = abortController.signal;
  segmentBuffers = [];
  totalDownloadedBytes = 0;

  $('btnParse').disabled = true;
  $('btnAbort').disabled = false;
  $('btnSavePartial').disabled = true;
  $('barFill').style.width = '0%';
  $('statusText').textContent = '正在解析 M3U8 列表...';

  try {
    log(`请求 M3U8: ${playlistUrl}`);
    const resp = await fetch(playlistUrl, { signal });
    if (!resp.ok) throw new Error(`拉取 M3U8 失败: HTTP ${resp.status}`);
    const text = await resp.text();
    const parsed = parseM3U8(text, playlistUrl);

    if (parsed.variants.length > 0 && parsed.segments.length === 0) {
      parsed.variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      const sel = $('variantSelect');
      sel.innerHTML = parsed.variants.map((v, idx) => {
        const mbps = v.bandwidth ? `${(v.bandwidth / 1000000).toFixed(2)} Mbps` : '';
        const label = [v.resolution || `轨道 #${idx + 1}`, mbps].filter(Boolean).join(' · ');
        return `<option value="${v.url}">${label}</option>`;
      }).join('');
      $('variantBox').style.display = 'flex';
      log(`检测到 ${parsed.variants.length} 个清晰度轨道，自动选择最高画质继续...`);
      await startDownload(parsed.variants[0].url);
      return;
    }

    const total = parsed.segments.length;
    if (total === 0) {
      throw new Error('未在该 M3U8 中解析到视频分片（可能为直播流或需要防盗链鉴权）');
    }

    log(`共解析到 ${total} 个分片${parsed.initMapUrl ? '（含 fMP4 初始化头）' : ''}`);
    const filename = $('filename').value.trim() || (parsed.initMapUrl ? 'video.mp4' : 'video.ts');
    if (parsed.initMapUrl && filename.endsWith('.ts')) {
      $('filename').value = filename.replace(/\.ts$/i, '.mp4');
    }

    segmentBuffers = new Array(total + (parsed.initMapUrl ? 1 : 0)).fill(null);

    if (parsed.initMapUrl) {
      log(`下载初始化段: ${parsed.initMapUrl}`);
      const initBuf = await fetchWithRetry(parsed.initMapUrl, signal);
      segmentBuffers[0] = new Uint8Array(initBuf);
      totalDownloadedBytes += initBuf.byteLength;
    }

    const offset = parsed.initMapUrl ? 1 : 0;
    const concurrency = Math.max(1, Math.min(16, parseInt($('concurrency').value, 10) || 6));
    let nextIdx = 0;
    let finished = 0;
    let failed = 0;
    const startedAt = Date.now();

    function formatEta(sec) {
      if (!Number.isFinite(sec) || sec < 0) return '--';
      const s = Math.round(sec);
      if (s < 60) return `${s}秒`;
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m}分${String(r).padStart(2, '0')}秒`;
    }

    $('statusText').textContent = '正在并发下载分片...';
    $('btnSavePartial').disabled = false;

    async function worker() {
      while (true) {
        if (signal.aborted) return;
        const idx = nextIdx++;
        if (idx >= total) return;
        const seg = parsed.segments[idx];
        try {
          let buf = await fetchWithRetry(seg.url, signal);
          if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
            const cryptoKey = await getCryptoKey(seg.key.uri, signal);
            const iv = seg.key.iv ? hexToBytes(seg.key.iv) : seqToIv(seg.seq);
            buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buf);
          } else if (seg.key && seg.key.method && seg.key.method !== 'NONE') {
            throw new Error(`暂不支持加密方式: ${seg.key.method}（请使用本地 yt-dlp 下载）`);
          }
          segmentBuffers[idx + offset] = new Uint8Array(buf);
          totalDownloadedBytes += buf.byteLength;
          finished++;
        } catch (err) {
          if (signal.aborted) return;
          failed++;
          log(`分片 #${idx + 1} 下载失败: ${err.message}`);
        }

        const done = finished + failed;
        const pct = Math.round((done / total) * 100);
        const elapsedSec = (Date.now() - startedAt) / 1000;
        const estTotalMB = finished > 0 ? ((totalDownloadedBytes / finished) * total) / 1024 / 1024 : 0;
        const remSec = done > 0 ? (elapsedSec / done) * (total - done) : -1;

        $('barFill').style.width = `${pct}%`;
        $('countText').textContent = `${finished} / ${total} 分片${failed ? `（失败 ${failed}）` : ''}`;
        $('sizeText').textContent = estTotalMB > 0
          ? `${(totalDownloadedBytes / 1024 / 1024).toFixed(2)} MB / 约 ${estTotalMB.toFixed(1)} MB`
          : `${(totalDownloadedBytes / 1024 / 1024).toFixed(2)} MB`;
        $('etaText').textContent = `剩余时间：${formatEta(remSec)}`;
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (signal.aborted) {
      $('statusText').textContent = '已停止（可点击导出已下载分片）';
      $('etaText').textContent = '剩余时间：已停止';
      log('用户已停止下载。');
      return;
    }

    $('statusText').textContent = failed > 0 ? `完成（有 ${failed} 个分片失败）` : '合并完成，正在保存...';
    $('etaText').textContent = '剩余时间：已完成';
    const outName = $('filename').value.trim() || 'video.ts';
    triggerBlobSave(segmentBuffers, outName);
  } catch (err) {
    if (!signal.aborted) {
      $('statusText').textContent = `错误：${err.message}`;
      log(`错误：${err.message}`);
    }
  } finally {
    $('btnParse').disabled = false;
    $('btnAbort').disabled = true;
  }
}

$('btnParse').addEventListener('click', () => {
  const url = $('m3u8Url').value.trim();
  if (!url) {
    log('请先填写 M3U8 链接');
    return;
  }
  $('variantBox').style.display = 'none';
  startDownload(url);
});

$('variantSelect').addEventListener('change', () => {
  const chosen = $('variantSelect').value;
  if (chosen) {
    $('m3u8Url').value = chosen;
    startDownload(chosen);
  }
});

$('btnAbort').addEventListener('click', () => {
  if (abortController) abortController.abort();
});

$('btnSavePartial').addEventListener('click', () => {
  triggerBlobSave(segmentBuffers, $('filename').value.trim() || 'video_partial.ts');
});

$('btnOpenFolder').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'VG_NATIVE_OPEN_FOLDER' });
});

// Auto-fill from query params
(function boot() {
  const params = new URLSearchParams(location.search);
  const url = params.get('url');
  const filename = params.get('filename');
  if (url) $('m3u8Url').value = url;
  if (filename) {
    const out = filename.replace(/\.m3u8$/i, '.ts');
    $('filename').value = /\.(ts|mp4)$/i.test(out) ? out : `${out}.ts`;
  }
  if (url) {
    startDownload(url);
  }
})();
