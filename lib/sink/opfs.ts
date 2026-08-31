'use client';

import { Emitter } from '../signaling/types';
import { sanitizeName, uniqueName, type Manifest } from '../transfer/protocol';
import type { ResumePoint, Sink, WrittenEvent } from './types';

const INBOX = 'inbox';
// Unchanged by the rename on purpose: see lib/identity.ts. A new prefix would
// orphan files already staged on disk, leaving them unlisted but still stored.
const KEY_PREFIX = 'linkit.inbox.';

export interface StagedTransfer {
  transferId: string;
  at: number;
  files: { index: number; name: string; type: string; size: number }[];
}

/** Remember what was received so the list survives a reload. */
export function rememberTransfer(t: StagedTransfer) {
  try {
    localStorage.setItem(KEY_PREFIX + t.transferId, JSON.stringify(t));
  } catch {
    /* quota or private mode */
  }
}

export function listStagedTransfers(): StagedTransfer[] {
  const out: StagedTransfer[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(KEY_PREFIX)) continue;
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        out.push(JSON.parse(raw) as StagedTransfer);
      } catch {
        /* ignore corrupt entry */
      }
    }
  } catch {
    /* private mode */
  }
  return out.sort((a, b) => b.at - a.at);
}

export function forgetTransfer(transferId: string) {
  try {
    localStorage.removeItem(KEY_PREFIX + transferId);
  } catch {
    /* ignore */
  }
}

export async function deleteStaged(transferId: string) {
  forgetTransfer(transferId);
  try {
    const root = await navigator.storage.getDirectory();
    const inbox = await root.getDirectoryHandle(INBOX, { create: false });
    await inbox.removeEntry(transferId, { recursive: true });
  } catch {
    /* already gone */
  }
}

/** Read one staged file back out as a disk-backed File (no copy into RAM). */
export async function stagedFile(
  transferId: string,
  index: number,
  name: string,
  type: string,
): Promise<File | null> {
  try {
    const root = await navigator.storage.getDirectory();
    const inbox = await root.getDirectoryHandle(INBOX, { create: false });
    const dir = await inbox.getDirectoryHandle(transferId, { create: false });
    const fh = await dir.getFileHandle(`${index}.bin`, { create: false });
    const blob = await fh.getFile();
    return new File([blob], name, { type: type || 'application/octet-stream' });
  } catch {
    return null;
  }
}

type WorkerOut =
  | { op: 'ready' }
  | { op: 'written'; index: number; bytes: number }
  | { op: 'closed'; index: number }
  | { op: 'aborted' }
  | { op: 'error'; index?: number; message: string };

export class OpfsSink implements Sink {
  readonly tier = 'opfs' as const;

  private worker: Worker;
  private written = new Emitter<WrittenEvent>();
  private errors = new Emitter<string>();
  private ready: Promise<void>;
  private readyResolve!: () => void;
  private closers = new Map<number, () => void>();
  private transferId = '';
  private manifest: Manifest = [];
  private outstanding = 0;

  constructor() {
    this.worker = new Worker(new URL('../../workers/opfs-writer.ts', import.meta.url), {
      type: 'module',
    });
    this.ready = new Promise<void>((res) => {
      this.readyResolve = res;
    });
    this.worker.onmessage = (ev: MessageEvent<WorkerOut>) => {
      const m = ev.data;
      if (m.op === 'ready') this.readyResolve();
      else if (m.op === 'written') {
        this.outstanding = Math.max(0, this.outstanding - 1);
        this.written.emit({ index: m.index, bytes: m.bytes });
      } else if (m.op === 'closed') this.closers.get(m.index)?.();
      else if (m.op === 'error') {
        this.outstanding = Math.max(0, this.outstanding - 1);
        this.errors.emit(m.message);
      }
    };
    this.worker.onerror = (e) => this.errors.emit(e.message || 'worker failed');
  }

  get inFlight() {
    return this.outstanding;
  }

  async prepare(transferId: string, manifest: Manifest, _resume?: ResumePoint) {
    void _resume; // offsets are absolute, so resuming needs no special setup
    this.transferId = transferId;
    this.manifest = manifest;
    this.ready = new Promise<void>((res) => {
      this.readyResolve = res;
    });
    this.worker.postMessage({ op: 'prepare', transferId, count: manifest.length });
    await this.ready;

    const taken = new Set<string>();
    rememberTransfer({
      transferId,
      at: Date.now(),
      files: manifest.map((f) => ({
        index: f.index,
        name: uniqueName(sanitizeName(f.name), taken),
        type: f.type,
        size: f.size,
      })),
    });
  }

  write(index: number, offset: number, bytes: Uint8Array) {
    this.outstanding++;
    // Transfer the frame's own buffer rather than copying it. Nothing reads the
    // frame after this, and skipping a memcpy per chunk matters on a phone,
    // where the receiver is usually the slowest part of the path.
    const buf = bytes.buffer as ArrayBuffer;
    this.worker.postMessage(
      { op: 'write', index, offset, buf, start: bytes.byteOffset, len: bytes.byteLength },
      [buf],
    );
  }

  onWritten(cb: (e: WrittenEvent) => void) {
    return this.written.on(cb);
  }

  onError(cb: (message: string) => void) {
    return this.errors.on(cb);
  }

  close(index: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.closers.set(index, () => {
        this.closers.delete(index);
        resolve();
      });
      this.worker.postMessage({ op: 'close', index });
      // Never hang the transfer on a lost worker message.
      setTimeout(resolve, 10000);
    });
  }

  async abort() {
    this.worker.postMessage({ op: 'abort', transferId: this.transferId });
    await deleteStaged(this.transferId);
    this.outstanding = 0;
  }

  async file(index: number): Promise<File | null> {
    const entry = this.manifest.find((f) => f.index === index);
    if (!entry) return null;
    return stagedFile(this.transferId, index, sanitizeName(entry.name), entry.type);
  }

  dispose() {
    this.written.clear();
    this.errors.clear();
    this.worker.terminate();
  }
}
