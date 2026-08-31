/// <reference lib="webworker" />
/**
 * Streaming ZIP builder, disk to disk.
 *
 * Used only on the OPFS tier (Safari, Firefox, Android), where the browser
 * cannot write many separate files to the user's chosen folder and cannot
 * stream a service-worker download. Packing into one archive turns N download
 * prompts into one.
 *
 * Nothing is buffered: staged files are read from OPFS as disk-backed Blobs,
 * client-zip emits the archive as a stream, and each chunk goes straight into a
 * sync access handle. Store-only — the payload is almost always already
 * compressed (photos, video, PDFs), so deflating would burn CPU, heat the
 * phone, and slow the radio for no size win.
 */
import { makeZip } from 'client-zip';

type In = {
  op: 'zip';
  transferId: string;
  files: { index: number; name: string; type: string; lastModified: number }[];
};

type Out =
  | { op: 'progress'; bytes: number }
  | { op: 'done'; name: string; size: number }
  | { op: 'error'; message: string };

const post = (m: Out) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

const INBOX = 'inbox';

self.onmessage = async (ev: MessageEvent<In>) => {
  const msg = ev.data;
  if (msg.op !== 'zip') return;

  try {
    const root = await navigator.storage.getDirectory();
    const inbox = await root.getDirectoryHandle(INBOX, { create: false });
    const dir = await inbox.getDirectoryHandle(msg.transferId, { create: false });

    const entries = [];
    for (const f of msg.files) {
      const fh = await dir.getFileHandle(`${f.index}.bin`, { create: false });
      entries.push({
        name: f.name,
        lastModified: new Date(f.lastModified || Date.now()),
        input: await fh.getFile(),
      });
    }

    const outHandle = await dir.getFileHandle('all.zip', { create: true });
    const out = await outHandle.createSyncAccessHandle();
    out.truncate(0);

    let at = 0;
    const reader = makeZip(entries).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.write(value, { at });
      at += value.byteLength;
      post({ op: 'progress', bytes: at });
    }
    out.flush();
    out.close();

    post({ op: 'done', name: 'sendit.zip', size: at });
  } catch (err) {
    post({ op: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
