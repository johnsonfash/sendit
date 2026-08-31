'use client';

import { nameFor } from './names';
import { detectDevice, type Confidence, type DeviceProfile } from './device';

export interface PeerInfo {
  peerId: string;
  /** What the peer list shows. User-set name, else the detected model. */
  name: string;
  emoji: string;
  device: 'phone' | 'tablet' | 'desktop';
  os: string;
  browser: string;
  /** Detected hardware label, e.g. "Pixel 9 Pro". */
  model: string;
  modelConfidence: Confidence;
}

// Storage keys keep the original prefix deliberately. They are internal and
// never shown; renaming them would hand every existing device a fresh identity
// and lose the name its owner set.
const KEY_ID = 'linkit.peerId';
const KEY_NAME = 'linkit.name';
const KEY_EMOJI = 'linkit.emoji';

const DB_NAME = 'linkit';
const DB_STORE = 'identity';

function ls(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── IndexedDB mirror ────────────────────────────────────────────────────────
// Safari evicts script-writable storage after ~7 days without interaction, and
// a localStorage clear does not always take IndexedDB with it. Mirroring the id
// in both, plus requesting persistent storage, makes the device keep its
// identity across far more situations than localStorage alone.

function idb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      // Private-mode Safari can hang here rather than erroring.
      setTimeout(() => resolve(null), 700);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(key: string): Promise<string | null> {
  const db = await idb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DB_STORE, 'readonly');
      const req = tx.objectStore(DB_STORE).get(key);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key: string, value: string): Promise<void> {
  const db = await idb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Ask the browser to exempt our storage from eviction. Chrome and Safari decide
 * silently from engagement history — no prompt — so this is fire-and-forget.
 */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

// ─── Identity ────────────────────────────────────────────────────────────────
async function resolvePeerId(): Promise<string> {
  const store = ls();
  const local = store?.getItem(KEY_ID) ?? '';
  if (UUID_RE.test(local)) {
    void idbSet(KEY_ID, local); // keep the mirror warm
    return local;
  }
  const mirrored = await idbGet(KEY_ID);
  if (mirrored && UUID_RE.test(mirrored)) {
    store?.setItem(KEY_ID, mirrored); // localStorage was cleared; restore it
    return mirrored;
  }
  const fresh = crypto.randomUUID();
  store?.setItem(KEY_ID, fresh);
  void idbSet(KEY_ID, fresh);
  return fresh;
}

const EMOJI_BY_KIND: Record<DeviceProfile['kind'], string> = {
  phone: '📱',
  tablet: '📱',
  desktop: '💻',
};

export async function initIdentity(): Promise<{
  info: PeerInfo;
  profile: DeviceProfile;
  /** True when the user renamed this device by hand. */
  named: boolean;
}> {
  void requestPersistence();
  const [peerId, profile] = await Promise.all([resolvePeerId(), detectDevice()]);
  const store = ls();
  const savedName = store?.getItem(KEY_NAME) ?? '';
  const savedEmoji = store?.getItem(KEY_EMOJI) ?? '';

  // A detected model beats a random animal name; fall back to the animal only
  // when detection could not get past "some Android phone".
  const auto = nameFor(peerId);
  const detected = profile.confidence === 'guess' ? '' : profile.label;
  const name = savedName || detected || auto.name;

  return {
    info: {
      peerId,
      name,
      emoji: savedEmoji || EMOJI_BY_KIND[profile.kind],
      device: profile.kind,
      os: profile.osVersion ? `${profile.os} ${profile.osVersion}` : profile.os,
      browser: profile.browser,
      model: profile.label,
      modelConfidence: profile.confidence,
    },
    profile,
    named: !!savedName,
  };
}

export function saveName(name: string) {
  const trimmed = name.trim().slice(0, 32);
  if (trimmed) ls()?.setItem(KEY_NAME, trimmed);
  else ls()?.removeItem(KEY_NAME);
}

export function saveEmoji(emoji: string) {
  ls()?.setItem(KEY_EMOJI, emoji);
}

export const EMOJI_CHOICES = [
  '📱', '💻', '🖥️', '🦊', '🦉', '🦦', '🐢', '🐙',
  '🦅', '🐼', '🐧', '🦋', '🐳', '🦎', '🐝', '🐨',
] as const;
