'use client';

/**
 * Screen wake lock that survives tab backgrounding: the lock is released by the
 * browser when the page hides, so we re-acquire on the next visibilitychange.
 */
export class WakeLock {
  private sentinel: WakeLockSentinel | null = null;
  private wanted = false;
  private bound = false;

  get held() {
    return !!this.sentinel && !this.sentinel.released;
  }

  get supported() {
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  async acquire(): Promise<boolean> {
    this.wanted = true;
    this.bind();
    return this.request();
  }

  async release() {
    this.wanted = false;
    const s = this.sentinel;
    this.sentinel = null;
    try {
      await s?.release();
    } catch {
      /* already gone */
    }
  }

  private async request(): Promise<boolean> {
    if (!this.supported || !this.wanted || this.held) return this.held;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
      return true;
    } catch {
      // Denied (low battery, unsupported surface). Caller shows the banner.
      return false;
    }
  }

  private bind() {
    if (this.bound || typeof document === 'undefined') return;
    this.bound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.wanted) void this.request();
    });
  }
}

export const wakeLock = new WakeLock();
