'use client';

import { useEffect, useState } from 'react';
import type { Engine, EngineSnapshot } from '@/lib/transfer/engine';
import type { PeerInfo } from '@/lib/identity';
import { describeConfidence, safeAreaTop, type DeviceProfile } from '@/lib/device';
import { formatBytes } from '@/lib/transfer/protocol';

export function DebugPanel({
  snap,
  self,
  profile,
  engine,
}: {
  snap: EngineSnapshot;
  self: PeerInfo;
  profile: DeviceProfile | null;
  engine: Engine | null;
}) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const peerId = snap.active?.peerId ?? snap.peers[0]?.peerId;
  const peer = peerId ? engine?.debugPeer(peerId) : null;
  const stats = peer?.stats ?? null;

  return (
    <div className="space-y-4">
      <h2 className="text-[18px] font-semibold">Diagnostics</h2>

      <Group title="This device">
        <Row k="Label" v={self.name} />
        <Row k="Detected" v={profile?.label ?? '—'} />
        <Row k="Confidence" v={profile ? describeConfidence(profile) : '—'} />
        <Row k="Source" v={profile?.source ?? '—'} />
        <Row k="OS / browser" v={`${self.os} · ${self.browser}`} />
        <Row k="GPU" v={profile?.gpu ?? 'masked'} />
        <Row
          k="Screen"
          v={`${screen.width}×${screen.height} @${window.devicePixelRatio} · safe-top ${safeAreaTop()}px`}
        />
        <Row k="Peer id" v={self.peerId} mono />
      </Group>

      <Group title="Signaling">
        <Row k="State" v={String(snap.signaling)} />
        <Row k="Room" v={snap.roomId ?? '—'} mono />
        <Row k="Code room" v={snap.code ?? '—'} />
        <Row k="Internet" v={snap.online ? 'yes' : 'no'} />
        {snap.signalingReason && <Row k="Note" v={snap.signalingReason} />}
      </Group>

      <Group title="Connection">
        <Row k="Peers visible" v={String(snap.peers.length)} />
        <Row k="Channel state" v={peer?.state ?? '—'} />
        <Row k="Chunk" v={peer?.chunk ? formatBytes(peer.chunk) : '—'} />
        <Row k="SCTP max msg" v={peer?.pc.sctp ? formatBytes(peer.pc.sctp.maxMessageSize) : '—'} />
        <Row k="Buffered" v={peer ? formatBytes(peer.data.bufferedAmount) : '—'} />
        <Row
          k="Candidate pair"
          v={stats ? `${stats.localType} ↔ ${stats.remoteType} (${stats.protocol})` : '—'}
        />
        <Row k="Addresses" v={stats ? `${stats.localAddress} → ${stats.remoteAddress}` : '—'} mono />
        <Row k="RTT" v={stats?.rttMs != null ? `${stats.rttMs} ms` : '—'} />
      </Group>

      <Group title="Storage">
        <Row k="Sink tier" v={snap.tier} />
        <Row k="Staged batches" v={String(snap.staged.length)} />
      </Group>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-[12px] uppercase tracking-wide text-[var(--muted)]">{title}</p>
      <dl className="rounded-2xl bg-[var(--surface-2)] p-3 text-[13px]">{children}</dl>
    </div>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex gap-3 py-1">
      <dt className="w-[110px] shrink-0 text-[var(--muted)]">{k}</dt>
      <dd className={`min-w-0 flex-1 break-all ${mono ? 'font-mono text-[12px]' : ''}`}>{v}</dd>
    </div>
  );
}
