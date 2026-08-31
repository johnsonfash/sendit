'use client';

import { AnimatePresence, motion } from 'motion/react';
import type { ReactNode } from 'react';
import { useEffect } from 'react';

// ─── Button ──────────────────────────────────────────────────────────────────
type Variant = 'primary' | 'ghost' | 'danger' | 'quiet';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-[var(--accent)] text-[var(--accent-ink)] font-semibold',
  ghost: 'bg-[var(--surface-2)] text-[var(--text)]',
  danger: 'bg-transparent text-[var(--danger)] border border-[var(--hairline)]',
  quiet: 'bg-transparent text-[var(--muted)]',
};

export function Button({
  children,
  onClick,
  variant = 'ghost',
  disabled,
  full,
  type = 'button',
  ariaLabel,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: Variant;
  disabled?: boolean;
  full?: boolean;
  type?: 'button' | 'submit';
  ariaLabel?: string;
}) {
  return (
    <button
      type={type}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      className={`min-h-[48px] rounded-full px-5 text-[15px] transition active:scale-[0.98] disabled:opacity-40 ${
        VARIANTS[variant]
      } ${full ? 'w-full' : ''}`}
    >
      {children}
    </button>
  );
}

// ─── Chip ────────────────────────────────────────────────────────────────────
export function Chip({
  children,
  tone = 'muted',
}: {
  children: ReactNode;
  tone?: 'muted' | 'good' | 'warn' | 'bad';
}) {
  const tones = {
    muted: 'text-[var(--muted)] border-[var(--hairline)]',
    good: 'text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_40%,transparent)]',
    warn: 'text-[var(--warn)] border-[color-mix(in_srgb,var(--warn)_40%,transparent)]',
    bad: 'text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_40%,transparent)]',
  } as const;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

// ─── Bottom sheet ────────────────────────────────────────────────────────────
export function Sheet({
  open,
  onClose,
  children,
  label,
}: {
  open: boolean;
  onClose?: () => void;
  children: ReactNode;
  label: string;
}) {
  useEffect(() => {
    if (!open || !onClose) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-end justify-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <div
            className="absolute inset-0 bg-black/60"
            onClick={onClose}
            aria-hidden
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={label}
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 420, damping: 38 }}
            className="safe-b relative w-full max-w-[560px] rounded-t-[28px] bg-[var(--surface)] px-5 pt-3 pb-5 shadow-[var(--shadow-sheet)]"
          >
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-[var(--hairline)]" />
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ─── Progress ring ───────────────────────────────────────────────────────────
export function ProgressRing({ value, size = 168 }: { value: number; size?: number }) {
  const stroke = 10;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(1, value));
  return (
    <svg width={size} height={size} className="-rotate-90" role="img" aria-label={`${Math.round(pct * 100)}%`}>
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="var(--surface-2)"
        strokeWidth={stroke}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="var(--accent)"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - pct)}
        style={{ transition: 'stroke-dashoffset 220ms linear' }}
      />
    </svg>
  );
}

// ─── Toast ───────────────────────────────────────────────────────────────────
export function Toast({ message, onClose }: { message: string | null; onClose: () => void }) {
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(onClose, 6000);
    return () => clearTimeout(t);
  }, [message, onClose]);

  return (
    <AnimatePresence>
      {message && (
        <motion.div
          initial={{ y: 20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 20, opacity: 0 }}
          role="status"
          className="safe-b fixed inset-x-0 bottom-0 z-[60] flex justify-center px-4 pb-4"
        >
          <button
            onClick={onClose}
            className="max-w-[520px] rounded-2xl border border-[var(--hairline)] bg-[var(--surface-2)] px-4 py-3 text-left text-[14px] text-[var(--text)]"
          >
            {message}
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ─── File type icon ──────────────────────────────────────────────────────────
export function fileGlyph(type: string, name: string): string {
  const t = type.toLowerCase();
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (t.startsWith('image/') || ['heic', 'heif', 'jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext))
    return '🖼️';
  if (t.startsWith('video/') || ['mov', 'mp4', 'mkv', 'avi'].includes(ext)) return '🎬';
  if (t.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'flac'].includes(ext)) return '🎵';
  if (t === 'application/pdf' || ext === 'pdf') return '📄';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜️';
  if (['doc', 'docx', 'pages', 'txt', 'md'].includes(ext)) return '📝';
  if (['xls', 'xlsx', 'csv', 'numbers'].includes(ext)) return '📊';
  return '📦';
}

/**
 * Truncates in the middle rather than the end, so ".MOV" survives. iOS returns
 * opaque asset names for anything picked from Photos, which makes the tail the
 * only part worth showing.
 */
export function FileName({ name, className = '' }: { name: string; className?: string }) {
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0 && name.length - dot <= 7;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  return (
    <span className={`flex min-w-0 items-baseline ${className}`} title={name}>
      <span className="truncate">{stem}</span>
      {ext && <span className="shrink-0">{ext}</span>}
    </span>
  );
}

export function Spinner() {
  return (
    <span
      className="spin inline-block h-4 w-4 rounded-full border-2 border-[var(--hairline)] border-t-[var(--accent)]"
      aria-hidden
    />
  );
}
