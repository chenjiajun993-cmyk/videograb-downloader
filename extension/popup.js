/* VideoGrab IDM - Popup Logic */

let currentTabId = null;
let currentTabUrl = '';
let currentTabTitle = '';
let pageTitleCandidates = [];
let pageSelectedText = '';
let pageMseTracks = [];
let pageDrmDetected = false;
let mediaItems = [];
let currentFilter = 'all';
let tasks = [];
let nativeStatus = {};
let settings = {};
let lastProbeInfo = null;
let toastTimer = null;
let modalConfirmHandler = null;

// ---------- Helpers ----------

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '未知大小';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(sec) {
  if (!sec || !Number.isFinite(sec)) return '';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function showToast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function sendMsg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(res || { ok: false, error: '无响应' });
      }
    });
  });
}

function queryLiveTabTitleInfo() {
  return new Promise((resolve) => {
    if (currentTabId == null) {
      resolve(null);
      return;
    }
    chrome.tabs.sendMessage(currentTabId, { type: 'VG_QUERY_ACTIVE_VIDEO_TITLE' }, { frameId: 0 }, (res) => {
      if (!chrome.runtime.lastError && res?.ok) {
        if (res.videoTitle) currentTabTitle = res.videoTitle;
        if (Array.isArray(res.titleCandidates) && res.titleCandidates.length > 0) {
          pageTitleCandidates = res.titleCandidates;
        }
        if (typeof res.selectedText === 'string') {
          pageSelectedText = res.selectedText;
        }
        resolve(res);
      } else {
        resolve(null);
      }
    });
  });
}

function stripExtForEdit(name) {
  return String(name || '').replace(/\.(mp4|m4v|webm|ts|mkv|flv|m3u8|mp3|m4a)$/i, '').trim();
}

async function openTitleConfirmModal({ defaultTitle, ext = 'mp4', extraCandidates = [], onConfirm }) {
  // Refresh live selection & title candidates from the active webpage before showing
  await queryLiveTabTitleInfo();

  const merged = [];
  const seen = new Set();
  function pushCand(text, source) {
    const clean = stripExtForEdit(text);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    merged.push({ text: clean, source });
  }

  if (pageSelectedText) pushCand(pageSelectedText, '已选中文字');
  for (const c of extraCandidates) {
    if (typeof c === 'string') pushCand(c, '视频信息');
    else if (c?.text) pushCand(c.text, c.source || '视频信息');
  }
  for (const c of pageTitleCandidates) {
    if (c?.text) pushCand(c.text, c.source || '页面文字');
  }
  if (defaultTitle) pushCand(defaultTitle, '当前默认');

  const initial = pageSelectedText || stripExtForEdit(defaultTitle) || merged[0]?.text || 'video';
  $('modalFilenameInput').value = initial;
  $('modalExtPill').textContent = `.${ext}`;

  const listEl = $('modalCandidateList');
  if (merged.length === 0) {
    listEl.innerHTML = `<div class="muted" style="padding:8px 4px;">暂无候选标题，请直接输入或先在网页中鼠标划选视频标题。</div>`;
  } else {
    listEl.innerHTML = merged.map((c, idx) => `
      <button type="button" class="cand-item" data-cand-idx="${idx}" title="${escapeHtml(c.text)}">
        <span class="cand-text">${escapeHtml(c.text)}</span>
        <span class="cand-src">${escapeHtml(c.source)}</span>
      </button>
    `).join('');

    listEl.querySelectorAll('.cand-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.candIdx, 10);
        if (!Number.isNaN(idx) && merged[idx]) {
          $('modalFilenameInput').value = merged[idx].text;
          $('modalFilenameInput').focus();
        }
      });
    });
  }

  modalConfirmHandler = onConfirm;
  $('titleModal').style.display = 'flex';
  setTimeout(() => {
    $('modalFilenameInput').focus();
    $('modalFilenameInput').select();
  }, 20);
}

function closeTitleConfirmModal() {
  $('titleModal').style.display = 'none';
  modalConfirmHandler = null;
}

