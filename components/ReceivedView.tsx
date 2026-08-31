'use client';

import { useState } from 'react';
import { Download, Share2, Trash2 } from 'lucide-react';
import { deleteStaged, stagedFile, type StagedTransfer } from '@/lib/sink/opfs';
import { saveOrShare, zipStaged } from '@/lib/zip/zipFromOpfs';
import { formatBytes, sanitizeName } from '@/lib/transfer/protocol';
import { hasShareFiles } from '@/lib/env';
import { Button, Spinner, fileGlyph } from './ui';

export function ReceivedView({
  staged,
  onChanged,
  onToast,
}: {
  staged: StagedTransfer[];
  onChanged: () => void;
  onToast: (m: string) => void;
}) {
  return (
    <section className="mt-7">
      <h2 className="mb-2 text-[13px] uppercase tracking-wide text-[var(--muted)]">Received</h2>
      <div className="space-y-3">
        {staged.map((t) => (
          <Batch key={t.transferId} batch={t} onChanged={onChanged} onToast={onToast} />
        ))}
      </div>
    </section>
  );
}

function Batch({
  batch,
  onChanged,
  onToast,
}: {
  batch: StagedTransfer;
  onChanged: () => void;
  onToast: (m: string) => void;
}) {
  const [zipping, setZipping] = useState(false);
  const [zipBytes, setZipBytes] = useState(0);
  const total = batch.files.reduce((n, f) => n + f.size, 0);
  const canShare = hasShareFiles();

  const one = async (index: number, name: string, type: string) => {
    const file = await stagedFile(batch.transferId, index, sanitizeName(name), type);
    if (!file) {
      onToast('That file is no longer available.');
      return;
    }
    const how = await saveOrShare(file);
    if (how === 'downloaded') onToast(`Saved ${file.name}`);
  };

  const all = async () => {
    setZipping(true);
    setZipBytes(0);
    try {
      const zip = await zipStaged(batch, setZipBytes);
      const how = await saveOrShare(zip);
      if (how === 'downloaded') onToast(`Saved ${zip.name} (${formatBytes(zip.size)})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not build the archive.');
    } finally {
      setZipping(false);
    }
  };

  return (
    <div className="rounded-[20px] border border-[var(--hairline)] bg-[var(--surface)] p-4">
      <div className="mb-3 flex items-center justify-between">
        <p className="text-[14px] text-[var(--muted)]">
          {batch.files.length} {batch.files.length === 1 ? 'file' : 'files'} ·{' '}
          {formatBytes(total)}
        </p>
        <button
          aria-label="Delete these files"
          className="p-1 text-[var(--muted)]"
          onClick={async () => {
            await deleteStaged(batch.transferId);
            onChanged();
          }}
        >
          <Trash2 size={16} />
        </button>
      </div>

      <ul className="mb-3 max-h-[30dvh] space-y-1 overflow-y-auto">
        {batch.files.map((f) => (
          <li key={f.index} className="flex items-center gap-3 py-1">
            <span>{fileGlyph(f.type, f.name)}</span>
            <span className="min-w-0 flex-1 truncate text-[14px]">{f.name}</span>
            <span className="tnum text-[12px] text-[var(--muted)]">{formatBytes(f.size)}</span>
            <button
              aria-label={`${canShare ? 'Share' : 'Save'} ${f.name}`}
              onClick={() => void one(f.index, f.name, f.type)}
              className="rounded-full bg-[var(--surface-2)] p-2"
            >
              {canShare ? <Share2 size={14} /> : <Download size={14} />}
            </button>
          </li>
        ))}
      </ul>

      {batch.files.length > 1 && (
        <Button full variant="primary" disabled={zipping} onClick={() => void all()}>
          {zipping ? (
            <span className="inline-flex items-center gap-2">
              <Spinner /> Packing… {formatBytes(zipBytes)}
            </span>
          ) : (
            'Save all as .zip'
          )}
        </Button>
      )}
    </div>
  );
}
