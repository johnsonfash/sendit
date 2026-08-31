'use client';

import { sanitizeName, uniqueName } from '../transfer/protocol';
import type { StagedTransfer } from '../sink/opfs';

type Out =
  | { op: 'progress'; bytes: number }
  | { op: 'done'; name: string; size: number }
  | { op: 'error'; message: string };

/**
 * Packs a received batch into one archive, disk to disk, in a worker.
 *
 * This exists for the browsers that cannot write to a folder the user picked
 * (Safari, Firefox) — there, N files would mean N download prompts. Store-only,
 * so it costs a copy but no CPU-bound compression.
 */
export function zipStaged(
  t: StagedTransfer,
  onProgress?: (bytes: number) => void,
): Promise<File> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../workers/zip-writer.ts', import.meta.url), {
      type: 'module',
    });

    const taken = new Set<string>();
    const files = t.files.map((f) => ({
      index: f.index,
      name: uniqueName(sanitizeName(f.name), taken),
      type: f.type,
      lastModified: Date.now(),
    }));

    worker.onmessage = async (ev: MessageEvent<Out>) => {
      const m = ev.data;
      if (m.op === 'progress') {
        onProgress?.(m.bytes);
        return;
      }
      worker.terminate();
      if (m.op === 'error') {
        reject(new Error(m.message));
        return;
      }
      try {
        const root = await navigator.storage.getDirectory();
        const inbox = await root.getDirectoryHandle('inbox', { create: false });
        const dir = await inbox.getDirectoryHandle(t.transferId, { create: false });
        const fh = await dir.getFileHandle('all.zip', { create: false });
        const blob = await fh.getFile();
        resolve(new File([blob], m.name, { type: 'application/zip' }));
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Could not read the archive.'));
      }
    };

    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'Zip worker failed.'));
    };

    worker.postMessage({ op: 'zip', transferId: t.transferId, files });
  });
}

/** Hand a File to the user: share sheet where possible, download otherwise. */
export async function saveOrShare(file: File): Promise<'shared' | 'downloaded'> {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (err) {
      // AbortError means the user dismissed the sheet — don't fall through.
      if (err instanceof DOMException && err.name === 'AbortError') return 'shared';
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return 'downloaded';
}