$('btnCloseTitleModal').addEventListener('click', closeTitleConfirmModal);
$('btnCancelTitleModal').addEventListener('click', closeTitleConfirmModal);
$('btnConfirmTitleModal').addEventListener('click', () => {
  const chosen = stripExtForEdit($('modalFilenameInput').value) || 'video';
  const cb = modalConfirmHandler;
  closeTitleConfirmModal();
  if (cb) cb(chosen);
});
$('modalFilenameInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    $('btnConfirmTitleModal').click();
  } else if (e.key === 'Escape') {
    closeTitleConfirmModal();
  }
});

// ---------- UI Rendering ----------

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === tabName);
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${tabName}`);
  });
}

let isPagePrewarmed = false;
let prewarmResHeight = 0;

function renderPowerState() {
  const isOn = Boolean(settings.pluginEnabled);
  const pill = $('btnPowerToggle');
  const label = $('powerLabel');
  if (pill) pill.classList.toggle('is-on', isOn);
  if (label) label.textContent = isOn ? '已开启' : '已关闭';
  const offBanner = $('powerOffBanner');
  const activeWrap = $('sniffActiveContent');
  if (offBanner) offBanner.style.display = isOn ? 'none' : 'flex';
  if (activeWrap) activeWrap.style.display = isOn ? 'flex' : 'none';
  const optSw = $('optPluginEnabled');
  if (optSw) optSw.checked = isOn;
  updatePrewarmBannerText();
}

function updatePrewarmBannerText() {
  const tEl = $('quickBannerTitle');
  const sEl = $('quickBannerSub');
  if (!tEl || !sEl) return;
  if (isPagePrewarmed) {
    const resTxt = prewarmResHeight ? `（最高 ${prewarmResHeight}P）` : '';
    tEl.textContent = `已完成后台预解析${resTxt} · 点击直接秒下`;
    sEl.textContent = '直链与音视频轨已缓存就绪，无需等待解析';
  } else {
    tEl.textContent = '支持直接解析最高画质';
    sEl.textContent = '开启后自动后台预解析，点击直接秒下完整 MP4';
  }
}

async function setPluginPower(nextOn) {
  const res = await sendMsg({
    type: 'VG_UPDATE_SETTINGS',
    settings: { pluginEnabled: Boolean(nextOn) }
  });
  if (res.ok) {
    settings = res.settings || { ...settings, pluginEnabled: Boolean(nextOn) };
    renderPowerState();
    showToast(settings.pluginEnabled ? '已开启视频嗅探与后台预解析' : '已关闭视频嗅探（已隐藏悬浮条）');
  }
}

function renderNativeStatus() {
  const dot = $('nativeDot');
  const text = $('nativeText');
  const hint = $('nativeSetupHint');
  const errEl = $('nativeErrorText');

  dot.className = 'dot';
  if (nativeStatus.connected) {
    if (nativeStatus.ytDlp && nativeStatus.ffmpeg) {
      dot.classList.add('ok');
      text.textContent = '引擎就绪';
      hint.style.display = 'none';
    } else if (nativeStatus.ytDlp) {
      dot.classList.add('err');
      text.textContent = '缺 ffmpeg';
      hint.style.display = 'block';
      errEl.textContent = '已检测到 yt-dlp，但缺少 ffmpeg（影响 4K 音画合并）。Mac 可运行 brew install ffmpeg，Win 可重新运行 install.ps1。';
    } else {
      dot.classList.add('err');
      text.textContent = '缺 yt-dlp';
      hint.style.display = 'block';
      errEl.textContent = '已连接本地桥接，但尚未安装 yt-dlp。请运行安装脚本自动补齐。';
    }
  } else {
    dot.classList.add('err');
    text.textContent = '浏览器模式';
    hint.style.display = 'block';
    const rawErr = nativeStatus.error ? `（诊断：${nativeStatus.error}）` : '';
    errEl.textContent = `未连上本地引擎，当前使用浏览器内核下载${rawErr}。`;
  }
}

function renderMediaList() {
  $('sniffCount').textContent = String(mediaItems.length);
  const container = $('mediaList');

  const filtered = mediaItems.filter((item) => {
    if (currentFilter === 'all') return true;
    if (currentFilter === 'hls') return item.kind === 'hls' || item.kind === 'dash' || item.kind === 'flv';
    return item.kind === currentFilter;
  });

  const drmBannerHtml = pageDrmDetected
    ? `<div class="notice-card" style="margin-bottom:6px;"><div class="notice-title">检测到 DRM 版权加密（Widevine / PlayReady）</div><div class="notice-steps"><div>该页面启用了浏览器硬件版权保护，普通媒体流无法直接解密保存。</div></div></div>`
    : '';

  const mseCardsHtml = (currentFilter === 'all' && pageMseTracks.length > 0 && !pageDrmDetected)
    ? pageMseTracks
        .filter((t) => t.totalBytes > 100 * 1024)
        .map((t) => {
          const isAudio = t.kind === 'audio';
          const shortCodec = (t.mime || '').slice(0, 40);
          return `
            <div class="media-card" data-mse-id="${escapeHtml(t.id)}">
              <div class="media-top">
                <div class="media-name">播放器 ${isAudio ? '音频' : '视频'}缓冲流（${escapeHtml(formatBytes(t.totalBytes))}）</div>
              </div>
              <div class="media-url">${escapeHtml(shortCodec)} · ${t.chunkCount} 个缓冲块</div>
              <div class="media-bottom">
                <div class="meta-badges">
                  <span class="badge dash">MSE 缓存</span>
                  <span class="meta-plain">${escapeHtml(formatBytes(t.totalBytes))}</span>
                </div>
                <div class="actions">
                  <button class="btn-primary btn-sm" data-mse-export="${escapeHtml(t.id)}" data-mse-kind="${escapeHtml(t.kind)}">导出</button>
                </div>
              </div>
            </div>
          `;
        }).join('')
    : '';

  if (filtered.length === 0 && !mseCardsHtml) {
    container.innerHTML = drmBannerHtml + `
      <div class="empty-state">
        <div class="empty-title">暂未捕获到视频流</div>
        <div>先点击播放网页里的视频，或切到「解析」直接提取页面画质。</div>
      </div>
    `;
    return;
  }

  container.innerHTML = drmBannerHtml + filtered.map((item) => {
    const tagText = item.kind === 'hls'
      ? (item.disguised ? 'M3U8' : 'M3U8')
      : item.kind === 'dash'
        ? 'DASH'
        : item.kind === 'flv'
          ? 'FLV'
          : (item.ext || 'MP4').toUpperCase();
    const badgeClass = item.kind === 'hls' ? 'hls' : (item.kind === 'dash' || item.kind === 'flv') ? 'dash' : item.kind === 'audio' ? 'audio' : '';
    const durText = item.duration ? formatDuration(item.duration) : '';
    const sizeText = item.size > 0
      ? formatBytes(item.size)
      : item.estimatedSize > 0
        ? `约 ${formatBytes(item.estimatedSize)}`
        : item.segmentCount > 0
          ? `${item.segmentCount} 分片`
          : (item.kind === 'hls' ? 'M3U8 流' : item.kind === 'dash' ? 'DASH 流' : '');
    const resText = item.height ? `${item.width}×${item.height}` : '';
    const meta = [durText, sizeText, resText].filter(Boolean).join(' · ');
    const decoderHint = item.decoderPlan ? `<div class="decoder-plan">${escapeHtml(item.decoderPlan)}</div>` : '';

    const roleBadge = item.isAd
      ? `<span class="badge ad" title="${escapeHtml(item.adReason || '疑似广告')}">疑似广告</span>`
      : item.isMainCandidate
        ? `<span class="badge main">主视频</span>`
        : '';

    const adReasonHtml = item.isAd && item.adReason
      ? `<div class="ad-reason">${escapeHtml(item.adReason)}</div>`
      : '';

    const readyBadge = (item.prewarmed || isPagePrewarmed) && !item.isAd
      ? `<span class="badge ready">已预解析 · 秒下</span>`
      : '';

    return `
      <div class="media-card ${item.isAd ? 'is-ad' : ''} ${item.isMainCandidate ? 'is-main' : ''}" data-id="${escapeHtml(item.id)}">
        <div class="media-top">
          <div class="media-name" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</div>
          <div class="media-actions">
            <button class="btn-ghost btn-sm" data-act="copy" data-id="${escapeHtml(item.id)}">复制</button>
            ${item.kind === 'hls' ? `<button class="btn-secondary btn-sm" data-act="hls" data-id="${escapeHtml(item.id)}">合并</button>` : ''}
            <button class="btn-primary btn-sm" data-act="download" data-id="${escapeHtml(item.id)}">下载</button>
          </div>
        </div>
        <div class="media-meta">
          ${readyBadge}
          ${roleBadge}
          <span class="badge ${badgeClass}">${escapeHtml(tagText)}</span>
          ${meta ? `<span>${escapeHtml(meta)}</span>` : ''}
        </div>
        <div class="media-url" title="${escapeHtml(item.url)}">${escapeHtml(item.url)}</div>
        ${adReasonHtml}
      </div>
    `;
  }).join('') + mseCardsHtml;

  container.querySelectorAll('button[data-mse-export]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const trackId = btn.dataset.mseExport;
      const trackKind = btn.dataset.mseKind || 'video';
      const targetExt = trackKind === 'audio' ? 'm4a' : 'mp4';
      await openTitleConfirmModal({
        defaultTitle: currentTabTitle || 'mse_video',
        ext: targetExt,
        onConfirm: async (chosenTitle) => {
          if (currentTabId == null) return;
          chrome.tabs.sendMessage(currentTabId, { type: 'VG_REQUEST_MSE_EXPORT', trackId }, async (expRes) => {
            if (chrome.runtime.lastError || !expRes?.ok || !expRes.blobUrl) {
              showToast(`导出 MSE 缓存失败：${expRes?.error || '请确认视频仍在当前页面'}`, 3800);
              return;
            }
            const dl = await sendMsg({
              type: 'VG_DOWNLOAD_BLOB_URL',
              blobUrl: expRes.blobUrl,
              videoTitle: chosenTitle,
              ext: targetExt,
              size: expRes.size || 0,
              kind: trackKind
            });
            if (dl.ok) {
              showToast(`已导出缓存流：${chosenTitle}.${targetExt}`);
              switchTab('tasks');
            } else {
              showToast(`保存失败：${dl.error || '未知错误'}`);
            }
          });
        }
      });
    });
  });

  container.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      const item = mediaItems.find((x) => x.id === id);
      if (!item) return;

      if (act === 'copy') {
        await navigator.clipboard.writeText(item.url);
        showToast('已复制媒体链接');
        return;
      }

      const mode = act === 'native' ? 'native' : 'auto';
      const targetExt = item.kind === 'audio' ? (item.ext || 'm4a') : 'mp4';
      await openTitleConfirmModal({
        defaultTitle: item.videoTitle || currentTabTitle || item.filename,
        ext: targetExt,
        onConfirm: async (chosenTitle) => {
          const res = await sendMsg({
            type: 'VG_DOWNLOAD_MEDIA',
            item,
            videoTitle: chosenTitle,
            mode
          });
          if (res.ok) {
            showToast(`已开始下载：${chosenTitle}.${targetExt}`);
            switchTab('tasks');
          } else {
            showToast(`下载失败：${res.error || '未知错误'}`, 3500);
          }
        }
      });
    });
  });
}

function renderTasks() {
  const activeCount = tasks.filter((t) => ['queued', 'downloading', 'merging'].includes(t.status)).length;
  $('taskCount').textContent = String(activeCount || tasks.length);

  const container = $('taskList');
  if (tasks.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="empty-title">暂无下载任务</div><div>在网页悬浮条或嗅探列表里点击下载，进度会显示在这里。</div></div>`;
    return;
  }

  const statusMap = {
    queued: '准备中',
    downloading: '下载中',
    merging: '正在合并音画',
    completed: '已完成',
    interrupted: '已中断',
    error: '下载失败',
    cancelled: '已取消'
  };

  const folderSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>`;
  const resumeSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;

  container.innerHTML = tasks.map((t) => {
    const pct = Math.max(0, Math.min(100, Number(t.percent) || 0));
    const fillClass = t.status === 'completed'
      ? 'done'
      : (t.status === 'error' || t.status === 'cancelled' || t.status === 'interrupted') ? 'err' : '';
    const statusLabel = statusMap[t.status] || t.status;
    const canCancel = ['queued', 'downloading', 'merging'].includes(t.status);
    const canResume = ['interrupted', 'error', 'cancelled'].includes(t.status) && Boolean(t.url);
    const hasPartial = Boolean(t.filepath && (t.downloadedBytes > 0 || pct > 0) && t.status !== 'completed');
    const resumeLabel = hasPartial ? '断点续传' : '重试';
    const sizeDisplay = t.sizeText || (t.totalBytes > 0 ? formatBytes(t.totalBytes) : '计算中');
    const rightInfo = t.status === 'downloading'
      ? [t.speed || '', t.eta ? `剩 ${t.eta}` : ''].filter(Boolean).join(' · ')
      : t.status === 'completed'
        ? '100%'
        : (t.status === 'merging' ? '合并中' : `${pct.toFixed(0)}%`);
    const leftSummary = [statusLabel, sizeDisplay].filter(Boolean).join(' · ');

    return `
      <div class="task-card">
        <div class="task-header">
          <div class="task-title" title="${escapeHtml(t.title || t.url)}">${escapeHtml(t.title || t.url)}</div>
          <div class="task-actions">
            <button class="icon-btn icon-btn-sm" data-open-task="${escapeHtml(t.taskId)}" title="在文件夹中显示">${folderSvg}</button>
            ${canResume ? `<button class="btn-primary btn-sm" data-resume="${escapeHtml(t.taskId)}" title="${hasPartial ? '从已保存的断点位置继续下载' : '重新下载该任务'}">${resumeSvg} ${resumeLabel}</button>` : ''}
            ${canCancel ? `<button class="btn-danger btn-sm" data-cancel="${escapeHtml(t.taskId)}">取消</button>` : ''}
          </div>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${fillClass}" style="width:${t.status === 'completed' ? 100 : pct}%"></div>
        </div>
        <div class="task-stats">
          <span class="task-stat-left">${escapeHtml(leftSummary)}</span>
          <span class="task-speed">${escapeHtml(rightInfo)}</span>
        </div>
        ${(t.status === 'error' || t.status === 'interrupted') && t.error ? `<div class="task-err-text">${escapeHtml(t.error)}</div>` : ''}
      </div>
    `;
  }).join('');

  container.querySelectorAll('button[data-resume]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.dataset.resume;
      btn.disabled = true;
      const res = await sendMsg({ type: 'VG_RESUME_OR_RETRY_TASK', taskId });
      if (res && res.ok) {
        showToast(res.resumeOffset > 0 ? `已从断点 ${formatBytes(res.resumeOffset)} 继续下载` : '已重新开始下载');
      } else {
        btn.disabled = false;
        showToast(`续传失败：${res?.error || '未知错误'}`, 4000);
      }
    });
  });

  container.querySelectorAll('button[data-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await sendMsg({ type: 'VG_NATIVE_CANCEL_TASK', taskId: btn.dataset.cancel });
      showToast('已请求取消任务');
    });
  });

  container.querySelectorAll('button[data-open-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const task = tasks.find((x) => x.taskId === btn.dataset.openTask);
      if (!task) return;
      const res = await sendMsg({
        type: 'VG_NATIVE_OPEN_FOLDER',
        downloadId: task.downloadId != null ? task.downloadId : undefined,
        path: task.filepath || '',
        title: task.title || '',
        selectFile: true
      });
      if (!res.ok) {
        showToast(`打开文件夹失败：${res.error || '未知错误'}`, 3500);
      }
    });
  });
}

function renderProbeResult(info) {
  lastProbeInfo = info;
  $('probeResult').style.display = 'block';
  $('probeThumb').src = info.thumbnail || '';
  $('probeThumb').style.display = info.thumbnail ? 'block' : 'none';
  $('probeTitle').textContent = info.title || '未命名视频';

  const metaParts = [
    info.uploader || info.extractor || '',
    info.duration ? formatDuration(info.duration) : ''
  ].filter(Boolean);
  $('probeSub').textContent = metaParts.join(' · ');

  const formatList = $('formatList');
  const presets = [
    {
      id: 'best',
      label: '最佳画质（自动合并最高清视频 + 音频 → MP4）',
      sub: '推荐 · 自动选用最高分辨率并由 ffmpeg 封装'
    },
    ...(info.formats || []),
    {
      id: 'audio_only',
      label: '仅提取音频 (M4A / MP3)',
      sub: '提取最高音质音轨'
    }
  ];

  formatList.innerHTML = presets.map((f) => `
    <div class="format-row">
      <div>
        <div class="format-main">${escapeHtml(f.label)}</div>
        <div class="format-sub">${escapeHtml(f.sub || '')}</div>
      </div>
      <button class="btn-primary btn-sm" data-fmt="${escapeHtml(f.id)}">下载</button>
    </div>
  `).join('');

  formatList.querySelectorAll('button[data-fmt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const formatId = btn.dataset.fmt;
      const url = $('nativeUrlInput').value.trim() || currentTabUrl;
      const targetExt = formatId === 'audio_only' ? 'm4a' : 'mp4';
      await openTitleConfirmModal({
        defaultTitle: info.title || currentTabTitle,
        ext: targetExt,
        extraCandidates: info.title ? [{ text: info.title, source: '解析标题' }] : [],
        onConfirm: async (chosenTitle) => {
          const res = await sendMsg({
            type: 'VG_NATIVE_DOWNLOAD_PAGE',
            url,
            referer: currentTabUrl,
            title: chosenTitle,
            formatId
          });
          if (res.ok) {
            showToast(`已开始下载：${chosenTitle}.${targetExt}`);
            switchTab('tasks');
          } else {
            showToast(`启动下载失败：${res.error}`, 3500);
          }
        }
      });
    });
  });
}

function hydrateSettingsForm() {
  if ($('optPluginEnabled')) $('optPluginEnabled').checked = Boolean(settings.pluginEnabled);
  $('optFloatingBar').checked = settings.showFloatingBar !== false;
  $('optIgnoreSegments').checked = settings.ignoreSegments !== false;
  $('optPreferNative').checked = settings.preferNativeForStream !== false;
  $('optMinSizeKB').value = settings.minSizeKB ?? 100;
  $('optDownloadDir').value = settings.downloadDir || '';
  $('optCookiesBrowser').value = settings.cookiesBrowser || '';
  $('optExtId').value = chrome.runtime.id;
  $('extIdDisplay').textContent = chrome.runtime.id;
}

// ---------- Event Bindings ----------

$('btnPowerToggle')?.addEventListener('click', () => {
  setPluginPower(!settings.pluginEnabled);
});

$('btnPowerEnableCta')?.addEventListener('click', () => {
  setPluginPower(true);
});

$('optPluginEnabled')?.addEventListener('change', (e) => {
  setPluginPower(Boolean(e.target.checked));
});

document.querySelectorAll('.tab').forEach((t) => {
  t.addEventListener('click', () => switchTab(t.dataset.tab));
});

document.querySelectorAll('.chip').forEach((c) => {
  c.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((x) => x.classList.remove('active'));
    c.classList.add('active');
    currentFilter = c.dataset.filter;
    renderMediaList();
  });
});

$('nativePill').addEventListener('click', async () => {
  $('nativeText').textContent = '检测中...';
  const res = await sendMsg({ type: 'VG_NATIVE_PING' });
  if (res.ok) {
    nativeStatus = res.status;
    renderNativeStatus();
    renderMediaList();
    if (nativeStatus.connected) {
      showToast('本地引擎连接正常');
    } else {
      const diag = nativeStatus.error ? `：${nativeStatus.error}` : '';
      showToast(`未连接到本地引擎${diag}`, 4500);
    }
  }
});

$('btnClearMedia').addEventListener('click', async () => {
  if (currentTabId == null) return;
  await sendMsg({ type: 'VG_CLEAR_TAB_MEDIA', tabId: currentTabId });
  mediaItems = [];
  renderMediaList();
});

$('btnGoNativeTab').addEventListener('click', () => {
  switchTab('native');
  if (nativeStatus.connected && nativeStatus.ytDlp && !lastProbeInfo) {
    $('btnProbeUrl').click();
  }
});

$('btnProbeUrl').addEventListener('click', async () => {
  const url = $('nativeUrlInput').value.trim();
  if (!url) {
    showToast('请输入视频网页链接');
    return;
  }
  $('probeResult').style.display = 'none';
  $('probeLoading').style.display = 'flex';
  $('btnProbeUrl').disabled = true;

  const res = await sendMsg({
    type: 'VG_NATIVE_PROBE',
    url,
    referer: currentTabUrl
  });

  $('probeLoading').style.display = 'none';
  $('btnProbeUrl').disabled = false;

  if (res.ok && res.info) {
    renderProbeResult(res.info);
  } else {
    showToast(`解析失败：${res.error || '未知错误'}`, 4000);
  }
});

$('btnQuickBestDownload').addEventListener('click', async () => {
  const url = $('nativeUrlInput').value.trim();
  if (!url) {
    showToast('请输入视频网页链接');
    return;
  }
  await openTitleConfirmModal({
    defaultTitle: currentTabTitle,
    ext: 'mp4',
    onConfirm: async (chosenTitle) => {
      const res = await sendMsg({
        type: 'VG_NATIVE_DOWNLOAD_PAGE',
        url,
        referer: currentTabUrl,
        title: chosenTitle,
        formatId: 'best'
      });
      if (res.ok) {
        showToast(`已开始下载：${chosenTitle}.mp4`);
        switchTab('tasks');
      } else {
        showToast(`下载失败：${res.error}`, 3800);
      }
    }
  });
});

async function openDownloadFolder() {
  const res = await sendMsg({ type: 'VG_NATIVE_OPEN_FOLDER' });
  if (!res.ok) {
    showToast(`打开文件夹失败：${res.error}`, 3500);
  }
}

$('btnHeaderOpenFolder').addEventListener('click', openDownloadFolder);
$('btnOpenDownloadFolder').addEventListener('click', openDownloadFolder);
$('btnOpenFolderTasks').addEventListener('click', openDownloadFolder);

$('btnClearTasks').addEventListener('click', async () => {
  const res = await sendMsg({ type: 'VG_CLEAR_FINISHED_TASKS' });
  if (res.ok) {
    tasks = res.tasks || [];
    renderTasks();
  }
});

let isRecordingPageVideo = false;

function updateRecordButtonUI() {
  const btn = $('btnToggleRecord');
  if (!btn) return;
  if (isRecordingPageVideo) {
    btn.innerHTML = '<span class="rec-dot" style="background:#ff453a;box-shadow:0 0 0 3px rgba(255,69,58,0.22);"></span><span>停止保存</span>';
    btn.style.background = 'rgba(255, 69, 58, 0.16)';
    btn.style.color = '#ff6961';
    btn.style.borderColor = 'rgba(255, 69, 58, 0.3)';
  } else {
    btn.innerHTML = '<span class="rec-dot"></span><span>录制</span>';
    btn.style.background = '';
    btn.style.color = '';
    btn.style.borderColor = '';
  }
}

async function queryRecorderStatus() {
  if (currentTabId == null) return;
  try {
    const res = await chrome.tabs.sendMessage(currentTabId, { type: 'VG_RECORDER_ACTION', cmd: 'status' });
    if (res && res.ok) {
      isRecordingPageVideo = Boolean(res.recording);
      updateRecordButtonUI();
    }
  } catch {}
}

$('btnToggleRecord')?.addEventListener('click', async () => {
  if (currentTabId == null) return;
  if (!isRecordingPageVideo) {
    try {
      const res = await chrome.tabs.sendMessage(currentTabId, { type: 'VG_RECORDER_ACTION', cmd: 'start' });
      if (res && res.ok) {
        isRecordingPageVideo = true;
        updateRecordButtonUI();
        showToast('正在捕获视频画面与声音，播完后点「停止保存」', 3500);
      } else {
        showToast(res?.error || '启动录制失败，请先点击播放视频', 3500);
      }
    } catch {
      showToast('无法连接页面，请刷新网页后再试', 3000);
    }
  } else {
    try {
      const res = await chrome.tabs.sendMessage(currentTabId, { type: 'VG_RECORDER_ACTION', cmd: 'stop' });
      isRecordingPageVideo = false;
      updateRecordButtonUI();
      if (!res || !res.ok || !res.blobUrl) {
        showToast(res?.error || '停止录制失败', 3000);
        return;
      }
      await openTitleConfirmModal({
        defaultTitle: currentTabTitle || '录制视频',
        ext: 'mp4',
        onConfirm: async (chosenTitle) => {
          const dl = await sendMsg({
            type: 'VG_DOWNLOAD_BLOB_URL',
            blobUrl: res.blobUrl,
            videoTitle: chosenTitle,
            ext: 'mp4',
            size: res.size || 0,
            kind: 'video'
          });
          if (dl.ok) {
            showToast(`已保存录制视频：${chosenTitle}.mp4`);
            switchTab('tasks');
          } else {
            showToast(`保存失败：${dl.error || '未知错误'}`);
          }
        }
      });
    } catch {
      isRecordingPageVideo = false;
      updateRecordButtonUI();
      showToast('停止录制时页面通信中断', 3000);
    }
  }
});

$('btnCopyExtId').addEventListener('click', async () => {
  await navigator.clipboard.writeText(chrome.runtime.id);
  showToast('已复制插件 ID');
});

$('btnSaveSettings').addEventListener('click', async () => {
  const next = {
    pluginEnabled: $('optPluginEnabled') ? $('optPluginEnabled').checked : Boolean(settings.pluginEnabled),
    showFloatingBar: $('optFloatingBar').checked,
    ignoreSegments: $('optIgnoreSegments').checked,
    preferNativeForStream: $('optPreferNative').checked,
    minSizeKB: Math.max(0, parseInt($('optMinSizeKB').value, 10) || 0),
    downloadDir: $('optDownloadDir').value.trim(),
    cookiesBrowser: $('optCookiesBrowser').value
  };
  const res = await sendMsg({ type: 'VG_UPDATE_SETTINGS', settings: next });
  if (res.ok) {
    settings = res.settings;
    renderPowerState();
    showToast('设置已保存');
  }
});

// Live updates from background
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'VG_TAB_MEDIA_CHANGED' && msg.tabId === currentTabId) {
    mediaItems = msg.items || [];
    renderMediaList();
  } else if (msg.type === 'VG_PREWARM_READY') {
    const cleanCur = String(currentTabUrl || '').split('#')[0];
    if (msg.tabId === currentTabId || (msg.url && cleanCur && msg.url === cleanCur)) {
      isPagePrewarmed = true;
      if (msg.resHeight) prewarmResHeight = msg.resHeight;
      updatePrewarmBannerText();
      renderMediaList();
    }
  } else if (msg.type === 'VG_TASK_UPDATED') {
    tasks = msg.tasks || tasks;
    renderTasks();
  } else if (msg.type === 'VG_NATIVE_STATUS') {
    nativeStatus = msg.status || nativeStatus;
    renderNativeStatus();
    renderMediaList();
  }
});

// ---------- Boot ----------

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;
  currentTabUrl = tab?.url || '';
  currentTabTitle = tab?.title || '';

  try {
    const u = new URL(currentTabUrl);
    $('pageHost').textContent = u.host || currentTabUrl;
  } catch {
    $('pageHost').textContent = currentTabUrl || '当前标签页';
  }

  $('nativeUrlInput').value = /^https?:\/\//i.test(currentTabUrl) ? currentTabUrl : '';

  const stateRes = await sendMsg({ type: 'VG_GET_TAB_STATE', tabId: currentTabId });
  if (stateRes.ok) {
    if (stateRes.tabTitle) currentTabTitle = stateRes.tabTitle;
    if (Array.isArray(stateRes.titleCandidates)) pageTitleCandidates = stateRes.titleCandidates;
    if (typeof stateRes.selectedText === 'string') pageSelectedText = stateRes.selectedText;
    if (Array.isArray(stateRes.mseTracks)) pageMseTracks = stateRes.mseTracks;
    pageDrmDetected = Boolean(stateRes.drm);
    mediaItems = stateRes.items || [];
    tasks = stateRes.tasks || [];
    settings = stateRes.settings || {};
    nativeStatus = stateRes.nativeStatus || {};
    isPagePrewarmed = Boolean(stateRes.isPrewarmed);
    prewarmResHeight = Number(stateRes.prewarmResHeight) || 0;
    if (stateRes.isSupportedSite) {
      $('quickNativeBanner').style.display = 'flex';
    }
    hydrateSettingsForm();
    renderPowerState();
    renderNativeStatus();
    renderMediaList();
    renderTasks();
  }

  // Also ask the active tab's top-frame content script for the live detected video title & mouse selection
  await queryLiveTabTitleInfo();
  await queryRecorderStatus();

  // Actively ping Native Host on popup open to ensure fresh status
  const pingRes = await sendMsg({ type: 'VG_NATIVE_PING' });
  if (pingRes.ok) {
    nativeStatus = pingRes.status;
    renderNativeStatus();
    renderMediaList();
  }
}

init();
