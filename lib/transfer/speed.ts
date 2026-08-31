/**
 * Exponential moving average of throughput, sampled from a monotonically
 * increasing byte counter. Cheap enough to call at 4 Hz forever.
 */
export class SpeedMeter {
  private lastBytes = 0;
  private lastAt = 0;
  private ema = 0;
  private started = 0;
  /** Best sustained rate seen — the honest ceiling for this pair of devices. */
  peak = 0;

  /** Smoothing: ~2 s window at 4 Hz sampling. */
  constructor(private alpha = 0.25) {}

  reset(at = performance.now()) {
    this.lastBytes = 0;
    this.lastAt = at;
    this.started = at;
    this.ema = 0;
    this.peak = 0;
  }

  /** Feed the cumulative byte count. Returns bytes/second. */
  sample(totalBytes: number, at = performance.now()): number {
    if (!this.lastAt) {
      this.lastAt = at;
      this.started = at;
      this.lastBytes = totalBytes;
      return 0;
    }
    const dt = (at - this.lastAt) / 1000;
    if (dt < 0.05) return this.ema;
    const db = totalBytes - this.lastBytes;
    this.lastAt = at;
    this.lastBytes = totalBytes;
    const inst = db / dt;
    this.ema = this.ema === 0 ? inst : this.ema + this.alpha * (inst - this.ema);
    // Ignore the first second: the ramp-up skews a peak taken too early.
    if (at - this.started > 1000 && this.ema > this.peak) this.peak = this.ema;
    return this.ema;
  }

  get bytesPerSecond(): number {
    return this.ema;
  }

  /** Seconds remaining for `remaining` bytes, Infinity if stalled. */
  eta(remaining: number): number {
    if (this.ema <= 1) return Infinity;
    return remaining / this.ema;
  }

  elapsed(at = performance.now()): number {
    return this.started ? (at - this.started) / 1000 : 0;
  }
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '--';
  const mb = bytesPerSecond / (1024 * 1024);
  if (mb >= 10) return `${Math.round(mb)} MB/s`;
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
  const kb = bytesPerSecond / 1024;
  return `${Math.round(kb)} KB/s`;
}
