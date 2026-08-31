import { z } from 'zod';

// ─── Fixed tuning constants (PLAN §10.1). Change only with a benchmark row. ───
export const CHUNK_MIN = 16 * 1024;
export const CHUNK_MAX = 256 * 1024;
export const HIGH_WATER = 4 * 1024 * 1024;
export const LOW_WATER = 1 * 1024 * 1024;
export const READ_AHEAD = 4;
export const RECV_WINDOW = 32 * 1024 * 1024;
export const PROGRESS_MS = 250;
export const FRAME_HDR = 12;
export const MAX_NAME = 255;
export const PROTO = 1;

/** Chunk size for a connection, from the negotiated SCTP max message size. */
export function chunkFor(maxMessageSize: number): number {
  const usable = (maxMessageSize || CHUNK_MIN) - FRAME_HDR - 64;
  const clamped = Math.max(CHUNK_MIN, Math.min(CHUNK_MAX, usable));
  // round down to a whole number of 16 KiB blocks
  return Math.max(CHUNK_MIN, Math.floor(clamped / CHUNK_MIN) * CHUNK_MIN);
}

// ─── Manifest ────────────────────────────────────────────────────────────────
export const ManifestEntry = z.object({
  index: z.number().int().nonnegative(),
  name: z.string().min(1).max(MAX_NAME),
  size: z.number().int().nonnegative(),
  type: z.string().max(255),
  lastModified: z.number().int().nonnegative(),
  relPath: z.string().max(1024),
});
export type ManifestEntry = z.infer<typeof ManifestEntry>;
export type Manifest = ManifestEntry[];

// ─── Control channel messages ────────────────────────────────────────────────
const PeerInfoSchema = z.object({
  peerId: z.string(),
  name: z.string().max(64),
  emoji: z.string().max(8),
  device: z.enum(['phone', 'tablet', 'desktop']),
  os: z.string().max(32),
  browser: z.string().max(32),
  model: z.string().max(64),
  modelConfidence: z.enum(['exact', 'high', 'family', 'guess']),
});

export const Ctrl = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    peer: PeerInfoSchema,
    maxMessageSize: z.number().int().nonnegative(),
    sink: z.enum(['fsa', 'opfs', 'none']),
    proto: z.number().int(),
  }),
  z.object({
    t: z.literal('offer'),
    transferId: z.string(),
    seq: z.number().int().min(0).max(65535),
    files: z.array(ManifestEntry).max(20000),
    totalBytes: z.number().int().nonnegative(),
    chunk: z.number().int().positive(),
  }),
  z.object({
    t: z.literal('accept'),
    transferId: z.string(),
    resume: z
      .object({ index: z.number().int().nonnegative(), offset: z.number().int().nonnegative() })
      .optional(),
  }),
  z.object({
    t: z.literal('decline'),
    transferId: z.string(),
    reason: z.enum(['user', 'storage', 'busy', 'unsupported']),
  }),
  z.object({
    t: z.literal('progress'),
    transferId: z.string(),
    written: z.number().int().nonnegative(),
    index: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
  }),
  z.object({ t: z.literal('done'), transferId: z.string() }),
  z.object({ t: z.literal('complete'), transferId: z.string() }),
  z.object({
    t: z.literal('cancel'),
    transferId: z.string(),
    by: z.enum(['sender', 'receiver']),
    reason: z.string().max(200).optional(),
  }),
  z.object({
    t: z.literal('resume'),
    transferId: z.string(),
    index: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
  }),
  z.object({
    t: z.literal('error'),
    transferId: z.string().optional(),
    code: z.string().max(40),
    message: z.string().max(300),
  }),
]);
export type Ctrl = z.infer<typeof Ctrl>;

// ─── Binary data frame ───────────────────────────────────────────────────────
// u16 seq | u16 reserved | u32 fileIndex | u32 chunkIndex | payload
export function encodeFrame(
  seq: number,
  fileIndex: number,
  chunkIndex: number,
  payload: ArrayBuffer | Uint8Array,
): Uint8Array<ArrayBuffer> {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const ab = new ArrayBuffer(FRAME_HDR + body.byteLength);
  const out = new Uint8Array(ab);
  const dv = new DataView(ab);
  dv.setUint16(0, seq & 0xffff);
  dv.setUint16(2, 0);
  dv.setUint32(4, fileIndex);
  dv.setUint32(8, chunkIndex);
  out.set(body, FRAME_HDR);
  return out;
}

export interface Frame {
  seq: number;
  fileIndex: number;
  chunkIndex: number;
  payload: Uint8Array;
}

export function decodeFrame(buf: ArrayBuffer): Frame | null {
  if (buf.byteLength < FRAME_HDR) return null;
  const dv = new DataView(buf);
  return {
    seq: dv.getUint16(0),
    fileIndex: dv.getUint32(4),
    chunkIndex: dv.getUint32(8),
    payload: new Uint8Array(buf, FRAME_HDR),
  };
}

// ─── Name sanitising (PLAN §14) ──────────────────────────────────────────────
// Strip control chars, path separators, and characters illegal on Windows/macOS.
const BAD = /[\u0000-\u001f\u007f<>:"|?*\\\/]/g;

export function sanitizeName(raw: string): string {
  let n = raw.replace(BAD, '_').trim();
  n = n.replace(/^\.+/, '_');
  if (!n || n === '.' || n === '..') n = 'file';
  if (n.length <= MAX_NAME) return n;
  const dot = n.lastIndexOf('.');
  const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : '';
  return n.slice(0, MAX_NAME - ext.length) + ext;
}

/** Sanitise a relative path, dropping any traversal segments. */
export function sanitizePath(raw: string): string[] {
  return raw
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .map(sanitizeName);
}

export function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) {
    taken.add(name);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 10000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  taken.add(fallback);
  return fallback;
}

// ─── Formatting helpers ──────────────────────────────────────────────────────
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m < 60) return `${m}:${String(s).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
