'use client';

/**
 * Best-effort device identification.
 *
 * There is no device ID on the web, but the ceiling is very different per
 * platform and we can do far better than "iPhone". Four layers, best first:
 *
 *   1. User-Agent Client Hints  → Android/Chromium give the REAL model string
 *                                 ("Pixel 9 Pro", "SM-S928B"). Exact.
 *   2. iOS screen metrics       → CSS viewport + DPR narrows to a small family;
 *                                 safe-area-inset-top splits Dynamic Island from
 *                                 notch; iOS major version prunes impossible
 *                                 models. Usually 1–3 candidates.
 *   3. GPU renderer             → Android exposes "Adreno (TM) 750" etc. iOS has
 *                                 returned a flat "Apple GPU" since iOS 12.2, and
 *                                 Safari 17+/macOS 14+ mask it entirely, so this
 *                                 is a supplement, never the primary signal.
 *   4. Platform fallback        → "MacBook", "Windows PC", "Android phone".
 *
 * Deliberately NOT used: hardwareConcurrency (WebKit clamps it to 2 on iOS) and
 * deviceMemory (Chromium-only, rounded to a power of two). Both are near-useless
 * for identification and are classic fingerprinting signals.
 */

export type Confidence = 'exact' | 'high' | 'family' | 'guess';

export interface DeviceProfile {
  /** Human label for the peer list, e.g. "Pixel 9 Pro" or "iPhone 15 Pro". */
  label: string;
  confidence: Confidence;
  kind: 'phone' | 'tablet' | 'desktop';
  os: string;
  osVersion: string;
  browser: string;
  gpu: string | null;
  /** Which layer produced `label` — shown in the debug panel. */
  source: 'ua-ch' | 'ios-metrics' | 'gpu' | 'platform';
  /** All models that match, when we cannot narrow to one. */
  candidates: string[];
}

// ─── Layer 1: User-Agent Client Hints ────────────────────────────────────────
interface UADataValues {
  model?: string;
  platform?: string;
  platformVersion?: string;
  formFactors?: string[];
  fullVersionList?: { brand: string; version: string }[];
}

interface NavigatorUAData {
  mobile: boolean;
  platform: string;
  brands: { brand: string; version: string }[];
  getHighEntropyValues(hints: string[]): Promise<UADataValues>;
}

function uaData(): NavigatorUAData | null {
  const n = navigator as Navigator & { userAgentData?: NavigatorUAData };
  return n.userAgentData ?? null;
}

async function highEntropy(): Promise<UADataValues | null> {
  const ua = uaData();
  if (!ua) return null;
  try {
    return await ua.getHighEntropyValues([
      'model',
      'platform',
      'platformVersion',
      'formFactors',
      'fullVersionList',
    ]);
  } catch {
    return null;
  }
}

/**
 * Turn a raw Android model code into something a human recognises.
 * Google, OnePlus, Xiaomi and Motorola already report friendly names; Samsung
 * reports SM-* codes, so those get a lookup with a graceful fallback.
 */
const SAMSUNG: Record<string, string> = {
  // S series
  'SM-S938': 'Galaxy S25 Ultra', 'SM-S936': 'Galaxy S25+', 'SM-S931': 'Galaxy S25',
  'SM-S928': 'Galaxy S24 Ultra', 'SM-S926': 'Galaxy S24+', 'SM-S921': 'Galaxy S24',
  'SM-S918': 'Galaxy S23 Ultra', 'SM-S916': 'Galaxy S23+', 'SM-S911': 'Galaxy S23',
  'SM-S908': 'Galaxy S22 Ultra', 'SM-S906': 'Galaxy S22+', 'SM-S901': 'Galaxy S22',
  // Z series
  'SM-F956': 'Galaxy Z Fold6', 'SM-F741': 'Galaxy Z Flip6',
  'SM-F946': 'Galaxy Z Fold5', 'SM-F731': 'Galaxy Z Flip5',
  // A series
  'SM-A556': 'Galaxy A55', 'SM-A546': 'Galaxy A54', 'SM-A536': 'Galaxy A53',
  'SM-A356': 'Galaxy A35', 'SM-A256': 'Galaxy A25', 'SM-A156': 'Galaxy A15',
  // Tab
  'SM-X916': 'Galaxy Tab S10 Ultra', 'SM-X816': 'Galaxy Tab S9+', 'SM-X710': 'Galaxy Tab S9',
};

