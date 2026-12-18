// Local-only recorder page controller (v2.0 「本地内录版」).
// One button, one status line, one list of clips you can tap to watch.

import {
  APP_VERSION, LIMITS, MODES, PRESETS, estimateDailyText, loadSettings, normalizeSettings, saveSettings,
} from './config.js';
import {
  dayLabel, formatBytes, formatClock, formatDuration, formatMB, formatShortDuration, recordReasonText,
} from './util.js';
import { Engine } from './engine.js';

const $ = (id) => document.getElementById(id);
const els = {
  statusBar: $('statusBar'), statusText: $('statusText'), statusSub: $('statusSub'),
  preview: $('preview'), stage: $('stage'), stageEmpty: $('stageEmpty'), recPill: $('recPill'), recTime: $('recTime'),
  motionPill: $('motionPill'), motionText: $('motionText'), lensPill: $('lensPill'), lensText: $('lensText'),
  primaryBtn: $('primaryBtn'), settingsBtn: $('settingsBtn'),
  statCount: $('statCount'), statLocal: $('statLocal'), statCap: $('statCap'), localBar: $('localBar'), statHint: $('statHint'),
  clipList: $('clipList'), clipEmpty: $('clipEmpty'), clearAllBtn: $('clearAllBtn'),
  player: $('player'), playerVideo: $('playerVideo'), playerLabel: $('playerLabel'), playerClose: $('playerClose'),
  toast: $('toast'),
  dialog: $('settingsDialog'), form: $('settingsForm'), closeSettings: $('closeSettings'),
  fMode: $('fMode'), fSensitivity: $('fSensitivity'), fHoldSec: $('fHoldSec'), fPreset: $('fPreset'),
  fFps: $('fFps'), fSegmentSec: $('fSegmentSec'), fCapMB: $('fCapMB'), fAudio: $('fAudio'),
  fWakeLock: $('fWakeLock'), fFacing: $('fFacing'), fFraming: $('fFraming'), fDevice: $('fDevice'), rateHint: $('rateHint'),
};

// Settings that can change while the camera is running.
const RUNTIME_KEYS = ['mode', 'sensitivity', 'holdSec', 'capMB', 'wakeLock'];
const STRUCTURAL_KEYS = ['preset', 'fps', 'kbps', 'segmentSec', 'audio', 'facing', 'framing', 'deviceId'];

let settings = saveSettings(loadSettings());
let busy = false;
let playingId = '';
let currentObjectUrl = '';

const engine = new Engine({ settings, getVideo: () => els.preview, doc: document });
window.__cameraEngine = engine; // debugging / automated QA hook

function toast(text, ms = 3600) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { els.toast.hidden = true; }, ms);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function activeSettings() {
  return engine.armed ? engine.settings : settings;
}

// ---- status bar: one line that says what is happening right now -------------------
function renderStatus() {
  const st = engine.state;
  const s = activeSettings();
  let state = 'idle';
  let text = '未开启';
  let sub = '点下面「开始」';

  if (st.phase === 'starting') { state = 'busy'; text = '正在打开摄像头…'; sub = ''; }
  else if (st.phase === 'error') { state = 'error'; text = '打不开摄像头'; sub = '再点一次「开始」重试'; }
  else if (st.phase === 'recording') { state = 'rec'; text = '正在录制'; sub = recordReasonText(st.recordReason); }
  else if (st.phase === 'stopping') { state = 'busy'; text = '正在保存…'; sub = ''; }
  else if (st.phase === 'armed') { state = 'armed'; text = '待命中'; sub = recordReasonText(st.recordReason); }

  els.statusBar.dataset.state = state;
  els.statusText.textContent = text;
  els.statusSub.textContent = sub;

  const armed = engine.armed;
  els.recPill.hidden = st.phase !== 'recording';
  els.motionPill.hidden = !armed;
  if (armed) {
    els.motionPill.dataset.on = st.presence ? 'yes' : 'no';
    els.motionText.textContent = s.mode === 'always' ? '一直录' : (st.presence ? '有人' : '没人');
  }

  const label = { idle: '开始', starting: '正在打开…', armed: '停止', recording: '停止', stopping: '正在保存…', error: '重试' }[st.phase] || '开始';
  els.primaryBtn.textContent = label;
  els.primaryBtn.dataset.mode = st.phase === 'recording' || st.phase === 'armed' ? 'stop' : 'start';
  els.primaryBtn.disabled = st.phase === 'starting' || st.phase === 'stopping';
}

