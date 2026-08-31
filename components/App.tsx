'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Check, ChevronRight, Pencil, QrCode, Wifi, WifiOff, X } from 'lucide-react';
import { Engine, type EngineSnapshot } from '@/lib/transfer/engine';
import { initIdentity, saveName, type PeerInfo } from '@/lib/identity';
import type { DeviceProfile } from '@/lib/device';
import { describeConfidence } from '@/lib/device';
import { formatBytes, sanitizeName } from '@/lib/transfer/protocol';
import { stagedFile } from '@/lib/sink/opfs';
import { saveOrShare } from '@/lib/zip/zipFromOpfs';
import { makeCode } from '@/lib/signaling/ably';
import { wakeLock } from '@/lib/wakeLock';
import { Button, Chip, FileName, Sheet, Spinner, Toast, fileGlyph } from './ui';
import { QrPair } from './QrPair';
import { TransferView } from './TransferView';
import { ReceivedView } from './ReceivedView';
import { DebugPanel } from './DebugPanel';

type Overlay =
  | 'none'
  | 'pair'
  | 'qr-choose'
  | 'qr-invite'
  | 'qr-join'
  | 'rename'
  | 'review'
  | 'debug';

export default function App() {
  const [engine] = useState(() => new Engine());
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [self, setSelf] = useState<PeerInfo | null>(null);
  const [profile, setProfile] = useState<DeviceProfile | null>(null);
  const [overlay, setOverlay] = useState<Overlay>(() =>
    typeof window !== 'undefined' && window.location.hash.startsWith('#o=') ? 'qr-join' : 'none',
  );
  const [target, setTarget] = useState<string | null>(null);
  const [picked, setPicked] = useState<File[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [logoTaps, setLogoTaps] = useState(0);
  const [pairPayload] = useState<string | null>(() =>
    typeof window !== 'undefined' && window.location.hash.startsWith('#o=')
      ? window.location.hash.slice(3)
      : null,
  );

  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  // ── Boot ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    let alive = true;
    const off = engine.changed.on((s) => alive && setSnap(s));

    void (async () => {
      const { info, profile: prof } = await initIdentity();
      if (!alive) return;
      setSelf(info);
      setProfile(prof);
      await engine.start(info);
    })();

    return () => {
      alive = false;
      off();
      void engine.stop();
    };
  }, [engine]);

  const active = snap?.active ?? null;
  const incoming = snap?.incoming ?? null;

  // ── Keep the screen awake for the length of a transfer ─────────────────────
  useEffect(() => {
    if (active?.status === 'transferring') void wakeLock.acquire();
    else void wakeLock.release();
  }, [active?.status]);

  // A single received file saves itself, the way any other download would.
  // Batches stay in the Received list so the user gets one prompt, not twenty.
  const autoSaved = useRef<string | null>(null);
  useEffect(() => {
    const a = active;
    if (!a || a.direction !== 'receive' || a.status !== 'complete') return;
    if (a.sinkTier !== 'opfs' || a.manifest.length !== 1) return;
    if (autoSaved.current === a.id) return;
    autoSaved.current = a.id;
    const entry = a.manifest[0]!;
    void stagedFile(a.id, entry.index, sanitizeName(entry.name), entry.type).then((file) => {
      if (file) void saveOrShare(file);
    });
  }, [active]);

  const onFiles = useCallback((list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (files.length) {
      setPicked(files);
      setOverlay('review');
    }
  }, []);

  const startSend = useCallback(() => {
    if (!target || !picked.length) return;
    setOverlay('none');
    void engine.send(target, picked);
    setPicked([]);
  }, [engine, target, picked]);

  const tapPeer = useCallback((peerId: string) => {
    setTarget(peerId);
    fileInput.current?.click();
  }, []);

  if (!snap || !self) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <Spinner />
      </main>
    );
  }

  const offline = !snap.online || snap.signaling === 'unavailable';

  return (
    <main className="safe-t mx-auto flex min-h-dvh w-full flex-col items-center px-4 pb-2 md:justify-center md:py-10">
      <div className="flex w-full max-w-[560px] flex-1 flex-col md:min-h-[660px] md:flex-none md:rounded-[28px] md:border md:border-[var(--hairline)] md:bg-[var(--surface)] md:px-6 md:pb-6 md:shadow-2xl">
      {/* Header */}
      <header className="flex items-center justify-between py-4">
        <button
          onClick={() => {
            const n = logoTaps + 1;
            setLogoTaps(n);
            if (n >= 5) {
              setLogoTaps(0);
              setOverlay('debug');
            }
          }}
          className="text-[19px] font-semibold tracking-tight"
        >
          linkit
        </button>
        <NetworkChip snap={snap} />
      </header>

      {/* Identity */}
      <IdentityCard
        self={self}
        profile={profile}
        onRename={() => setOverlay('rename')}
      />

      {/* Body */}
      {active ? (
        <TransferView
          transfer={active}
          onCancel={() => engine.cancel()}
          onDismiss={() => {
            engine.dismissActive();
            engine.refreshStaged();
          }}
        />
      ) : (
        <>
          <PeerList peers={snap.peers} offline={offline} onPick={tapPeer} />
          {snap.tier === 'opfs' && snap.staged.length > 0 && (
            <ReceivedView
              staged={snap.staged}
              onChanged={() => engine.refreshStaged()}
              onToast={setToast}
            />
          )}
        </>
      )}

      {/* Bottom bar */}
      {!active && (
        <div className="safe-b sticky bottom-0 flex gap-3 bg-gradient-to-t from-[var(--bg)] via-[var(--bg)] to-transparent pb-3 pt-4 md:static md:bg-none md:pb-0">
          <Button full onClick={() => setOverlay('pair')} disabled={offline}>
            Pair with code
          </Button>
          <Button full variant="primary" onClick={() => setOverlay('qr-choose')}>
            <span className="inline-flex items-center gap-2">
              <QrCode size={16} /> Offline
            </span>
          </Button>
        </div>
      )}

      {/* Hidden pickers */}
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={folderInput}
        type="file"
        hidden
        multiple
        // @ts-expect-error non-standard but supported in Chromium and Safari
        webkitdirectory=""
        onChange={(e) => {
          onFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Incoming offer */}
      <Sheet open={!!incoming} label="Incoming files">
        {incoming && (
          <IncomingSheet
            offer={incoming}
            onAccept={() => void engine.accept()}
            onDecline={() => engine.decline()}
          />
        )}
      </Sheet>

      {/* Review picked files */}
      <Sheet open={overlay === 'review'} onClose={() => setOverlay('none')} label="Review files">
        <ReviewSheet
          files={picked}
          peerName={snap.peers.find((p) => p.peerId === target)?.name ?? 'device'}
          onRemove={(i) => setPicked((f) => f.filter((_, k) => k !== i))}
          onAddFolder={() => folderInput.current?.click()}
          onSend={startSend}
        />
      </Sheet>

      {/* Pair with code */}
      <Sheet open={overlay === 'pair'} onClose={() => setOverlay('none')} label="Pair with a code">
        <PairSheet
          activeCode={snap.code}
          onJoin={(code) => {
            void engine.joinCode(code);
            setOverlay('none');
          }}
          onLeave={() => void engine.leaveCode()}
        />
      </Sheet>

      {/* Offline: who shows and who scans */}
      <Sheet open={overlay === 'qr-choose'} onClose={() => setOverlay('none')} label="Offline pairing">
        <div className="space-y-4">
          <div>
            <h2 className="text-[18px] font-semibold">Pair without internet</h2>
            <p className="text-[14px] text-[var(--muted)]">
              One device shows a code, the other scans it. Works on a hotspot with no data.
            </p>
          </div>
          <Button full variant="primary" onClick={() => setOverlay('qr-invite')}>
            Show my code
          </Button>
          <Button full onClick={() => setOverlay('qr-join')}>
            <span className="inline-flex items-center gap-2">
              <Camera size={16} /> Scan their code
            </span>
          </Button>
        </div>
      </Sheet>

      {/* Offline QR */}
      <Sheet
        open={overlay === 'qr-invite' || overlay === 'qr-join'}
        onClose={() => setOverlay('none')}
        label="Offline pairing"
      >
        {(overlay === 'qr-invite' || overlay === 'qr-join') && (
          <QrPair
            engine={engine}
            mode={overlay === 'qr-invite' ? 'invite' : 'join'}
            initialPayload={overlay === 'qr-join' ? pairPayload : null}
            onDone={() => {
              setOverlay('none');
              setTarget('offline');
              setToast('Paired. Pick files to send.');
              history.replaceState(null, '', window.location.pathname);
              setTimeout(() => fileInput.current?.click(), 400);
            }}
            onCancel={() => {
              setOverlay('none');
              history.replaceState(null, '', window.location.pathname);
            }}
          />
        )}
      </Sheet>

      {/* Rename */}
      <Sheet open={overlay === 'rename'} onClose={() => setOverlay('none')} label="Rename device">
        <RenameSheet
          current={self.name}
          suggestion={profile?.label ?? ''}
          onSave={(name) => {
            saveName(name);
            const next = { ...self, name: name || profile?.label || self.name };
            setSelf(next);
            setOverlay('none');
            // Pushed over presence, so other devices update within a second.
            void engine.updateIdentity(next);
            setToast('Renamed.');
          }}
        />
      </Sheet>

      {/* Debug */}
      <Sheet open={overlay === 'debug'} onClose={() => setOverlay('none')} label="Diagnostics">
        <DebugPanel snap={snap} self={self} profile={profile} engine={engine} />
      </Sheet>

      </div>

      <Toast
        message={toast ?? snap.notice}
        onClose={() => {
          setToast(null);
          engine.dismissNotice();
        }}
      />
    </main>
  );
}

