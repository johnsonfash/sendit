/// <reference lib="webworker" />
/**
 * OPFS writer worker.
 *
 * Receives raw chunks and writes them straight to disk with synchronous access
 * handles, so nothing large is ever held in JS memory. This is what lets an
 * iPhone receive a 20 GB transfer without Safari killing the tab — staging goes
 * to disk, not to RAM.
 */

type In =
  | { op: 'probe' }
  | { op: 'prepare'; transferId: string; count: number; resumeIndex?: number }
  | { op: 'write'; index: number; offset: number; buf: ArrayBuffer; start: number; len: number }
  | { op: 'close'; index: number }
  | { op: 'abort'; transferId: string };

type Out =
  | { op: 'probe-result'; ok: boolean }
  | { op: 'ready' }
  | { op: 'written'; index: number; bytes: number }
  | { op: 'closed'; index: number }
  | { op: 'aborted' }
  | { op: 'error'; index?: number; message: string };

const post = (m: Out) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

const INBOX = 'inbox';
const ACK_EVERY = 16;
const ACK_MS = 100;

let dir: FileSystemDirectoryHandle | null = null;
const handles = new Map<number, FileSystemSyncAccessHandle>();

/** Pending acknowledged bytes, batched so we don't flood the main thread. */
const pending = new Map<number, number>();
let ackTimer: ReturnType<typeof setTimeout> | null = null;
let sinceAck = 0;

function flushAcks() {
  if (ackTimer) {
    clearTimeout(ackTimer);
    ackTimer = null;
  }
  sinceAck = 0;
  for (const [index, bytes] of pending) {
    if (bytes > 0) post({ op: 'written', index, bytes });
  }
  pending.clear();
}

function ack(index: number, bytes: number) {
  pending.set(index, (pending.get(index) ?? 0) + bytes);
  if (++sinceAck >= ACK_EVERY) {
    flushAcks();
    return;
  }
  ackTimer ??= setTimeout(flushAcks, ACK_MS);
}

async function inboxDir(transferId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  const inbox = await root.getDirectoryHandle(INBOX, { create });
  return inbox.getDirectoryHandle(transferId, { create });
}

async function handleFor(index: number): Promise<FileSystemSyncAccessHandle> {
  const existing = handles.get(index);
  if (existing) return existing;
  if (!dir) throw new Error('no transfer prepared');
  const fh = await dir.getFileHandle(`${index}.bin`, { create: true });
  const h = await fh.createSyncAccessHandle();
  handles.set(index, h);
  return h;
}

function closeAll() {
  for (const h of handles.values()) {
    try {
      h.flush();
      h.close();
    } catch {
      /* already closed */
    }
  }
  handles.clear();
}

self.onmessage = async (ev: MessageEvent<In>) => {
  const msg = ev.data;
  try {
    switch (msg.op) {
      // Sync access handles are only exposed to workers, so this is the only
      // place the capability can honestly be tested.
      case 'probe': {
        let ok = false;
        try {
          const root = await navigator.storage.getDirectory();
          const fh = await root.getFileHandle('.probe', { create: true });
          const h = await fh.createSyncAccessHandle();
          h.close();
          await root.removeEntry('.probe').catch(() => {});
          ok = true;
        } catch {
          ok = false;
        }
        post({ op: 'probe-result', ok });
        break;
      }

      case 'prepare': {
        closeAll();
        flushAcks();
        dir = await inboxDir(msg.transferId, true);
        post({ op: 'ready' });
        break;
      }

      case 'write': {
        const h = await handleFor(msg.index);
        const bytes = new Uint8Array(msg.buf, msg.start, msg.len);
        // `at` makes this idempotent, so a resumed transfer can rewrite the
        // tail of a partially-written file without corrupting what came before.
        h.write(bytes, { at: msg.offset });
        ack(msg.index, bytes.byteLength);
        break;
      }

      case 'close': {
        const h = handles.get(msg.index);
        if (h) {
          h.flush();
          h.close();
          handles.delete(msg.index);
        }
        flushAcks();
        post({ op: 'closed', index: msg.index });
        break;
      }

      case 'abort': {
        closeAll();
        pending.clear();
        try {
          const root = await navigator.storage.getDirectory();
          const inbox = await root.getDirectoryHandle(INBOX, { create: false });
          await inbox.removeEntry(msg.transferId, { recursive: true });
        } catch {
          /* nothing staged yet */
        }
        dir = null;
        post({ op: 'aborted' });
        break;
      }
    }
  } catch (err) {
    const index = 'index' in msg ? (msg as { index: number }).index : undefined;
    post({ op: 'error', index, message: err instanceof Error ? err.message : String(err) });
  }
};
