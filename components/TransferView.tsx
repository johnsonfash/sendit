'use client';

import { ArrowDown, ArrowUp, Check } from 'lucide-react';
import type { ActiveTransfer } from '@/lib/transfer/engine';
import { formatBytes, formatDuration } from '@/lib/transfer/protocol';
import { formatSpeed } from '@/lib/transfer/speed';
import { wakeLock } from '@/lib/wakeLock';
import { isCellular } from '@/lib/env';
import { Button, Chip, FileName, ProgressRing, fileGlyph } from './ui';

export function TransferView({
  transfer: t,
  onCancel,
  onDismiss,
}: {
  transfer: ActiveTransfer;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const pct = t.totalBytes > 0 ? t.written / t.totalBytes : t.status === 'complete' ? 1 : 0;
  const running = t.status === 'transferring';
  const settled = t.status === 'complete' || t.status === 'cancelled' || t.status === 'error';
  const done = new Set(t.doneFiles);

  return (
    <section className="mt-6 flex flex-1 flex-col items-center">
      <p className="mb-1 flex items-center gap-2 text-[14px] text-[var(--muted)]">
        {t.direction === 'send' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
        {t.direction === 'send' ? 'Sending to' : 'Receiving from'} {t.peerEmoji} {t.peerName}
      </p>

      <div className="relative my-4 flex items-center justify-center">
        <ProgressRing value={pct} />
        <div className="absolute text-center">
          {t.status === 'complete' ? (
            <Check size={44} className="text-[var(--accent)]" />
          ) : (
            <span className="tnum text-[40px] font-semibold">{Math.floor(pct * 100)}%</span>
          )}
        </div>
      </div>

      <StatusLine transfer={t} running={running} />

      {isCellular() && (
        <div className="mb-4 w-full rounded-2xl border border-[color-mix(in_srgb,var(--warn)_35%,transparent)] bg-[color-mix(in_srgb,var(--warn)_10%,transparent)] p-3 text-center">
          <p className="text-[14px] font-medium text-[var(--warn)]">
            This device is on mobile data
          </p>
          <p className="mt-0.5 text-[13px] text-[var(--muted)]">
            Join the same Wi-Fi as the other device for full speed and no data use.
          </p>
        </div>
      )}

      <div className="mb-4 flex flex-wrap justify-center gap-2">
        <Chip tone={t.link === 'direct' ? 'good' : 'warn'}>{t.link}</Chip>
        {t.sas.length > 0 && <Chip>{t.sas.join(' ')}</Chip>}
        {running && !wakeLock.held && wakeLock.supported === false && (
          <Chip tone="warn">Keep this screen on</Chip>
        )}
      </div>

      <ul className="mb-4 max-h-[34dvh] w-full space-y-1 overflow-y-auto">
        {t.manifest.slice(0, 300).map((f) => {
          const got = t.perFile[f.index] ?? 0;
          const filePct = f.size > 0 ? Math.min(1, got / f.size) : done.has(f.index) ? 1 : 0;
          const isDone = done.has(f.index) || filePct >= 1;
          return (
            <li key={f.index} className="flex items-center gap-3 py-1.5">
              <span className="w-5 text-center text-[13px]">
                {isDone ? '✓' : fileGlyph(f.type, f.name)}
              </span>
              <FileName
                name={f.name}
                className={`flex-1 text-[14px] ${isDone ? 'text-[var(--muted)]' : ''}`}
              />
              {!isDone && running && (
                <span className="tnum text-[12px] text-[var(--muted)]">
                  {Math.floor(filePct * 100)}%
                </span>
              )}
              <span className="tnum w-[64px] text-right text-[12px] text-[var(--muted)]">
                {formatBytes(f.size)}
              </span>
            </li>
          );
        })}
        {t.manifest.length > 300 && (
          <li className="py-2 text-center text-[13px] text-[var(--muted)]">
            + {t.manifest.length - 300} more
          </li>
        )}
      </ul>

      <div className="safe-b w-full pb-2">
        {settled ? (
          <Button full variant="primary" onClick={onDismiss}>
            Done
          </Button>
        ) : (
          <Button full variant="danger" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </section>
  );
}

function StatusLine({ transfer: t, running }: { transfer: ActiveTransfer; running: boolean }) {
  if (t.status === 'error') {
    return <p className="mb-3 px-4 text-center text-[14px] text-[var(--danger)]">{t.error}</p>;
  }
  if (t.status === 'cancelled') {
    return <p className="mb-3 text-center text-[14px] text-[var(--muted)]">{t.error}</p>;
  }
  if (t.status === 'complete') {
    return (
      <p className="mb-3 text-center text-[14px] text-[var(--muted)]">
        {t.manifest.length} {t.manifest.length === 1 ? 'file' : 'files'} ·{' '}
        {formatBytes(t.totalBytes)}
        {t.peakBytesPerSecond > 0 ? ` · peak ${formatSpeed(t.peakBytesPerSecond)}` : ''}
        {t.direction === 'receive' && t.sinkTier === 'fsa' ? ' · saved to your folder' : ''}
      </p>
    );
  }
  if (t.status === 'offering' || t.status === 'awaiting') {
    return (
      <p className="mb-3 text-center text-[14px] text-[var(--muted)]">
        {t.status === 'offering' ? 'Connecting…' : 'Waiting for them to accept…'}
      </p>
    );
  }
  return (
    <div className="mb-3 text-center">
      <p className="flex items-center justify-center gap-4 text-[15px]">
        <span className="tnum font-medium">{formatSpeed(t.bytesPerSecond)}</span>
        <span className="text-[var(--muted)]">
          {running ? `${formatDuration(t.etaSeconds)} left` : ''}
        </span>
        <span className="tnum text-[var(--muted)]">
          {formatBytes(t.written)} / {formatBytes(t.totalBytes)}
        </span>
      </p>
      {t.peakBytesPerSecond > 0 && (
        <p className="tnum mt-1 text-[12px] text-[var(--muted)]">
          peak {formatSpeed(t.peakBytesPerSecond)}
        </p>
      )}
    </div>
  );
}
