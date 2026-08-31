import type { Manifest } from '../transfer/protocol';

export interface WrittenEvent {
  index: number;
  bytes: number;
}

export interface ResumePoint {
  index: number;
  offset: number;
}

/**
 * Where received bytes go. Both implementations stream to disk; neither ever
 * accumulates a whole file in memory.
 */
export interface Sink {
  readonly tier: 'fsa' | 'opfs';
  /** Must be called from a user gesture on the FSA tier (it opens a picker). */
  prepare(transferId: string, manifest: Manifest, resume?: ResumePoint): Promise<void>;
  /** Non-blocking. Completion is reported through onWritten. */
  write(index: number, offset: number, bytes: Uint8Array): void;
  onWritten(cb: (e: WrittenEvent) => void): () => void;
  onError(cb: (message: string) => void): () => void;
  /** Flush and commit one finished file. */
  close(index: number): Promise<void>;
  /** Delete partial output and release handles. */
  abort(): Promise<void>;
  /** OPFS only — the staged file, for Save / Share / Zip. Null on the FSA tier. */
  file(index: number): Promise<File | null>;
  /** How many writes are still in flight, for receiver-side flow control. */
  readonly inFlight: number;
  dispose(): void;
}