// ─── Header chip ─────────────────────────────────────────────────────────────
function NetworkChip({ snap }: { snap: EngineSnapshot }) {
  if (!snap.online || snap.signaling === 'unavailable') {
    return (
      <Chip tone="warn">
        <WifiOff size={13} /> Offline mode
      </Chip>
    );
  }
  if (snap.signaling === 'connected') {
    const n = snap.peers.length;
    return (
      <Chip tone="good">
        <Wifi size={13} /> {n === 0 ? 'On this network' : `${n} on this network`}
      </Chip>
    );
  }
  return (
    <Chip>
      <Spinner /> Connecting
    </Chip>
  );
}

// ─── Identity ────────────────────────────────────────────────────────────────
function IdentityCard({
  self,
  profile,
  onRename,
}: {
  self: PeerInfo;
  profile: DeviceProfile | null;
  onRename: () => void;
}) {
  return (
    <button
      onClick={onRename}
      className="flex w-full items-center gap-3 rounded-[20px] border border-[var(--hairline)] bg-[var(--surface)] p-4 text-left"
    >
      <span className="text-[28px]">{self.emoji}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[16px] font-medium">{self.name}</span>
        <span className="block truncate text-[13px] text-[var(--muted)]">
          {self.os} · {self.browser}
          {profile && profile.confidence !== 'exact' && profile.candidates.length > 1
            ? ' · tap to rename'
            : ''}
        </span>
      </span>
      <Pencil size={16} className="text-[var(--muted)]" />
    </button>
  );
}