/** Keeps the preview box at the real shape of what is being recorded. */
function renderLensPill() {
  const s = activeSettings();
  const isUltra = s.lens === 'ultrawide';
  els.lensText.textContent = isUltra ? '0.5× 超广角' : (s.lens === 'front' ? '前置' : '1× 主摄');
  els.lensPill.dataset.on = isUltra ? 'ultrawide' : 'main';
  els.lensPill.hidden = !engine.armed;
}

/** Quick switch between 1x main and 0.5x ultra-wide — restarts the stream when running. */
async function toggleLens() {
  if (busy) return;
  busy = true;
  try {
    const next = activeSettings().lens === 'ultrawide' ? 'auto' : 'ultrawide';
    settings = saveSettings({ ...settings, lens: next, deviceId: '' });
    if (engine.armed) {
      await engine.disarm();
      engine.updateSettings(settings);
      await engine.arm();
    } else {
      engine.updateSettings(settings);
    }
    toast(next === 'ultrawide' ? '已切到 0.5× 超广角' : '已切回 1× 主摄', 1800);
  } catch (err) {
    toast(err.message || '切换镜头失败', 3000);
  } finally {
    busy = false;
    renderStatus();
    renderStorage();
    renderStageShape();
    renderLensPill();
  }
}

function renderStageShape() {
  const st = engine.state;
  const s = activeSettings();
  let ratio = s.framing === 'wide' ? 3 / 4 : 9 / 16;
  if (st.actual && st.actual.width && st.actual.height) ratio = st.actual.width / st.actual.height;
  els.stage.style.setProperty('--stage-aspect', String(ratio));
  els.stage.style.setProperty('--stage-ratio', String(ratio));
}

function renderStorage() {
  const st = engine.state;
  const s = activeSettings();
  els.statCount.textContent = String(st.localSegments);
  els.statLocal.textContent = formatBytes(st.localBytes);
  const capBytes = Math.max(1, s.capMB) * 1048576;
  const effectiveCap = st.effectiveCapBytes > 0 ? Math.min(capBytes, st.effectiveCapBytes) : capBytes;
  const ratio = Math.min(100, Math.round((st.localBytes / effectiveCap) * 100));
  els.localBar.style.width = `${ratio}%`;
  els.localBar.dataset.level = ratio > 88 ? 'high' : ratio > 65 ? 'mid' : 'ok';
  els.statCap.textContent = formatMB(Math.round(effectiveCap / 1048576));
  els.statHint.textContent = st.dropped > 0
    ? `存满后已自动删除最旧的 ${st.dropped} 段 · 录像不会传到任何地方`
    : '录像只存在这台手机里，不会传到任何地方';
}

// ---- clip list -------------------------------------------------------------------
function renderClips() {
  const clips = engine.listSegments();
  els.clipEmpty.hidden = clips.length > 0;
  els.clearAllBtn.hidden = clips.length === 0;
  if (!clips.length) { els.clipList.innerHTML = ''; return; }

  let html = '';
  let lastDay = '';
  for (const c of clips) {
    const day = dayLabel(c.startedAt);
    if (day !== lastDay) { html += `<li class="day">${escapeHtml(day)}</li>`; lastDay = day; }
    const active = c.id === playingId ? ' data-active="yes"' : '';
    html += `<li class="clip"${active}>
      <button class="clip-main" type="button" data-act="play" data-id="${escapeHtml(c.id)}">
        <span class="clip-play" aria-hidden="true"></span>
        <span class="clip-time">${formatClock(c.startedAt)}</span>
        <span class="clip-meta">${formatShortDuration(c.durationMs)} · ${formatBytes(c.size)}</span>
      </button>
      <button class="icon-btn" type="button" data-act="save" data-id="${escapeHtml(c.id)}" aria-label="保存到手机">↓</button>
      <button class="icon-btn" type="button" data-act="del" data-id="${escapeHtml(c.id)}" aria-label="删除这段">✕</button>
    </li>`;
  }
  els.clipList.innerHTML = html;
}