export function prettifyAndroidModel(model: string): string {
  const m = model.trim();
  if (!m) return '';
  if (/^SM-/i.test(m)) {
    const prefix = m.slice(0, 7).toUpperCase();
    if (SAMSUNG[prefix]) return SAMSUNG[prefix]!;
    return `Galaxy (${m})`;
  }
  // Xiaomi/Redmi/Poco often report e.g. "23127PN0CG" — unhelpful, keep raw.
  if (/^[0-9]{5,}/.test(m)) return m;
  return m;
}

// ─── Layer 2: iOS screen metrics ─────────────────────────────────────────────
/**
 * key: `${shortSide}x${longSide}@${dpr}` in CSS pixels, portrait-normalised.
 *
 * Several models share exact screen metrics, so each entry carries a truthful
 * `family` label as well as the candidate list. We only claim a specific model
 * once the other signals have narrowed the list to one — a correct-but-vague
 * "iPhone 12-14" is better than a confident, wrong "iPhone 14".
 */
interface ScreenEntry {
  family: string;
  models: string[];
}

const IOS_SCREENS: Record<string, ScreenEntry> = {
  // iPhone - older
  '320x480@2': { family: 'iPhone 4s', models: ['iPhone 4s'] },
  '320x568@2': { family: 'iPhone SE', models: ['iPhone SE (1st gen)', 'iPhone 5s'] },
  '375x667@2': {
    family: 'iPhone SE / 8',
    models: ['iPhone SE (2nd/3rd gen)', 'iPhone 8', 'iPhone 7', 'iPhone 6s'],
  },
  '414x736@3': { family: 'iPhone 8 Plus', models: ['iPhone 8 Plus', 'iPhone 7 Plus'] },
  // iPhone - notch era
  '375x812@3': { family: 'iPhone X / 11 Pro', models: ['iPhone 11 Pro', 'iPhone XS', 'iPhone X'] },
  '414x896@2': { family: 'iPhone XR / 11', models: ['iPhone 11', 'iPhone XR'] },
  '414x896@3': {
    family: 'iPhone XS / 11 Pro Max',
    models: ['iPhone 11 Pro Max', 'iPhone XS Max'],
  },
  '360x780@3': { family: 'iPhone mini', models: ['iPhone 13 mini', 'iPhone 12 mini'] },
  '390x844@3': {
    family: 'iPhone 12-14',
    models: ['iPhone 14', 'iPhone 13', 'iPhone 13 Pro', 'iPhone 12', 'iPhone 12 Pro'],
  },
  '428x926@3': {
    family: 'iPhone 12-14 Max',
    models: ['iPhone 14 Plus', 'iPhone 13 Pro Max', 'iPhone 12 Pro Max'],
  },
  // iPhone - Dynamic Island era
  '393x852@3': {
    family: 'iPhone 14 Pro / 15 / 16',
    models: ['iPhone 16', 'iPhone 15', 'iPhone 15 Pro', 'iPhone 14 Pro'],
  },
  '430x932@3': {
    family: 'iPhone 15 / 16 Plus',
    models: ['iPhone 16 Plus', 'iPhone 15 Plus', 'iPhone 15 Pro Max', 'iPhone 14 Pro Max'],
  },
  '402x874@3': { family: 'iPhone 16 Pro / 17', models: ['iPhone 17', 'iPhone 16 Pro'] },
  '440x956@3': {
    family: 'iPhone 16/17 Pro Max',
    models: ['iPhone 17 Pro Max', 'iPhone 16 Pro Max'],
  },
  '396x868@3': { family: 'iPhone 17 Pro / Air', models: ['iPhone 17 Pro', 'iPhone Air'] },
  // iPad
  '768x1024@2': {
    family: 'iPad',
    models: ['iPad (9th gen)', 'iPad Pro 9.7"', 'iPad Air 2'],
  },
  '810x1080@2': { family: 'iPad', models: ['iPad (10th gen)', 'iPad (8th gen)'] },
  '820x1180@2': { family: 'iPad Air', models: ['iPad Air (4th/5th gen)'] },
  '834x1194@2': { family: 'iPad Pro 11"', models: ['iPad Pro 11"'] },
  '834x1112@2': { family: 'iPad Pro 10.5"', models: ['iPad Air (3rd gen)', 'iPad Pro 10.5"'] },
  '1024x1366@2': { family: 'iPad Pro 12.9"', models: ['iPad Pro 12.9"'] },
  '744x1133@2': { family: 'iPad mini', models: ['iPad mini (6th gen)'] },
};