// ─── Peers ───────────────────────────────────────────────────────────────────
function PeerList({
  peers,
  offline,
  onPick,
}: {
  peers: EngineSnapshot['peers'];
  offline: boolean;
  onPick: (id: string) => void;
}) {
  return (
    // With nothing to list, centre the whole block instead of leaving a void.
    <section
      className={
        // The body always fills the space between the header and the bottom
        // bar; with nothing to list, its contents centre instead of leaving a
        // void above the buttons.
        peers.length === 0 ? 'flex flex-1 flex-col justify-center py-4' : 'mt-6 flex-1'
      }
    >
      <div className="relative mb-5 flex h-[124px] items-center justify-center">
        {!offline && (
          <>
            <span className="radar-ring absolute h-[132px] w-[132px] rounded-full border border-[var(--accent)]/40" />
            <span
              className="radar-ring absolute h-[132px] w-[132px] rounded-full border border-[var(--accent)]/25"
              style={{ animationDelay: '1.4s' }}
            />
          </>
        )}
        <span className="relative flex h-14 w-14 items-center justify-center rounded-full bg-[var(--surface-2)] text-[24px]">
          {offline ? '🔌' : '📡'}
        </span>
      </div>

      <h2 className="mb-2 text-[13px] uppercase tracking-wide text-[var(--muted)]">
        On this network
      </h2>

      {peers.length === 0 ? (
        <p className="rounded-[20px] border border-dashed border-[var(--hairline)] p-5 text-center text-[14px] leading-relaxed text-[var(--muted)]">
          {offline
            ? 'No internet, so devices can’t find each other automatically. Use Offline pairing below — it works on a hotspot with no data.'
            : 'No devices yet. Open linkit on the other device, connected to the same router.'}
        </p>
      ) : (
        <ul className="space-y-2">
          {peers.map((p) => (
            <li key={p.peerId}>
              <button
                onClick={() => onPick(p.peerId)}
                className="flex w-full items-center gap-3 rounded-[20px] border border-[var(--hairline)] bg-[var(--surface)] p-4 text-left active:scale-[0.99]"
              >
                <span className="text-[24px]">{p.emoji}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-medium">{p.name}</span>
                  <span className="block truncate text-[13px] text-[var(--muted)]">
                    {[p.os, p.browser].filter(Boolean).join(' · ') || 'Paired device'}
                    {p.via === 'code' ? ' · via code' : ''}
                  </span>
                </span>
                <ChevronRight size={18} className="text-[var(--muted)]" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ─── Sheets ──────────────────────────────────────────────────────────────────
function IncomingSheet({
  offer,
  onAccept,
  onDecline,
}: {
  offer: NonNullable<EngineSnapshot['incoming']>;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const [space, setSpace] = useState<{ ok: boolean; free: number } | null>(null);

  useEffect(() => {
    void navigator.storage?.estimate?.().then((e) => {
      const free = (e.quota ?? 0) - (e.usage ?? 0);
      setSpace({ ok: free > offer.totalBytes * 1.05, free });
    });
  }, [offer.totalBytes]);

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of offer.manifest) {
      const g = fileGlyph(f.type, f.name);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return [...m.entries()];
  }, [offer.manifest]);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <span className="text-[28px]">{offer.peerEmoji}</span>
        <div className="min-w-0">
          <p className="truncate text-[16px] font-medium">{offer.peerName} wants to send</p>
          <p className="text-[14px] text-[var(--muted)]">
            {offer.manifest.length} {offer.manifest.length === 1 ? 'file' : 'files'} ·{' '}
            {formatBytes(offer.totalBytes)}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {counts.map(([glyph, n]) => (
          <Chip key={glyph}>
            {glyph} {n}
          </Chip>
        ))}
      </div>

      {offer.sas.length > 0 && (
        <div className="rounded-2xl bg-[var(--surface-2)] p-3">
          <p className="text-[12px] text-[var(--muted)]">Safety code — should match both screens</p>
          <p className="text-[22px] tracking-[0.2em]">{offer.sas.join(' ')}</p>
        </div>
      )}

      {space && (
        <p className={`text-[13px] ${space.ok ? 'text-[var(--muted)]' : 'text-[var(--danger)]'}`}>
          {space.ok
            ? `Free space ${formatBytes(space.free)} ✓`
            : `Only ${formatBytes(space.free)} free — this may not fit.`}
        </p>
      )}

      <div className="flex gap-3">
        <Button full onClick={onDecline}>
          Decline
        </Button>
        <Button full variant="primary" onClick={onAccept}>
          Accept
        </Button>
      </div>
    </div>
  );
}

function ReviewSheet({
  files,
  peerName,
  onRemove,
  onAddFolder,
  onSend,
}: {
  files: File[];
  peerName: string;
  onRemove: (i: number) => void;
  onAddFolder: () => void;
  onSend: () => void;
}) {
  const total = files.reduce((n, f) => n + f.size, 0);
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[18px] font-semibold">
          {files.length} {files.length === 1 ? 'file' : 'files'}
        </h2>
        <p className="text-[14px] text-[var(--muted)]">{formatBytes(total)} total</p>
      </div>

      <ul className="max-h-[38dvh] space-y-1 overflow-y-auto">
        {files.slice(0, 200).map((f, i) => (
          <li key={`${f.name}-${i}`} className="flex items-center gap-3 py-1.5">
            <span>{fileGlyph(f.type, f.name)}</span>
            <FileName name={f.name} className="flex-1 text-[14px]" />
            <span className="tnum text-[13px] text-[var(--muted)]">{formatBytes(f.size)}</span>
            <button onClick={() => onRemove(i)} aria-label={`Remove ${f.name}`} className="p-1">
              <X size={15} className="text-[var(--muted)]" />
            </button>
          </li>
        ))}
        {files.length > 200 && (
          <li className="py-2 text-center text-[13px] text-[var(--muted)]">
            + {files.length - 200} more
          </li>
        )}
      </ul>

      <Button full onClick={onAddFolder}>
        Add a folder instead
      </Button>
      <Button full variant="primary" onClick={onSend}>
        Send to {peerName}
      </Button>
    </div>
  );
}

function PairSheet({
  activeCode,
  onJoin,
  onLeave,
}: {
  activeCode: string | null;
  onJoin: (code: string) => void;
  onLeave: () => void;
}) {
  const [mine, setMine] = useState<string | null>(activeCode);
  const [typed, setTyped] = useState('');

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-[18px] font-semibold">Pair with a code</h2>
        <p className="text-[14px] text-[var(--muted)]">
          Use this when the two devices can’t see each other automatically.
        </p>
      </div>

      <div className="rounded-2xl bg-[var(--surface-2)] p-4 text-center">
        {mine ? (
          <>
            <p className="tnum text-[40px] font-semibold tracking-[0.15em]">{mine}</p>
            <p className="mt-1 text-[13px] text-[var(--muted)]">Type this on the other device</p>
          </>
        ) : (
          <Button
            full
            onClick={() => {
              const c = makeCode();
              setMine(c);
              onJoin(c);
            }}
          >
            Show my code
          </Button>
        )}
      </div>

      <div className="space-y-2">
        <label htmlFor="code" className="text-[13px] text-[var(--muted)]">
          Or enter their code
        </label>
        <input
          id="code"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={6}
          value={typed}
          onChange={(e) => setTyped(e.target.value.replace(/\D/g, '').slice(0, 6))}
          className="tnum w-full rounded-2xl border border-[var(--hairline)] bg-[var(--surface-2)] p-4 text-center text-[28px] tracking-[0.3em] outline-none"
          placeholder="000000"
        />
        <Button full variant="primary" disabled={typed.length !== 6} onClick={() => onJoin(typed)}>
          Join
        </Button>
      </div>

      {mine && (
        <Button
          full
          variant="quiet"
          onClick={() => {
            setMine(null);
            onLeave();
          }}
        >
          Stop sharing my code
        </Button>
      )}
    </div>
  );
}

function RenameSheet({
  current,
  suggestion,
  onSave,
}: {
  current: string;
  suggestion: string;
  onSave: (name: string) => void;
}) {
  const [value, setValue] = useState(current);
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[18px] font-semibold">Name this device</h2>
        <p className="text-[14px] text-[var(--muted)]">
          This is what other people see. {suggestion ? `Detected: ${suggestion}.` : ''}
        </p>
      </div>
      <input
        autoFocus
        value={value}
        maxLength={32}
        onChange={(e) => setValue(e.target.value)}
        className="w-full rounded-2xl border border-[var(--hairline)] bg-[var(--surface-2)] p-4 text-[16px] outline-none"
      />
      <Button full variant="primary" onClick={() => onSave(value.trim())}>
        <span className="inline-flex items-center gap-2">
          <Check size={16} /> Save
        </span>
      </Button>
    </div>
  );
}

export { describeConfidence };