function closePlayer() {
  playingId = '';
  els.playerVideo.pause();
  els.playerVideo.removeAttribute('src');
  els.playerVideo.load();
  if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = ''; }
  els.player.hidden = true;
  renderClips();
}

async function playClip(id) {
  const clip = engine.listSegments().find((c) => c.id === id);
  if (!clip) return;
  const blob = await engine.getBlob(id);
  if (!blob) { toast('这段录像已经不在了'); await engine.removeSegment(id); return; }
  if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
  currentObjectUrl = URL.createObjectURL(blob);
  playingId = id;
  els.playerVideo.src = currentObjectUrl;
  els.playerLabel.textContent = `${formatClock(clip.startedAt)} · ${formatShortDuration(clip.durationMs)} · ${formatBytes(clip.size)}`;
  els.player.hidden = false;
  renderClips();
  try { await els.playerVideo.play(); } catch { /* user can press play */ }
  els.player.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function saveClip(id) {
  const clip = engine.listSegments().find((c) => c.id === id);
  if (!clip) return;
  const blob = await engine.getBlob(id);
  if (!blob) { toast('这段录像已经不在了'); return; }
  const ext = (clip.mime || '').includes('webm') ? 'webm' : 'mp4';
  const d = new Date(clip.startedAt);
  const pad = (v) => String(v).padStart(2, '0');
  const name = `摄像头_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('已保存到「文件」');
}

els.clipList.addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-act]');
  if (!btn) return;
  const { act, id } = btn.dataset;
  if (act === 'play') await playClip(id);
  else if (act === 'save') await saveClip(id);
  else if (act === 'del') {
    if (playingId === id) closePlayer();
    await engine.removeSegment(id);
    toast('已删除');
  }
});

els.playerClose.addEventListener('click', closePlayer);

els.clearAllBtn.addEventListener('click', async () => {
  if (!window.confirm('删除全部录像？删了就找不回来了。')) return;
  closePlayer();
  await engine.clearLocal();
  toast('已删除全部录像');
});

// ---- engine events ---------------------------------------------------------------
engine.on('event', (e) => {
  if (e.level === 'error' || e.level === 'warn') toast(e.text, 4200);
});
engine.on('stats', () => { renderStatus(); renderStorage(); renderStageShape(); renderLensPill(); });
engine.on('phase', () => { renderStatus(); renderStorage(); renderStageShape(); renderLensPill(); });
engine.on('preview', (stream) => {
  els.preview.srcObject = stream || null;
  els.stageEmpty.hidden = Boolean(stream);
  if (stream) {
    const p = els.preview.play();
    if (p && typeof p.catch === 'function') p.catch(() => { /* muted autoplay is allowed */ });
  }
});
engine.on('tick', (uptime) => {
  if (engine.state.phase === 'recording') els.recTime.textContent = formatDuration(uptime);
});
engine.on('segment', () => { renderStorage(); renderClips(); });
engine.on('list', () => { renderStorage(); renderClips(); });

// ---- settings --------------------------------------------------------------------
function fillForm(s) {
  els.fMode.value = s.mode;
  els.fSensitivity.value = s.sensitivity;
  els.fHoldSec.value = String(s.holdSec);
  els.fPreset.value = s.preset;
  els.fFps.value = String(s.fps);
  els.fSegmentSec.value = String(s.segmentSec);
  els.fCapMB.value = String(s.capMB);
  els.fAudio.checked = s.audio;
  els.fWakeLock.checked = s.wakeLock;
  els.fFacing.value = s.facing;
  els.fFraming.value = s.framing;
  els.fDevice.value = s.deviceId;
  updateRateHint();
}

function updateRateHint() {
  const preset = PRESETS[els.fPreset.value] || PRESETS.balanced;
  const capMB = Number(els.fCapMB.value) || 0;
  els.rateHint.textContent = capMB > 0 ? estimateDailyText(preset.kbps, capMB) : '存满了会自动删最旧的';
}

function readForm() {
  const preset = els.fPreset.value;
  return normalizeSettings({
    mode: els.fMode.value,
    sensitivity: els.fSensitivity.value,
    holdSec: Number(els.fHoldSec.value),
    preset,
    kbps: PRESETS[preset] ? PRESETS[preset].kbps : undefined,
    fps: Number(els.fFps.value),
    segmentSec: Number(els.fSegmentSec.value),
    capMB: Number(els.fCapMB.value),
    audio: els.fAudio.checked,
    wakeLock: els.fWakeLock.checked,
    facing: els.fFacing.value,
    framing: els.fFraming.value,
    deviceId: els.fDevice.value,
    lens: els.fDevice.value ? 'auto' : settings.lens,
  });
}

// ---- lens picker: iPhone Safari only reveals individual lenses after permission ---------
async function refreshDeviceList() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const cams = all.filter((d) => d.kind === 'videoinput');
    const current = settings.deviceId;
    const named = cams.filter((d) => d.label);
    if (!named.length) {
      els.fDevice.innerHTML = '<option value="">自动（先点一次「开始」授权后才看得到具体镜头）</option>';
      return;
    }
    els.fDevice.innerHTML = '<option value="">自动</option>' + named
      .map((d) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(prettyLens(d.label))}</option>`)
      .join('');
    els.fDevice.value = named.some((d) => d.deviceId === current) ? current : '';
  } catch { /* device list is optional */ }
}

