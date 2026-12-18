// Recording engine for the local-only Safari recorder.
//   camera -> 竖版 16:9 framing -> segmented recorder -> local store (IndexedDB) -> review list
//
// v2.0 「本地内录版」：nothing leaves this device. No relay, no pairing code, no upload,
// no watch page. Recording is driven by motion detection (有人才录) or "always".

import {
  ASPECT, LIMITS, PRESETS, SENSITIVITY, buildVideoConstraints, describeActualTrack, estimateDailyText, frameSize,
} from './config.js';
import { openSegmentStore } from './store.js';
import { SegmentRecorder } from './recorder.js';
import {
  cropRectForAspect, decideRecord, isAspect, pickLensDevice, pickMimeType, planEviction,
  presenceScore, randomId, stepBackground,
} from './util.js';

const LIGHTING_SCORE = 0.8;
const DETECT_CELLS_W = LIMITS.presenceCells;
const DETECT_CELLS_H = Math.max(8, Math.round(LIMITS.presenceCells * 16 / 9));

export class Engine {
  constructor({ settings, getVideo, store, win = globalThis, doc = globalThis.document }) {
    this.settings = settings;
    this.getVideo = getVideo || (() => null);
    this.win = win;
    this.doc = doc;
    this.store = store || null;
    this.meta = []; // in-memory mirror of local segment metadata
    this._listeners = new Map();
    this._seq = 0;
    this._snapshotTimer = null;
    this._tickTimer = null;
    this._detectTimer = null;
    this._cropTimer = null;
    this._wakeLock = null;
    this._recorder = null;
    this._stream = null;        // raw camera stream
    this._recordStream = null;  // stream handed to MediaRecorder (maybe canvas-cropped)
    this._track = null;
    this._actual = null;
    this._mime = '';
    this._battery = null;
    this._detectCanvas = null;
    this._background = null;
    this._presenceHits = 0;
    this._lastPresenceAt = 0;
    this._crop = null;
    this._cropDraw = null;
    this._frameWatcher = null;

    this.state = {
      phase: 'idle', // idle | starting | armed | recording | stopping | error
      startedAt: 0,
      recordingSince: 0,
      localBytes: 0,
      localSegments: 0,
      segmentsMade: 0,
      dropped: 0,
      droppedBytes: 0,
      lastSegmentAt: 0,
      wakeLock: false,
      foreground: true,
      lastError: '',
      storePersistent: true,
      effectiveCapBytes: 0,
      actual: null,
      mime: '',
      presence: false,
      presenceScore: 0,
      recordReason: 'idle',
      cropped: false,
      battery: null,
      charging: false,
    };
  }

  // ---- tiny emitter ---------------------------------------------------------
  on(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    return () => this._listeners.get(type)?.delete(fn);
  }