/** Reads env(safe-area-inset-top) in px. Needs viewport-fit=cover in the meta tag. */
export function safeAreaTop(): number {
  try {
    const probe = document.createElement('div');
    probe.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;padding-top:env(safe-area-inset-top,0px);';
    document.documentElement.appendChild(probe);
    const px = parseFloat(getComputedStyle(probe).paddingTop) || 0;
    probe.remove();
    return Math.round(px);
  } catch {
    return 0;
  }
}

export function iosVersion(): { major: number; minor: number } | null {
  const m = /(?:iPhone )?OS (\d+)[_.](\d+)/.exec(navigator.userAgent);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

/** Dynamic Island ≈ 59px, notch ≈ 44–50px, Touch ID ≈ 20px (portrait). */
type TopStyle = 'island' | 'notch' | 'button' | 'unknown';

function topStyle(inset: number): TopStyle {
  if (inset === 0) return 'unknown'; // landscape, or standalone chrome hiding it
  if (inset >= 55) return 'island';
  if (inset >= 40) return 'notch';
  return 'button';
}

const ISLAND_MODELS = /iPhone (1[4-9]|Air)/;
const ISLAND_EXCEPT = /iPhone 14 (Plus)?$|iPhone 14$/; // 14 / 14 Plus kept the notch

function narrowByTopStyle(candidates: string[], style: TopStyle): string[] {
  if (style === 'unknown' || candidates.length < 2) return candidates;
  if (style === 'island') {
    const hit = candidates.filter((c) => ISLAND_MODELS.test(c) && !ISLAND_EXCEPT.test(c));
    return hit.length ? hit : candidates;
  }
  if (style === 'notch') {
    const hit = candidates.filter((c) => !ISLAND_MODELS.test(c) || ISLAND_EXCEPT.test(c));
    return hit.length ? hit : candidates;
  }
  return candidates;
}

/** An iPhone cannot run an iOS newer than itself: prune models released later. */
const MODEL_MIN_IOS: Record<string, number> = {
  'iPhone 17': 26, 'iPhone 17 Pro': 26, 'iPhone 17 Pro Max': 26, 'iPhone Air': 26,
  'iPhone 16': 18, 'iPhone 16 Plus': 18, 'iPhone 16 Pro': 18, 'iPhone 16 Pro Max': 18,
  'iPhone 15': 17, 'iPhone 15 Plus': 17, 'iPhone 15 Pro': 17, 'iPhone 15 Pro Max': 17,
  'iPhone 14': 16, 'iPhone 14 Plus': 16, 'iPhone 14 Pro': 16, 'iPhone 14 Pro Max': 16,
};

function narrowByIosVersion(candidates: string[], major: number | null): string[] {
  if (!major || candidates.length < 2) return candidates;
  const hit = candidates.filter((c) => (MODEL_MIN_IOS[c] ?? 0) <= major);
  return hit.length ? hit : candidates;
}

export function detectApple(): {
  family: string;
  candidates: string[];
  kind: 'phone' | 'tablet';
} | null {
  const w = Math.min(screen.width, screen.height);
  const h = Math.max(screen.width, screen.height);
  const dpr = Math.round(window.devicePixelRatio);
  const hit = IOS_SCREENS[`${w}x${h}@${dpr}`];
  if (!hit) return null;

  const kind = hit.models[0]!.startsWith('iPad') ? 'tablet' : 'phone';
  let candidates = hit.models;
  if (kind === 'phone') {
    candidates = narrowByTopStyle(candidates, topStyle(safeAreaTop()));
    candidates = narrowByIosVersion(candidates, iosVersion()?.major ?? null);
  }
  return { family: hit.family, candidates, kind };
}

// ─── Layer 3: GPU renderer ───────────────────────────────────────────────────
let gpuCache: string | null | undefined;

export function gpuRenderer(): string | null {
  if (gpuCache !== undefined) return gpuCache;
  gpuCache = null;
  try {
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl') as WebGLRenderingContext | null) ??
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) {
        const r = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        if (typeof r === 'string' && r) gpuCache = r;
      }
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    /* blocked by privacy settings */
  }
  return gpuCache;
}