/** "Back Ultra Wide Camera" -> "后置 · 超广角（约 0.5×）" */
function prettyLens(label) {
  const raw = String(label || '');
  const low = raw.toLowerCase();
  const side = /front/.test(low) ? '前置' : (/back|rear/.test(low) ? '后置' : '');
  let kind = '';
  if (/ultra[\s-]*wide/.test(low)) kind = '超广角（约 0.5×，视野最宽）';
  else if (/telephoto|tele/.test(low)) kind = '长焦（2× 以上）';
  else if (/dual[\s-]*wide/.test(low)) kind = '双广角';
  else if (/wide/.test(low)) kind = '广角';
  if (!kind && !side) return raw || '摄像头';
  return [side, kind].filter(Boolean).join(' · ') || raw;
}

els.settingsBtn.addEventListener('click', () => {
  fillForm(settings);
  refreshDeviceList();
  if (typeof els.dialog.showModal === 'function') els.dialog.showModal();
  else els.dialog.setAttribute('open', '');
});
els.closeSettings.addEventListener('click', () => els.dialog.close());
els.dialog.addEventListener('click', (event) => { if (event.target === els.dialog) els.dialog.close(); });
els.fPreset.addEventListener('change', updateRateHint);
els.fCapMB.addEventListener('input', updateRateHint);
els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  const next = saveSettings(readForm());
  const armed = engine.armed;
  const structuralChanged = STRUCTURAL_KEYS.some((k) => next[k] !== engine.settings[k]);
  settings = next;
  if (armed && structuralChanged) {
    const patch = {};
    for (const k of RUNTIME_KEYS) patch[k] = settings[k];
    engine.updateSettings(patch);
    toast('已保存 · 画质改动下次开始时生效');
  } else {
    engine.updateSettings(settings);
    toast('设置已保存');
  }
  renderStatus();
  renderStorage();
  renderStageShape();
  renderLensPill();
  els.dialog.close();
});

// ---- primary button --------------------------------------------------------------
els.lensPill.addEventListener('click', toggleLens);

els.primaryBtn.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  try {
    if (engine.armed) {
      await engine.disarm();
    } else {
      engine.updateSettings(settings);
      await engine.arm();
    }
  } catch (err) {
    toast(err.message || '打不开摄像头');
  } finally {
    busy = false;
    renderStatus();
    renderStorage();
  }
});

// ---- boot ------------------------------------------------------------------------
async function boot() {
  renderStatus();
  renderStorage();
  renderStageShape();
  renderLensPill();
  renderClips();
  try {
    await engine.init();
  } catch (err) {
    toast('本地存储打不开：' + (err.message || err), 5000);
  }
  renderStatus();
  renderStorage();
  renderStageShape();
  renderClips();
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && window.isSecureContext && !new URLSearchParams(location.search).has('nosw')) {
    // Only reload when a NEW version replaces an existing controller — on a first visit
    // there is no controller yet, and reloading there would interrupt the user.
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      reg.update?.().catch(() => {});
    }).catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded || !hadController) return;
      reloaded = true;
      location.reload();
    });
  }
  window.__cameraReady = true;
}

boot();

export { APP_VERSION, LIMITS, MODES };
