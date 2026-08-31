'use client';

import { TransferError } from './errors';
import { PROGRESS_MS, type Frame, type Manifest } from './protocol';
import type { ResumePoint, Sink } from '../sink/types';

export interface ReceiverOpts {
  sink: Sink;
  manifest: Manifest;
  chunk: number;
  seq: number;
  sendProgress: (written: number, index: number, offset: number) => void;
  onFileDone: (index: number) => void;
  onComplete: () => void;
  onError: (err: TransferError) => void;
}

/**
 * Consumes the incoming frame stream and pushes it at the sink.
 *
 * The receiver is the source of truth for progress: `bufferedAmount` on the
 * sender says only what has left JS, not what has landed on disk, so every
 * number the UI shows on both ends comes from bytes this class has seen
 * acknowledged by the sink.
 */
export class Receiver {
  written = 0;
  readonly perFile: number[];

  private done = new Set<number>();
  private closing = new Set<number>();
  private lastProgressAt = 0;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private offWritten: () => void;
  private offError: () => void;
  private cancelled = false;

  constructor(private opts: ReceiverOpts) {
    this.perFile = new Array<number>(opts.manifest.length).fill(0);

    this.offWritten = opts.sink.onWritten(({ index, bytes }) => {
      if (this.cancelled) return;
      this.written += bytes;
      this.perFile[index] = (this.perFile[index] ?? 0) + bytes;
      this.maybeFinish(index);
      this.scheduleProgress(index);
    });

    this.offError = opts.sink.onError((message) => {
      if (this.cancelled) return;
      this.opts.onError(new TransferError('sink', message));
    });
  }

  /** Seed progress when resuming a partially received transfer. */
  seed(resume: ResumePoint, priorBytes: number[]) {
    for (let i = 0; i < priorBytes.length; i++) {
      this.perFile[i] = priorBytes[i] ?? 0;
      this.written += this.perFile[i]!;
      if (this.perFile[i]! >= (this.opts.manifest[i]?.size ?? 0)) this.done.add(i);
    }
    void resume;
  }

  /** Commit any zero-byte files, which never produce a frame. */
  async start() {
    for (const entry of this.opts.manifest) {
      if (entry.size !== 0 || this.done.has(entry.index)) continue;
      this.opts.sink.write(entry.index, 0, new Uint8Array(0));
      await this.opts.sink.close(entry.index);
      this.done.add(entry.index);
      this.opts.onFileDone(entry.index);
    }
    this.checkComplete();
  }

  handleFrame(frame: Frame) {
    if (this.cancelled) return;
    if (frame.seq !== this.opts.seq) return; // stale frame from a cancelled transfer

    const entry = this.opts.manifest[frame.fileIndex];
    if (!entry) {
      this.opts.onError(new TransferError('protocol', 'Frame for an unknown file.'));
      return;
    }
    const offset = frame.chunkIndex * this.opts.chunk;
    if (offset + frame.payload.byteLength > entry.size) {
      this.opts.onError(new TransferError('protocol', `Overlong data for "${entry.name}".`));
      return;
    }
    this.opts.sink.write(frame.fileIndex, offset, frame.payload);
  }

  private maybeFinish(index: number) {
    const size = this.opts.manifest[index]?.size ?? 0;
    if (this.done.has(index) || this.closing.has(index)) return;
    if ((this.perFile[index] ?? 0) < size) return;

    this.closing.add(index);
    void this.opts.sink
      .close(index)
      .then(() => {
        this.closing.delete(index);
        this.done.add(index);
        this.opts.onFileDone(index);
        this.checkComplete();
      })
      .catch((err: unknown) => {
        this.closing.delete(index);
        this.opts.onError(
          new TransferError('sink', err instanceof Error ? err.message : String(err)),
        );
      });
  }

  private checkComplete() {
    if (this.cancelled) return;
    if (this.done.size !== this.opts.manifest.length) return;
    this.flushProgress(this.opts.manifest.length - 1);
    this.opts.onComplete();
  }

  private scheduleProgress(index: number) {
    const now = performance.now();
    if (now - this.lastProgressAt >= PROGRESS_MS) {
      this.flushProgress(index);
      return;
    }
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(
      () => {
        this.progressTimer = null;
        this.flushProgress(index);
      },
      PROGRESS_MS - (now - this.lastProgressAt),
    );
  }

  private flushProgress(index: number) {
    this.lastProgressAt = performance.now();
    this.opts.sendProgress(this.written, index, this.perFile[index] ?? 0);
  }

  /** First file that still needs bytes, for a resume request. */
  resumePoint(): ResumePoint {
    for (const entry of this.opts.manifest) {
      const got = this.perFile[entry.index] ?? 0;
      if (got < entry.size) {
        // Rewind to a chunk boundary: partial chunks are never acknowledged.
        const aligned = Math.floor(got / this.opts.chunk) * this.opts.chunk;
        return { index: entry.index, offset: aligned };
      }
    }
    return { index: this.opts.manifest.length, offset: 0 };
  }

  cancel() {
    this.cancelled = true;
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = null;
    this.dispose();
  }

  dispose() {
    this.offWritten();
    this.offError();
  }
}
