// Recording presets and settings model for the local-only Safari recorder.
//
// v2.0 「本地内录版」：no relay, no pairing code, no upload, no watch page.
// Everything is written to this device and reviewed in this page.

import { clampNumber, formatBytes } from './util.js';

export const APP_VERSION = '2.0.0';

/** Long side : short side. The camera is held upright, so frames come out 9:16 (竖版 16:9). */
export const ASPECT = 16 / 9;

/**
 * Portrait presets (width × height). Bitrates are unchanged from v1.1, so daily storage is
 * identical: 96 kbps = 1.04 GB/day, 160 kbps = 1.73 GB/day, 280 kbps = 3.02 GB/day.
 */
export const PRESETS = {
  saver: { key: 'saver', label: '省流 180×320', width: 180, height: 320, kbps: 96 },
  balanced: { key: 'balanced', label: '均衡 270×480', width: 270, height: 480, kbps: 160 },
  clear: { key: 'clear', label: '清晰 360×640', width: 360, height: 640, kbps: 280 },
};

export const MODES = {
  motion: '有人才录',
  always: '一直录',
};

export const SENSITIVITY = {
  low: { label: '迟钝（远处/大动作才触发）', threshold: 0.09, hits: 3 },
  normal: { label: '标准', threshold: 0.045, hits: 2 },
  high: { label: '灵敏（轻微走动也触发）', threshold: 0.022, hits: 2 },
};

export const LIMITS = {
  minSegmentSec: 4,
  maxSegmentSec: 60,
  minCapMB: 128,
  maxCapMB: 16384,
  minKbps: 40,
  maxKbps: 2000,
  fpsOptions: [24, 30],
  detectMs: 250,
  minHoldSec: 5,
  maxHoldSec: 300,
  presenceCells: 64,
};

export const DEFAULTS = {
  preset: 'balanced',
  fps: 24,
  kbps: 160,
  segmentSec: 10,
  capMB: 4096,
  audio: false,
  wakeLock: true,
  facing: 'environment',
  mode: 'motion',       // motion = 有人才录, always = 一直录
  holdSec: 20,          // 没人之后继续录多少秒
  sensitivity: 'normal',
  // 取景范围：wide = 传感器原始视角（不裁剪，最宽）；vertical = 裁成竖版 16:9（画面窄 25%）
  framing: 'wide',
  // 指定镜头 deviceId（留空 = 自动）。iPhone 上 enumerateDevices 可能列出
  // "Back Ultra Wide Camera" 等，选中即 0.5× 超广角。
  deviceId: '',
  // 镜头快捷开关：auto | ultrawide(0.5×) | wide(1×) | front
  // 按 device 的 label 匹配（deviceId 每次会话会变，存 label 匹配更稳）
  lens: 'auto',
};

const STORAGE_KEY = 'camera.settings.v2';

/** Returns a clean, validated settings object (never throws). */
export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const preset = Object.prototype.hasOwnProperty.call(PRESETS, src.preset) ? src.preset : DEFAULTS.preset;
  const fps = LIMITS.fpsOptions.includes(Number(src.fps)) ? Number(src.fps) : DEFAULTS.fps;
  const kbpsRaw = src.kbps === undefined || src.kbps === null || src.kbps === '' ? PRESETS[preset].kbps : src.kbps;
  const kbps = Math.round(clampNumber(kbpsRaw, LIMITS.minKbps, LIMITS.maxKbps, PRESETS[preset].kbps));
  return {
    preset,
    fps,
    kbps,
    segmentSec: Math.round(clampNumber(src.segmentSec, LIMITS.minSegmentSec, LIMITS.maxSegmentSec, DEFAULTS.segmentSec)),
    capMB: Math.round(clampNumber(src.capMB, LIMITS.minCapMB, LIMITS.maxCapMB, DEFAULTS.capMB)),
    audio: Boolean(src.audio),
    wakeLock: src.wakeLock === undefined ? DEFAULTS.wakeLock : Boolean(src.wakeLock),
    facing: src.facing === 'user' ? 'user' : 'environment',
    mode: src.mode === 'always' ? 'always' : 'motion',
    holdSec: Math.round(clampNumber(src.holdSec, LIMITS.minHoldSec, LIMITS.maxHoldSec, DEFAULTS.holdSec)),
    sensitivity: Object.prototype.hasOwnProperty.call(SENSITIVITY, src.sensitivity) ? src.sensitivity : DEFAULTS.sensitivity,
    framing: src.framing === 'vertical' ? 'vertical' : DEFAULTS.framing,
    deviceId: String(src.deviceId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128),
    lens: ['auto', 'ultrawide', 'wide', 'front'].includes(src.lens) ? src.lens : 'auto',
  };
}

export function loadSettings() {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return normalizeSettings({});
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return normalizeSettings({});
  }
}

export function saveSettings(settings) {
  const clean = normalizeSettings(settings);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    /* private mode / quota — keep in memory only */
  }
  return clean;
}

/** Applies a preset and its default bitrate together. */
export function applyPreset(settings, presetKey) {
  const preset = PRESETS[presetKey] || PRESETS.balanced;
  return normalizeSettings({ ...settings, preset: preset.key, kbps: preset.kbps });
}

/**
 * Size we ask the camera for (portrait). `wide` keeps the sensor's 3:4 shape so the field
 * of view is NOT narrowed; `vertical` asks for 9:16 which the browser crops to.
 */
export function frameSize(settings) {
  const preset = PRESETS[settings.preset] || PRESETS.balanced;
  if (settings.framing === 'wide') {
    return { width: Math.max(2, Math.round(preset.height * 3 / 4)), height: preset.height };
  }
  return { width: preset.width, height: preset.height };
}

/**
 * getUserMedia constraints. The phone is held upright, so we ask for the portrait size
 * (width × height already swapped) and hard-cap the frame rate.
 * A specific `deviceId` (e.g. an ultra-wide lens) wins over `facingMode`.
 */
export function buildVideoConstraints(settings) {
  const size = frameSize(settings);
  const video = {
    width: { ideal: size.width },
    height: { ideal: size.height },
    frameRate: { ideal: settings.fps, max: settings.fps },
  };
  if (settings.deviceId) video.deviceId = { exact: settings.deviceId };
  else video.facingMode = { ideal: settings.facing === 'user' ? 'user' : 'environment' };
  return { audio: Boolean(settings.audio), video };
}

export function estimateDailyText(kbps, capMB) {
  const perDay = (Number(kbps) * 1000 / 8) * 86400;
  const hours = perDay > 0 ? (capMB * 1048576 / (perDay / 24)) : 0;
  const hoursText = hours >= 10 ? `${hours.toFixed(0)} 小时` : `${hours.toFixed(1)} 小时`;
  return `约 ${(perDay / 1e9).toFixed(2)} GB/天 · ${capMB} MB 可存约 ${hoursText}`;
}

export function describeActualTrack(trackSettings, fallback) {
  const s = trackSettings || {};
  const w = Number(s.width) || fallback.width;
  const h = Number(s.height) || fallback.height;
  const fps = Math.round(Number(s.frameRate) || fallback.fps);
  return { width: w, height: h, fps, text: `${w}×${h} · ${fps}fps` };
}

export { formatBytes };
