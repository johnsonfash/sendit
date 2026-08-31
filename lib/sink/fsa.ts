'use client';

import { Emitter } from '../signaling/types';
import { sanitizeName, sanitizePath, uniqueName, type Manifest } from '../transfer/protocol';
import type { ResumePoint, Sink, WrittenEvent } from './types';

interface PickerOptions {
  id?: string;
  mode?: 'read' | 'readwrite';
  startIn?: string;
}

type DirectoryPicker = (opts?: PickerOptions) => Promise<FileSystemDirectoryHandle>;

/**
 * Desktop Chrome/Edge: write each file straight into a folder the user picked.
 * Files land ready to use, with the original folder tree recreated — no zip and
 * no unzip step.
 */
export class FsaSink implements Sink {
  readonly tier = 'fsa' as const;

  private dir: FileSystemDirectoryHandle | null = null;
  private writers = new Map<number, Promise<FileSystemWritableFileStream>>();
  private chains = new Map<number, Promise<void>>();
  private names = new Map<number, string>();
  private written = new Emitter<WrittenEvent>();
  private errors = new Emitter<string>();
  private resume: ResumePoint | undefined;
  private outstanding = 0;

  get inFlight() {
    return this.outstanding;
  }

  /** Opens the directory picker. MUST be called synchronously from a click. */
  static async pickDirectory(): Promise<FileSystemDirectoryHandle> {
    const picker = (window as unknown as { showDirectoryPicker: DirectoryPicker })
      .showDirectoryPicker;
    return picker({ id: 'linkit', mode: 'readwrite', startIn: 'downloads' });
  }

  setDirectory(dir: FileSystemDirectoryHandle) {
    this.dir = dir;
  }

  async prepare(_transferId: string, manifest: Manifest, resume?: ResumePoint) {
    void _transferId;
    if (!this.dir) throw new Error('no directory chosen');
    this.resume = resume;

    // Resolve collision-free names up front so progress rows match what lands.
    const taken = new Set<string>();
    for (const f of manifest) {
      const segs = sanitizePath(f.relPath || f.name);
      const base = segs.length ? segs[segs.length - 1]! : sanitizeName(f.name);
      const dirKey = segs.slice(0, -1).join('/');
      this.names.set(f.index, [dirKey, uniqueName(`${dirKey}/${base}`, taken).split('/').pop()!]
        .filter(Boolean)
        .join('/'));
    }
  }

  private async writerFor(index: number): Promise<FileSystemWritableFileStream> {
    const existing = this.writers.get(index);
    if (existing) return existing;

    const created = (async () => {
      if (!this.dir) throw new Error('no directory chosen');
      const rel = this.names.get(index) ?? `${index}.bin`;
      const segs = rel.split('/').filter(Boolean);
      const file = segs.pop()!;
      let dir = this.dir;
      for (const seg of segs) dir = await dir.getDirectoryHandle(seg, { create: true });
      const fh = await dir.getFileHandle(file, { create: true });
      // keepExistingData matters only when resuming into a partial file.
      return fh.createWritable({ keepExistingData: !!this.resume });
    })();

    this.writers.set(index, created);
    return created;
  }

  write(index: number, offset: number, bytes: Uint8Array) {
    const copy = bytes.slice();
    this.outstanding++;
    const prev = this.chains.get(index) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const w = await this.writerFor(index);
        await w.write({ type: 'write', position: offset, data: copy });
        this.outstanding = Math.max(0, this.outstanding - 1);
        this.written.emit({ index, bytes: copy.byteLength });
      })
      .catch((err: unknown) => {
        this.outstanding = Math.max(0, this.outstanding - 1);
        this.errors.emit(err instanceof Error ? err.message : String(err));
      });
    this.chains.set(index, next);
  }

  onWritten(cb: (e: WrittenEvent) => void) {
    return this.written.on(cb);
  }

  onError(cb: (message: string) => void) {
    return this.errors.on(cb);
  }

  async close(index: number) {
    await this.chains.get(index);
    const w = await this.writers.get(index);
    if (!w) return;
    try {
      // close() is the commit: FSA writes to a swap file until this resolves.
      await w.close();
    } catch (err) {
      this.errors.emit(err instanceof Error ? err.message : String(err));
    }
    this.writers.delete(index);
    this.chains.delete(index);
  }

  async abort() {
    for (const [index, p] of this.writers) {
      try {
        const w = await p;
        await w.abort();
      } catch {
        /* already gone */
      }
      this.writers.delete(index);
    }
    this.chains.clear();
    this.outstanding = 0;
  }

  async file(): Promise<File | null> {
    return null; // already saved to the user's folder
  }

  dispose() {
    this.written.clear();
    this.errors.clear();
  }
}
