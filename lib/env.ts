/** Capability detection. Everything here is safe to call on the server (returns false). */

export type SinkTier = 'fsa' | 'opfs' | 'none';

const isBrowser = typeof window !== 'undefined';

export const hasFSA = () => isBrowser && 'showDirectoryPicker' in window;
export const hasWakeLock = () => isBrowser && 'wakeLock' in navigator;
export const hasShareFiles = () =>
  isBrowser && typeof navigator.canShare === 'function' && typeof navigator.share === 'function';
export const hasCamera = () =>
  isBrowser && !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
export const isStandalone = () =>
  isBrowser &&
  (window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as { standalone?: boolean }).standalone === true);

/**
 * Probe OPFS sync access handles for real.
 *
 * `createSyncAccessHandle` is [Exposed=DedicatedWorker] — it does not exist on
 * the main thread in any engine — so the only honest test is to ask a worker.
 * Getting this wrong silently disables receiving on Safari, Firefox and Android
 * Chrome, which is every device that isn't desktop Chrome/Edge.
 */
let opfsProbe: Promise<boolean> | null = null;

export function hasOPFS(): Promise<boolean> {
  if (!isBrowser) return Promise.resolve(false);
  if (opfsProbe) return opfsProbe;

  opfsProbe = new Promise<boolean>((resolve) => {
    if (!navigator.storage?.getDirectory || typeof Worker === 'undefined') {
      resolve(false);
      return;
    }
    let worker: Worker;
    try {
      worker = new Worker(new URL('../workers/opfs-writer.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      resolve(false);
      return;
    }
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 4000);
    worker.onmessage = (ev: MessageEvent<{ op: string; ok?: boolean }>) => {
      if (ev.data?.op === 'probe-result') finish(!!ev.data.ok);
    };
    worker.onerror = () => finish(false);
    worker.postMessage({ op: 'probe' });
  });

  return opfsProbe;
}

const KEY_SINK = 'linkit.saveToFolder';

/** Opt-in: write straight into a folder the user picks (desktop Chromium). */
export function prefersFolderSink(): boolean {
  try {
    return isBrowser && localStorage.getItem(KEY_SINK) === '1' && hasFSA();
  } catch {
    return false;
  }
}

export function setPrefersFolderSink(on: boolean) {
  try {
    localStorage.setItem(KEY_SINK, on ? '1' : '0');
  } catch {
    /* private mode */
  }
}

/**
 * OPFS is the default on every platform, even where the File System Access API
 * exists. Staging to origin-private storage and then handing the browser a
 * normal download is what people expect: the file lands in Downloads, with no
 * folder picker and no "this folder contains system files" refusal. The folder
 * sink avoids a second copy for very large transfers, so it stays available as
 * an explicit preference.
 */
export async function detectTier(): Promise<SinkTier> {
  if (prefersFolderSink()) return 'fsa';
  if (await hasOPFS()) return 'opfs';
  if (hasFSA()) return 'fsa';
  return 'none';
}

/**
 * True only when the platform positively reports a cellular connection.
 * Chromium on Android supports this; Safari and iOS do not implement the
 * Network Information API at all, so absence proves nothing.
 */
export function isCellular(): boolean {
  if (!isBrowser) return false;
  const c = (navigator as Navigator & { connection?: { type?: string } }).connection;
  return c?.type === 'cellular';
}

export function deviceKind(): 'phone' | 'tablet' | 'desktop' {
  if (!isBrowser) return 'desktop';
  const ua = navigator.userAgent;
  const touch = navigator.maxTouchPoints > 1;
  if (/iPad/.test(ua) || (touch && /Macintosh/.test(ua))) return 'tablet';
  if (/Android/.test(ua) && !/Mobile/.test(ua)) return 'tablet';
  if (/iPhone|iPod|Android|Mobile/i.test(ua)) return 'phone';
  return 'desktop';
}

export function browserName(): string {
  if (!isBrowser) return 'server';
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Browser';
}

export function osName(): string {
  if (!isBrowser) return '';
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return navigator.maxTouchPoints > 1 ? 'iPad' : 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Device';
}
