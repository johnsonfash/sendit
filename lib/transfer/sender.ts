'use client';

import { TransferError } from './errors';
import {
  HIGH_WATER,
  LOW_WATER,
  READ_AHEAD,
  RECV_WINDOW,
  encodeFrame,
  type Manifest,
} from './protocol';
import type { ResumePoint } from '../sink/types';

export interface SenderOpts {
  data: RTCDataChannel;
  chunk: number;
  seq: number;
  files: File[];
  manifest: Manifest;
}

/**
 * Streams every file back-to-back down ONE data channel.
 *
 * Two independent brakes keep this fast without blowing anything up:
 *   • bufferedAmountLow  — never let the SCTP send buffer exceed HIGH_WATER,
 *     which also keeps us clear of Chrome's hard 16 MiB cap.
 *   • application window — never get more than RECV_WINDOW bytes ahead of what
 *     the receiver has actually written, so a slow disk can't force the
 *     receiver to buffer in RAM.
 *
 * Read-ahead keeps the disk busy while we are blocked on the network, which is
 * what stops many-small-files transfers from collapsing the way per-file HTTP
 * uploads do.
 */
export class Sender {
  sent = 0;
  private acked = 0;
  private cancelled = false;
  private windowWaiter: (() => void) | null = null;
  private drainWaiter: (() => void) | null = null;

  constructor(private opts: SenderOpts) {}

  /** Bytes the receiver has confirmed written — drives progress and the window. */
  noteAck(written: number) {
    this.acked = Math.max(this.acked, written);
    this.wakeWindow();
  }

  cancel() {
    this.cancelled = true;
    this.wakeWindow();
    this.wakeDrain();
  }

  get isCancelled() {
    return this.cancelled;
  }

  async run(start: ResumePoint = { index: 0, offset: 0 }): Promise<void> {
    const { data, chunk, files, manifest, seq } = this.opts;
    data.bufferedAmountLowThreshold = LOW_WATER;

    const onLow = () => this.wakeDrain();
    data.addEventListener('bufferedamountlow', onLow);

    try {
      for (let i = start.index; i < files.length; i++) {
        if (this.cancelled) return;
        const file = files[i]!;
        const entry = manifest[i]!;

        if (file.size !== entry.size) {
          throw new TransferError('changed', `"${entry.name}" changed while sending.`);
        }
        if (file.size === 0) continue; // nothing to frame; receiver commits it on accept

        let readAt = i === start.index ? start.offset : 0;
        let chunkIndex = Math.floor(readAt / chunk);
        const queue: Promise<ArrayBuffer>[] = [];

        const fill = () => {
          while (queue.length < READ_AHEAD && readAt < file.size) {
            const slice = file.slice(readAt, Math.min(readAt + chunk, file.size));
            queue.push(slice.arrayBuffer());
            readAt += chunk;
          }
        };
        fill();

        while (queue.length) {
          let buf: ArrayBuffer;
          try {
            buf = await queue.shift()!;
          } catch {
            throw new TransferError('unreadable', `"${entry.name}" could not be read.`);
          }
          fill(); // keep the disk working while we wait on the network

          await this.drain();
          await this.window();
          if (this.cancelled) return;

          try {
            data.send(encodeFrame(seq, i, chunkIndex++, buf));
          } catch (err) {
            if (data.readyState !== 'open') throw new TransferError('aborted');
            throw new TransferError('protocol', err instanceof Error ? err.message : undefined);
          }
          this.sent += buf.byteLength;
        }
      }
    } finally {
      data.removeEventListener('bufferedamountlow', onLow);
    }
  }

  // ── brakes ────────────────────────────────────────────────────────────────
  private drain(): Promise<void> {
    const { data } = this.opts;
    if (this.cancelled || data.bufferedAmount <= HIGH_WATER) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.drainWaiter = resolve;
    });
  }

  private window(): Promise<void> {
    if (this.cancelled || this.sent - this.acked <= RECV_WINDOW) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.windowWaiter = resolve;
    });
  }

  private wakeDrain() {
    const w = this.drainWaiter;
    if (!w) return;
    if (this.cancelled || this.opts.data.bufferedAmount <= HIGH_WATER) {
      this.drainWaiter = null;
      w();
    }
  }

  private wakeWindow() {
    const w = this.windowWaiter;
    if (!w) return;
    if (this.cancelled || this.sent - this.acked <= RECV_WINDOW) {
      this.windowWaiter = null;
      w();
    }
  }
}

/** Build the manifest for a picked file list, preserving any folder structure. */
export function buildManifest(files: File[]): Manifest {
  return files.map((f, index) => ({
    index,
    name: f.name,
    size: f.size,
    type: f.type || '',
    lastModified: f.lastModified || Date.now(),
    relPath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
  }));
}