  _emit(type, detail) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try { fn(detail); } catch { /* listener errors must not break recording */ }
    }
  }

  _log(level, text) {
    this._emit('event', { level, text, at: Date.now() });
  }

  _setPhase(phase) {
    if (this.state.phase === phase) return;
    this.state.phase = phase;
    this._emit('phase', phase);
  }

  updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    this._applyPolicy();
    this._emit('stats', this.state);
    return this.settings;
  }

  get armed() {
    return this.state.phase === 'armed' || this.state.phase === 'recording' || this.state.phase === 'stopping';
  }

  get recording() {
    return this.state.phase === 'recording';
  }

  // ---- lifecycle --------------------------------------------------------------
  async init() {
    this.store = this.store || (await openSegmentStore());
    this.state.storePersistent = Boolean(this.store.persistent);
    this.meta = await this.store.listMeta();
    this.meta.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    this._recalc();
    this._bindLifecycle();
    try {
      if (this.win.navigator?.getBattery) {
        this._battery = await this.win.navigator.getBattery();
        const sync = () => {
          this.state.battery = Math.round(this._battery.level * 100);
          this.state.charging = Boolean(this._battery.charging);
          this._emit('stats', this.state);
        };
        this._battery.addEventListener?.('levelchange', sync);
        this._battery.addEventListener?.('chargingchange', sync);
        sync();
      }
    } catch { /* battery API optional */ }
    return this;
  }

  _bindLifecycle() {
    if (!this.win.addEventListener) return;
    this._onVisibility = () => {
      const visible = this.doc?.visibilityState !== 'hidden';
      this.state.foreground = visible;
      if (visible) {
        if (this.armed && this.settings.wakeLock) this._acquireWakeLock();
      } else if (this.armed) {
        this._log('warn', '页面切到后台：iOS 会暂停摄像头，请回到本页');
      }
      this._emit('stats', this.state);
    };
    this.doc?.addEventListener?.('visibilitychange', this._onVisibility);
  }

  // ---- camera ------------------------------------------------------------------
  async arm() {
    if (this.armed || this.state.phase === 'starting') return;
    const s = this.settings;
    if (!this.win.isSecureContext) {
      const scheme = this.win.location?.protocol || 'http:';
      throw new Error(`现在这个地址是 ${scheme}//，iOS 不给摄像头权限。必须换成 https:// 开头的地址才能录像`);
    }
    const md = this.win.navigator?.mediaDevices;
    if (!md?.getUserMedia) throw new Error('当前浏览器不支持摄像头采集（需 iOS Safari 14.3+）');

    this._setPhase('starting');
    this._emit('stats', this.state);
    // Resolve a named lens (e.g. 0.5x ultra-wide) to a concrete deviceId. deviceIds rotate
    // between sessions on iOS, so match on the human label each time.
    let constraints = buildVideoConstraints(s);
    if (s.lens && s.lens !== 'auto' && !s.deviceId) {
      try {
        const devices = await md.enumerateDevices();
        const id = pickLensDevice(devices, s.lens);
        if (id) constraints = buildVideoConstraints({ ...s, deviceId: id });
        else this._log('warn', `没有找到「${s.lens === 'ultrawide' ? '超广角' : s.lens === 'front' ? '前置' : '主摄'}」镜头，改用默认摄像头`);
      } catch { /* enumerateDevices may fail; keep default constraints */ }
    }
    let stream;
    try {
      stream = await md.getUserMedia(constraints);
    } catch (err) {
      this._setPhase('error');
      const name = err?.name || '';
      let msg = '无法打开摄像头：' + (err?.message || name || '未知错误');
      if (name === 'NotAllowedError' || name === 'SecurityError') msg = '摄像头权限被拒绝：点 Safari 地址栏左侧「aA」→ 网站设置 → 允许相机后重试';
      else if (name === 'NotFoundError' || name === 'OverconstrainedError') msg = '没有找到可用的摄像头';
      else if (name === 'NotReadableError') msg = '摄像头被其他应用占用，请关闭后重试';
      this._log('error', msg);
      throw new Error(msg);
    }

    this._stream = stream;
    this._track = stream.getVideoTracks()[0] || null;
    if (this._track) this._track.addEventListener?.('ended', () => this._onTrackEnded());

    const mime = pickMimeType((m) => this.win.MediaRecorder && this.win.MediaRecorder.isTypeSupported(m));
    if (!mime) {
      this._teardownStream();
      this._setPhase('error');
      const msg = '当前浏览器不支持 MediaRecorder 录制，请升级 iOS';
      this._log('error', msg);
      throw new Error(msg);
    }
    this._mime = mime;
    this.state.mime = mime;

    this._emit('preview', stream);
    await this._tightenConstraints(s);
    await this._waitForVideoSize(2500);
    const dims = this._frameDims();
    this._recordStream = this._buildRecordStream(stream, s, dims);
    const preset = PRESETS[s.preset] || PRESETS.balanced;
    const trackFps = Math.round(Number(this._track?.getSettings?.()?.frameRate) || 0) || s.fps;
    this._actual = this.state.cropped && this._crop
      ? { width: this._crop.outW, height: this._crop.outH, fps: s.fps, text: `${this._crop.outW}×${this._crop.outH} · ${s.fps}fps` }
      : { width: dims.w, height: dims.h, fps: trackFps, text: `${dims.w}×${dims.h} · ${trackFps}fps` };
    this.state.actual = this._actual;
    this._bindFrameWatcher();

    this._emit('preview', stream);
    await this._acquireWakeLock();
    try { await this.win.navigator?.storage?.persist?.(); } catch { /* optional */ }

    this.state.startedAt = Date.now();
    this.state.dropped = 0;
    this.state.droppedBytes = 0;
    this.state.segmentsMade = 0;
    this.state.presence = false;
    this.state.presenceScore = 0;
    this._background = null;
    this._presenceHits = 0;
    this._lastPresenceAt = 0;

    this._setPhase('armed');
    this._detectTimer = setInterval(() => this._detect(), LIMITS.detectMs);
    this._tickTimer = setInterval(() => this._emit('tick', this.uptimeMs()), 1000);
    this._log('info', `摄像头已开启 · ${this._actual.text}${this.state.cropped ? ' · 已裁成竖版 16:9' : ''} · ${s.kbps} kbps · ${estimateDailyText(s.kbps, s.capMB)}`);
    this._applyPolicy();
    this._emit('stats', this.state);
  }

  async disarm() {
    if (!this.armed) return;
    if (this.state.phase === 'recording') await this._stopRecorder();
    this._setPhase('stopping');
    clearInterval(this._tickTimer);
    clearInterval(this._detectTimer);
    clearInterval(this._cropTimer);
    this._cropTimer = null;
    this._crop = null;
    this._cropDraw = null;
    this._recordStream = null;
    try { await this._wakeLock?.release?.(); } catch { /* ignore */ }
    this._wakeLock = null;
    this._teardownStream();
    this.state.wakeLock = false;
    this.state.startedAt = 0;
    this.state.recordingSince = 0;
    this.state.presence = false;
    this.state.presenceScore = 0;
    this._setPhase('idle');
    this._log('info', '摄像头已关闭');
    this._emit('stats', this.state);
  }

  /** One-button toggle used by the UI. */
  async toggle() {
    if (this.armed) await this.disarm();
    else await this.arm();
  }

  // ---- recording policy --------------------------------------------------------
  _applyPolicy() {
    const decision = decideRecord({ mode: this.settings.mode, presence: this.state.presence });
    this.state.recordReason = decision.reason;
    if (!this.armed) return;
    if (decision.record && this.state.phase === 'armed') this._startRecorder();
    else if (!decision.record && this.state.phase === 'recording') this._stopRecorder().catch(() => {});
  }

  _startRecorder() {
    if (this._recorder || this.state.phase !== 'armed') return;
    const s = this.settings;
    let startError = null;
    this._recorder = new SegmentRecorder({
      stream: this._recordStream,
      mimeType: this._mime,
      kbps: s.kbps,
      audio: s.audio,
      segmentMs: s.segmentSec * 1000,
      onSegment: (blob, meta) => { this._handleSegment(blob, meta).catch((e) => this._log('error', '保存片段失败：' + e.message)); },
      onError: (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this._log('error', '录制器异常：' + error.message);
        if (this.state.phase === 'starting') startError = error;
        queueMicrotask(() => { if (this.state.phase === 'recording') this._stopRecorder().catch(() => {}); });
      },
    });
    this.state.recordingSince = Date.now();
    this._setPhase('recording');
    this._recorder.start();
    if (startError) {
      this._stopRecorder().catch(() => {});
      return;
    }
    this._emit('stats', this.state);
  }

  async _stopRecorder() {
    const rec = this._recorder;
    this._recorder = null;
    if (!rec) {
      if (this.state.phase === 'recording') this._setPhase('armed');
      return;
    }
    if (this.state.phase === 'recording') this._setPhase('stopping');
    try { await rec.stop(); } catch { /* ignore */ }
    if (this.state.phase === 'stopping') this._setPhase('armed');
    this.state.recordingSince = 0;
    this._emit('stats', this.state);
  }

  /** Waits (briefly) until the preview element reports real frame dimensions. */
  async _waitForVideoSize(ms = 2000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = this.getVideo();
      if (v && v.videoWidth && v.videoHeight) return true;
      await new Promise((r) => setTimeout(r, 60));
    }
    return false;
  }

  /** Best-effort pull towards the preset size (some cameras ignore `ideal` on the first call). */
  async _tightenConstraints(s) {
    const track = this._track;
    if (!track || typeof track.applyConstraints !== 'function') return;
    const size = frameSize(s);
    const v = this.getVideo();
    const cur = (v && v.videoWidth) ? { w: v.videoWidth, h: v.videoHeight } : this._frameDims();
    if (!cur.w || !cur.h) return;
    const portrait = cur.h >= cur.w;
    const wantW = portrait ? size.width : size.height;
    const wantH = portrait ? size.height : size.width;
    if (cur.w <= wantW && cur.h <= wantH) return;
    try {
      await track.applyConstraints({
        width: { ideal: wantW },
        height: { ideal: wantH },
        frameRate: { ideal: s.fps, max: s.fps },
      });
    } catch { /* keep whatever the camera gave us */ }
  }

  /** Keeps the reported resolution honest if the camera reports its real size later. */
  _bindFrameWatcher() {
    const v = this.getVideo();
    if (!v || typeof v.addEventListener !== 'function' || this._frameWatcher) return;
    this._frameWatcher = () => {
      if (!this.armed || !v.videoWidth || !v.videoHeight) return;
      const s = this.settings;
      if (this.state.cropped) return; // output size is fixed by the canvas
      const fps = Math.round(Number(this._track?.getSettings?.()?.frameRate) || 0) || s.fps;
      if (this._actual && this._actual.width === v.videoWidth && this._actual.height === v.videoHeight) return;
      this._actual = { width: v.videoWidth, height: v.videoHeight, fps, text: `${v.videoWidth}×${v.videoHeight} · ${fps}fps` };
      this.state.actual = this._actual;
      if (this.state.phase === 'armed' && s.framing !== 'wide' && !isAspect(v.videoWidth, v.videoHeight, ASPECT) && this._stream) {
        this._recordStream = this._buildRecordStream(this._stream, s, { w: v.videoWidth, h: v.videoHeight });
        if (this.state.cropped && this._crop) {
          this._actual = { width: this._crop.outW, height: this._crop.outH, fps: s.fps, text: `${this._crop.outW}×${this._crop.outH} · ${s.fps}fps` };
          this.state.actual = this._actual;
        }
      }
      this._emit('stats', this.state);
    };
    v.addEventListener('loadedmetadata', this._frameWatcher);
    v.addEventListener('resize', this._frameWatcher);
  }

  /** Real frame size of what will be encoded: preview element first, then track settings. */
  _frameDims() {
    const v = this.getVideo();
    if (v && v.videoWidth && v.videoHeight) return { w: v.videoWidth, h: v.videoHeight };
    const s = this._track?.getSettings?.() || {};
    if (Number(s.width) && Number(s.height)) return { w: Number(s.width), h: Number(s.height) };
    const size = frameSize(this.settings);
    return { w: size.width, h: size.height };
  }

  /**
   * Builds the stream handed to MediaRecorder. If the camera did not give us a 竖版 16:9
   * frame we center-crop and scale through a canvas so every segment is exactly 9:16.
   */
  _buildRecordStream(stream, s, dims = null) {
    const preset = PRESETS[s.preset] || PRESETS.balanced;
    const frame = dims || this._frameDims();
    const sw = frame.w;
    const sh = frame.h;
    this.state.cropped = false;
    this._crop = null;
    this._cropDraw = null;
    clearInterval(this._cropTimer);
    this._cropTimer = null;
    // wide: keep the sensor's own 3:4 framing — nothing is cut away (widest field of view).
    if (s.framing === 'wide') return stream;
    if (sw && sh && isAspect(sw, sh, ASPECT)) return stream;
    if (typeof this.doc?.createElement !== 'function') return stream;
    // Keep the camera's orientation: a phone held upright records 9:16.
    const portrait = sh > sw;
    const outW = portrait ? preset.width : preset.height;
    const outH = portrait ? preset.height : preset.width;
    const canvas = this.doc.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext?.('2d');
    if (!ctx || typeof canvas.captureStream !== 'function') {
      this._log('warn', '当前浏览器不支持画布取景，画面将保持摄像头原始比例');
      return stream;
    }
    const draw = () => {
      const v = this.getVideo();
      if (!v || !v.videoWidth || !v.videoHeight) return;
      const r = cropRectForAspect(v.videoWidth, v.videoHeight, ASPECT);
      try { ctx.drawImage(v, r.sx, r.sy, r.sw, r.sh, 0, 0, canvas.width, canvas.height); } catch { /* frame not ready */ }
    };
    draw();
    this._cropDraw = draw;
    this._crop = { canvas, outW, outH };
    this._cropTimer = setInterval(draw, Math.max(15, Math.round(1000 / Math.max(1, s.fps))));
    const out = canvas.captureStream(s.fps);
    const tracks = [...out.getVideoTracks()];
    if (s.audio) tracks.push(...stream.getAudioTracks());
    this.state.cropped = true;
    return new MediaStream(tracks);
  }

  _onTrackEnded() {
    if (!this.armed) return;
    this._log('error', '摄像头被系统中断（可能进入后台、锁屏或来电），已关闭摄像头');
    this.disarm().catch(() => {});
  }

  async _acquireWakeLock() {
    this.state.wakeLock = false;
    if (!this.settings.wakeLock) return;
    try {
      if (this.win.navigator?.wakeLock?.request) {
        this._wakeLock = await this.win.navigator.wakeLock.request('screen');
        this.state.wakeLock = true;
        this._wakeLock.addEventListener?.('release', () => {
          this.state.wakeLock = false;
          this._emit('stats', this.state);
        });
      }
    } catch { /* not granted */ }
    this._emit('stats', this.state);
  }

  _teardownStream() {
    const v = this.getVideo();
    if (this._frameWatcher && v?.removeEventListener) {
      v.removeEventListener('loadedmetadata', this._frameWatcher);
      v.removeEventListener('resize', this._frameWatcher);
    }
    this._frameWatcher = null;
    try { this._stream?.getTracks?.().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { this._recordStream?.getTracks?.().forEach((t) => { if (t.readyState === 'live' && !this._stream?.getTracks?.().includes(t)) t.stop(); }); } catch { /* ignore */ }
    this._stream = null;
    this._track = null;
    this._emit('preview', null);
  }

  uptimeMs() {
    return this.state.startedAt ? Date.now() - this.state.startedAt : 0;
  }

  _recalc() {
    let localBytes = 0;
    for (const m of this.meta) localBytes += m.size || 0;
    this.state.localBytes = localBytes;
    this.state.localSegments = this.meta.length;
    this._emit('stats', this.state);
  }

  // ---- motion detection ---------------------------------------------------------
  _detect() {
    if (!this.armed || this.state.phase === 'starting' || this.state.phase === 'stopping') return;
    const video = this.getVideo();
    if (!video || !video.videoWidth || !video.videoHeight) return;
    if (!this._detectCanvas) {
      this._detectCanvas = this.doc.createElement('canvas');
      this._detectCanvas.width = DETECT_CELLS_W;
      this._detectCanvas.height = DETECT_CELLS_H;
    }
    const ctx = this._detectCanvas.getContext?.('2d', { willReadFrequently: true });
    if (!ctx) return;
    try { ctx.drawImage(video, 0, 0, DETECT_CELLS_W, DETECT_CELLS_H); } catch { return; }
    let data;
    try { data = ctx.getImageData(0, 0, DETECT_CELLS_W, DETECT_CELLS_H).data; } catch { return; }
    const cells = DETECT_CELLS_W * DETECT_CELLS_H;
    const current = new Float32Array(cells);
    for (let i = 0, p = 0; i < cells; i += 1, p += 4) {
      current[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    const now = Date.now();
    if (!this._background) {
      this._background = current;
      this.state.presenceScore = 0;
      this.state.presence = false;
      return;
    }
    const sens = SENSITIVITY[this.settings.sensitivity] || SENSITIVITY.normal;
    const score = presenceScore(current, this._background, 22);
    let detected = false;
    if (score > LIGHTING_SCORE) {
      // Whole-frame change (lights switched, camera moved): re-learn the background.
      this._background = stepBackground(this._background, current, 0.6);
      this._presenceHits = 0;
      this._lastPresenceAt = 0;
    } else {
      this._presenceHits = score > sens.threshold ? this._presenceHits + 1 : 0;
      detected = this._presenceHits >= sens.hits;
      if (detected) this._lastPresenceAt = now;
      // Freeze the background while someone is in frame so a person standing still keeps
      // being detected; only re-learn when the scene is clear again.
      if (!detected) this._background = stepBackground(this._background, current, 0.05);
    }
    const holdMs = Math.max(0, Number(this.settings.holdSec) || 0) * 1000;
    const held = this._lastPresenceAt > 0 && now - this._lastPresenceAt < holdMs;
    const presence = detected || held;
    const changed = presence !== this.state.presence;
    this.state.presenceScore = Math.round(score * 1000) / 1000;
    this.state.presence = presence;
    if (changed) {
      this._log('info', presence ? '检测到有人/画面变化' : '画面恢复安静');
      this._emit('stats', this.state);
    }
    this._applyPolicy();
  }

  // ---- segments + storage cap ---------------------------------------------------
  async _handleSegment(blob, info) {
    const dur = info.durationMs || 0;
    if (blob.size < 1024 || dur < 500) {
      this._emit('event', { level: 'info', text: '跳过过短的片段', at: Date.now() });
      return;
    }
    const meta = {
      id: randomId('seg'),
      startedAt: info.startedAt,
      durationMs: dur,
      size: blob.size,
      mime: info.mime || this._mime,
      resolution: this.state.actual ? `${this.state.actual.width}x${this.state.actual.height}` : '',
      fps: this.state.actual?.fps || this.settings.fps,
      seq: ++this._seq,
    };
    await this.store.add(meta, blob);
    this.meta.unshift(meta);
    this.state.segmentsMade += 1;
    this.state.lastSegmentAt = Date.now();
    await this.enforceStorage();
    this._recalc();
    this._emit('segment', meta);
  }

  async _effectiveCapBytes() {
    const cap = Math.max(1, this.settings.capMB) * 1048576;
    let effective = cap;
    try {
      const est = await this.win.navigator?.storage?.estimate?.();
      if (est && Number.isFinite(est.quota) && est.quota > 0) {
        // Never use more than half of the browser quota so the page itself keeps working.
        effective = Math.min(cap, Math.floor(est.quota * 0.5));
      }
    } catch { /* ignore */ }
    this.state.effectiveCapBytes = effective;
    return effective;
  }

  async enforceStorage() {
    const capBytes = await this._effectiveCapBytes();
    const evict = planEviction(this.meta, { capBytes, maxSegments: 8000 });
    if (!evict.length) return 0;
    let freed = 0;
    for (const item of evict) {
      try { await this.store.remove(item.id); } catch { /* ignore */ }
      this.meta = this.meta.filter((m) => m.id !== item.id);
      freed += item.size || 0;
      this.state.dropped += 1;
      this.state.droppedBytes += item.size || 0;
    }
    this._log('warn', `存储已满，自动删除了最早的 ${evict.length} 段（释放 ${Math.round(freed / 1048576)} MB）`);
    this._recalc();
    return evict.length;
  }

  // ---- local review ------------------------------------------------------------
  listSegments() {
    return [...this.meta].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  async getBlob(id) {
    return this.store ? this.store.getBlob(id) : null;
  }

  async removeSegment(id) {
    try { await this.store.remove(id); } catch { /* ignore */ }
    this.meta = this.meta.filter((m) => m.id !== id);
    this._recalc();
    this._emit('list', this.listSegments());
  }

  async clearLocal() {
    const count = this.meta.length;
    for (const m of [...this.meta]) {
      try { await this.store.remove(m.id); } catch { /* ignore */ }
    }
    this.meta = [];
    this._recalc();
    this._log('info', count > 0 ? `已清空全部录像（${count} 段）` : '本地没有录像');
    this._emit('list', this.listSegments());
  }

  destroy() {
    clearInterval(this._tickTimer);
    clearInterval(this._detectTimer);
    clearInterval(this._cropTimer);
    this.doc?.removeEventListener?.('visibilitychange', this._onVisibility);
    try { this._stream?.getTracks?.().forEach((t) => t.stop()); } catch { /* ignore */ }
  }
}