/** Apple Silicon Macs report e.g. "Apple M3 Pro" — a real model signal. */
function appleSiliconFromGpu(gpu: string | null): string | null {
  if (!gpu) return null;
  const m = /Apple (M\d(?:\s?(?:Pro|Max|Ultra))?)/i.exec(gpu);
  return m ? m[1]!.replace(/\s+/g, ' ') : null;
}

// ─── OS / browser naming ─────────────────────────────────────────────────────
function majorVersion(v: string | undefined): string {
  const m = /(\d+)/.exec(v ?? '');
  return m ? m[1]! : '';
}

function windowsName(platformVersion: string | undefined): string {
  // UA-CH maps Windows 11 to platformVersion major >= 13.
  const major = Number((platformVersion ?? '0').split('.')[0]);
  if (!major) return 'Windows';
  return major >= 13 ? 'Windows 11' : 'Windows 10';
}

export function browserName(): string {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/Firefox\/|FxiOS/.test(ua)) return 'Firefox';
  if (/CriOS/.test(ua)) return 'Chrome';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Browser';
}

const isAppleTouch = () => {
  const p = uaData()?.platform;
  if (p === 'iOS' || p === 'iPadOS') return true;
  return (
    /iPhone|iPod|iPad/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  );
};

// ─── The detector ────────────────────────────────────────────────────────────
export async function detectDevice(): Promise<DeviceProfile> {
  const browser = browserName();
  const gpu = gpuRenderer();

  // ── 1. Client Hints: the only path to an exact model string.
  const he = await highEntropy();
  const ua = uaData();
  if (he) {
    const platform = he.platform ?? ua?.platform ?? '';
    const model = prettifyAndroidModel(he.model ?? '');
    const form = he.formFactors ?? [];
    const kind: DeviceProfile['kind'] = form.includes('Tablet')
      ? 'tablet'
      : form.includes('Mobile') || ua?.mobile
        ? 'phone'
        : 'desktop';

    if (platform === 'Android' && model) {
      return {
        label: model,
        confidence: 'exact',
        kind,
        os: 'Android',
        osVersion: majorVersion(he.platformVersion),
        browser,
        gpu,
        source: 'ua-ch',
        candidates: [model],
      };
    }

    if (platform === 'Windows') {
      return {
        label: 'Windows PC',
        confidence: 'family',
        kind: 'desktop',
        os: windowsName(he.platformVersion),
        osVersion: majorVersion(he.platformVersion),
        browser,
        gpu,
        source: 'ua-ch',
        candidates: ['Windows PC'],
      };
    }

    // iOS/iPadOS: hand off to the metrics path below, which can actually
    // name the model. Returning here would produce a useless "iOS PC".
    if (platform !== 'iOS' && platform !== 'iPadOS') {
    if (platform === 'macOS') {
      const chip = appleSiliconFromGpu(gpu);
      return {
        label: chip ? `Mac (${chip})` : 'Mac',
        confidence: chip ? 'high' : 'family',
        kind: 'desktop',
        os: 'macOS',
        osVersion: majorVersion(he.platformVersion),
        browser,
        gpu,
        source: chip ? 'gpu' : 'ua-ch',
        candidates: [chip ? `Mac (${chip})` : 'Mac'],
      };
    }

    // Chrome OS, Linux and anything else that is genuinely a computer.
    if (platform && kind === 'desktop') {
      const label = platform === 'Chrome OS' ? 'Chromebook' : `${platform} PC`;
      return {
        label,
        confidence: 'family',
        kind: 'desktop',
        os: platform,
        osVersion: majorVersion(he.platformVersion),
        browser,
        gpu,
        source: 'ua-ch',
        candidates: [label],
      };
    }
    }
  }

  // ── 2. Apple: no Client Hints, so use screen metrics.
  if (isAppleTouch()) {
    const apple = detectApple();
    const v = iosVersion();
    const osVersion = v ? String(v.major) : '';
    if (apple) {
      const exact = apple.candidates.length === 1;
      return {
        // Only name a specific model when the signals actually pinned it down.
        label: exact ? apple.candidates[0]! : apple.family,
        confidence: exact ? 'high' : 'family',
        kind: apple.kind,
        os: apple.kind === 'tablet' ? 'iPadOS' : 'iOS',
        osVersion,
        browser,
        gpu,
        source: 'ios-metrics',
        candidates: apple.candidates,
      };
    }
    const fallback = /iPad/.test(navigator.userAgent) || navigator.maxTouchPoints > 1 ? 'iPad' : 'iPhone';
    return {
      label: fallback,
      confidence: 'guess',
      kind: fallback === 'iPad' ? 'tablet' : 'phone',
      os: fallback === 'iPad' ? 'iPadOS' : 'iOS',
      osVersion,
      browser,
      gpu,
      source: 'platform',
      candidates: [fallback],
    };
  }

  // ── 3. Everything else (Firefox, older Safari on Mac, privacy browsers).
  const uaStr = navigator.userAgent;
  const chip = appleSiliconFromGpu(gpu);
  if (/Macintosh/.test(uaStr)) {
    return {
      label: chip ? `Mac (${chip})` : 'Mac',
      confidence: chip ? 'high' : 'guess',
      kind: 'desktop',
      os: 'macOS',
      osVersion: '',
      browser,
      gpu,
      source: chip ? 'gpu' : 'platform',
      candidates: [chip ? `Mac (${chip})` : 'Mac'],
    };
  }
  if (/Android/.test(uaStr)) {
    const tablet = !/Mobile/.test(uaStr);
    return {
      label: tablet ? 'Android tablet' : 'Android phone',
      confidence: 'guess',
      kind: tablet ? 'tablet' : 'phone',
      os: 'Android',
      osVersion: /Android (\d+)/.exec(uaStr)?.[1] ?? '',
      browser,
      gpu,
      source: 'platform',
      candidates: [tablet ? 'Android tablet' : 'Android phone'],
    };
  }
  if (/Windows/.test(uaStr)) {
    return {
      label: 'Windows PC', confidence: 'guess', kind: 'desktop', os: 'Windows',
      osVersion: '', browser, gpu, source: 'platform', candidates: ['Windows PC'],
    };
  }
  return {
    label: 'Computer', confidence: 'guess', kind: 'desktop', os: 'Linux',
    osVersion: '', browser, gpu, source: 'platform', candidates: ['Computer'],
  };
}

/** Short label for the peer list: "iPhone 15 Pro" / "Pixel 9 · Chrome". */
export function shortLabel(p: DeviceProfile): string {
  if (p.confidence === 'exact' || p.confidence === 'high') return p.label;
  if (p.candidates.length > 1) return `${p.label}`;
  return p.label;
}

/** Longer form for the debug panel, showing how sure we are. */
export function describeConfidence(p: DeviceProfile): string {
  switch (p.confidence) {
    case 'exact':
      return 'exact model (Client Hints)';
    case 'high':
      return 'narrowed to one model';
    case 'family':
      return p.candidates.length > 1 ? `one of ${p.candidates.length}: ${p.candidates.join(', ')}` : 'device family';
    default:
      return 'platform only';
  }
}
