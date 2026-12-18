// Pure helpers shared by the recorder and the Node unit tests.
// v2.0 「本地内录版」：no pairing codes, no endpoints, no remote commands — local only.

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

export function formatMB(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  return n >= 1024 ? `${(n / 1024).toFixed(2)} GB` : `${Math.round(n)} MB`;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

/** Short duration for list rows, e.g. 0:10 / 1:05 / 1:02:03. */
export function formatShortDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function formatClock(ts) {
  const d = new Date(Number(ts) || 0);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((v) => String(v).padStart(2, '0')).join(':');
}

export function formatDateTime(ts) {
  const d = new Date(Number(ts) || 0);
  if (Number.isNaN(d.getTime())) return '--';
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** "今天" / "昨天" / "12月15日" — used to group the recording list. */
export function dayLabel(ts, now = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(new Date(now)) - startOf(d)) / 86400000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** Bytes consumed per day at a constant video bitrate (kbit/s, decimal). */
export function kbpsToBytesPerDay(kbps) {
  return (Number(kbps) || 0) * 1000 / 8 * 86400;
}

/** bytes per second for a bitrate in kbit/s. */
export function kbpsToBytesPerSec(kbps) {
  return (Number(kbps) || 0) * 1000 / 8;
}

export function randomId(prefix = 'seg') {
  const bytes = new Uint8Array(5);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const rand = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 7);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/**
 * Plans which local segments to evict so that total bytes <= capBytes and count <= maxSegments.
 * Oldest first — the newest footage is always kept.
 * items: [{ id, size, startedAt }]
 */
export function planEviction(items, { capBytes, maxSegments = 8000 }) {
  let total = 0;
  for (const it of items) total += it.size || 0;
  let count = items.length;
  const cap = Math.max(0, Number(capBytes) || 0);
  if (total <= cap && count <= maxSegments) return [];
  const sorted = [...items].sort((a, b) =>
    (a.startedAt || 0) - (b.startedAt || 0) || String(a.id).localeCompare(String(b.id)));
  const evict = [];
  for (const it of sorted) {
    if (total <= cap && count <= maxSegments) break;
    evict.push(it);
    total -= it.size || 0;
    count -= 1;
  }
  return evict;
}

export const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1',
  'video/mp4',
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/webm',
];

/** Picks the first supported recording mime type (mp4 first for iOS Safari playback). */
export function pickMimeType(isSupported) {
  for (const mime of MIME_CANDIDATES) {
    try {
      if (isSupported(mime)) return mime;
    } catch {
      /* ignore */
    }
  }
  return '';
}

export function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function describeUa(ua = '') {
  const s = String(ua);
  if (/iPhone/.test(s)) return 'iPhone';
  if (/iPad/.test(s)) return 'iPad';
  if (/Android/.test(s)) return 'Android';
  if (/Macintosh/.test(s)) return 'Mac';
  if (/Windows/.test(s)) return 'Windows';
  return '未知设备';
}

// ---- 竖版 16:9 framing ---------------------------------------------------------------

/**
 * Largest centered crop of a srcW x srcH frame whose long side : short side equals `aspect`
 * (default 16:9). A phone held upright keeps its 9:16 framing (width < height) instead of
 * being sliced into a thin landscape band.
 * Returns { sx, sy, sw, sh } in source pixels.
 */
export function cropRectForAspect(srcW, srcH, aspect = 16 / 9) {
  const w = Math.max(1, Math.floor(Number(srcW) || 0));
  const h = Math.max(1, Math.floor(Number(srcH) || 0));
  const target = Number(aspect) > 0 ? Number(aspect) : 16 / 9;
  let sw;
  let sh;
  if (w >= h) {
    sw = w;
    sh = Math.round(w / target);
    if (sh > h) { sh = h; sw = Math.round(h * target); }
  } else {
    sh = h;
    sw = Math.round(h / target);
    if (sw > w) { sw = w; sh = Math.round(w * target); }
  }
  sw = Math.max(2, Math.min(w, sw));
  sh = Math.max(2, Math.min(h, sh));
  return { sx: Math.round((w - sw) / 2), sy: Math.round((h - sh) / 2), sw, sh };
}

/** True when a frame's long:short ratio is already close enough to the target to skip cropping. */
export function isAspect(w, h, aspect = 16 / 9, tolerance = 0.03) {
  const a = Number(w);
  const b = Number(h);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
  return Math.abs((Math.max(a, b) / Math.min(a, b)) - Number(aspect)) <= Number(tolerance);
}

// ---- motion detection (background subtraction) ---------------------------------------

/**
 * Fraction of cells whose luma differs from the background model.
 * current/background: same-length arrays of luma (0..255).
 */
export function presenceScore(current, background, threshold = 22) {
  if (!current || !background || current.length !== background.length || !current.length) return 0;
  let changed = 0;
  for (let i = 0; i < current.length; i += 1) {
    if (Math.abs(current[i] - background[i]) > threshold) changed += 1;
  }
  return changed / current.length;
}

/** Exponential moving average of the background model towards the current frame. */
export function stepBackground(background, current, alpha = 0.05) {
  if (!background || !current || background.length !== current.length) return Float32Array.from(current || []);
  const out = new Float32Array(background.length);
  const a = Math.min(1, Math.max(0, Number(alpha) || 0));
  for (let i = 0; i < background.length; i += 1) out[i] = background[i] + (current[i] - background[i]) * a;
  return out;
}

// ---- recording policy ---------------------------------------------------------------

/**
 * Single source of truth for "should the recorder be recording right now?".
 * mode: 'motion' -> someone present -> record
 *       'always' -> record
 */
export function decideRecord({ mode = 'motion', presence = false } = {}) {
  if (mode === 'always') return { record: true, reason: 'always' };
  return { record: Boolean(presence), reason: presence ? 'motion' : 'idle' };
}

export function recordReasonText(reason) {
  switch (reason) {
    case 'always': return '一直录制中';
    case 'motion': return '有人，正在录制';
    case 'idle': return '没人，待命中';
    default: return '待命';
  }
}


// ---- lens matching ------------------------------------------------------------------

const LENS_LOW = (s) => String(s || '').toLowerCase();

/**
 * Picks a camera deviceId for a named lens from enumerateDevices() output.
 * iPhone labels look like: "Back Camera" (1x wide), "Back Ultra Wide Camera" (0.5x),
 * "Back Dual Wide Camera" / "Back Triple Camera" (virtual), "Back Telephoto Camera", "Front Camera".
 * Matches on the LABEL (not a cached deviceId, which iOS rotates between sessions).
 * Returns '' when nothing matches -> caller falls back to facingMode.
 */
export function pickLensDevice(devices, lens) {
  if (!lens || lens === 'auto') return '';
  const cams = (devices || []).filter((d) => d && d.kind === 'videoinput' && d.label);
  const first = (fn) => (cams.find((d) => fn(d.label)) || {}).deviceId || '';
  if (lens === 'ultrawide') {
    return first((l) => /ultra[\s-]*wide/.test(LENS_LOW(l)) && !/dual|triple/.test(LENS_LOW(l)))
      || first((l) => /ultra[\s-]*wide|超广角/.test(LENS_LOW(l)));
  }
  if (lens === 'front') return first((l) => /front|前置/.test(LENS_LOW(l)));
  if (lens === 'wide') {
    return first((l) => /back|后置/.test(LENS_LOW(l)) && !/ultra|tele|dual|triple|超广角|长焦|双|三/.test(LENS_LOW(l)));
  }
  return '';
}

/** Short label for the quick lens button: "0.5× 超广角" / "1× 主摄". */
export function lensButtonText(lens) {
  if (lens === 'ultrawide') return '0.5× 超广角';
  if (lens === 'front') return '前置';
  return '1× 主摄';
}
