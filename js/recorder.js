// Segmented MediaRecorder wrapper: keeps one continuous camera stream and cuts it into
// short, independently uploadable files (mp4 on Safari, mp4/webm elsewhere).

export class SegmentRecorder {
  /**
   * @param {object} opts
   * @param {MediaStream} opts.stream live camera stream
   * @param {string} opts.mimeType chosen recording mime
   * @param {number} opts.kbps video bitrate in kbit/s
   * @param {boolean} opts.audio whether audio is recorded
   * @param {number} opts.segmentMs segment duration
   * @param {(blob: Blob, meta: object) => void} opts.onSegment
   * @param {(err: Error) => void} [opts.onError]
   * @param {typeof MediaRecorder} [opts.MediaRecorderImpl] injectable for tests
   */
  constructor({ stream, mimeType, kbps, audio, segmentMs, onSegment, onError, MediaRecorderImpl }) {
    this.stream = stream;
    this.mimeType = mimeType;
    this.kbps = kbps;
    this.audio = Boolean(audio);
    this.segmentMs = segmentMs;
    this.onSegment = onSegment;
    this.onError = onError || (() => {});
    this.Impl = MediaRecorderImpl || globalThis.MediaRecorder;
    this.running = false;
    this._rec = null;
    this._timer = null;
    this._stopped = null;
    this._resolveStopped = null;
    this._segmentsMade = 0;
  }

  _options() {
    const opts = { mimeType: this.mimeType, videoBitsPerSecond: Math.round(this.kbps * 1000) };
    if (this.audio) opts.audioBitsPerSecond = 32000;
    return opts;
  }

  start() {
    if (this.running) return;
    if (!this.Impl) throw new Error('MediaRecorder 不可用');
    this.running = true;
    this._startOne();
  }

  _startOne() {
    if (!this.running) return;
    let rec;
    try {
      rec = new this.Impl(this.stream, this._options());
    } catch (err) {
      this.running = false;
      this.onError(err instanceof Error ? err : new Error(String(err)));
      this._resolveStopped?.();
      return;
    }
    this._rec = rec;
    const chunks = [];
    const startedAt = Date.now();
    let timer = null;

    rec.ondataavailable = (event) => {
      if (event.data && event.data.size) chunks.push(event.data);
    };
    rec.onerror = (event) => {
      const err = (event && (event.error || event.name)) || new Error('MediaRecorder error');
      this.onError(err instanceof Error ? err : new Error(String(err)));
    };
    rec.onstop = () => {
      clearTimeout(timer);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const type = rec.mimeType || this.mimeType || 'video/mp4';
      let blob = null;
      if (chunks.length) {
        try {
          blob = new Blob(chunks, { type });
        } catch {
          blob = null;
        }
      }
      if (this.running) this._startOne();
      if (blob && blob.size > 0) {
        this._segmentsMade += 1;
        this.onSegment(blob, { startedAt, durationMs, mime: type });
      }
      if (!this.running) this._resolveStopped?.();
    };

    try {
      rec.start();
    } catch (err) {
      this.running = false;
      this.onError(err instanceof Error ? err : new Error(String(err)));
      this._resolveStopped?.();
      return;
    }
    timer = setTimeout(() => {
      if (rec.state !== 'inactive') {
        try { rec.stop(); } catch { /* already stopping */ }
      }
    }, this.segmentMs);
    this._timer = timer;
  }

  /** Stops the current segment (flushing it to onSegment) and resolves when flushed. */
  stop() {
    if (!this.running) return Promise.resolve();
    this.running = false;
    clearTimeout(this._timer);
    return new Promise((resolve) => {
      this._resolveStopped = resolve;
      const rec = this._rec;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          resolve();
        }
      } else {
        resolve();
      }
    });
  }
}
