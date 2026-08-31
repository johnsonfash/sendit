'use client';

import { detectTier, type SinkTier } from '../env';
import type { PeerInfo } from '../identity';
import { OFFLINE_CFG, ONLINE_CFG, Peer } from '../rtc/peer';
import { isDirect, pairLabel } from '../rtc/stats';
import { AblySignaling, SignalingUnavailable } from '../signaling/ably';
import { Emitter, type ConnState, type RemotePeer } from '../signaling/types';
import { decodeSignalFromText, encodeSignalToText } from '../signaling/qr';
import { FsaSink } from '../sink/fsa';
import { OpfsSink, listStagedTransfers, type StagedTransfer } from '../sink/opfs';
import type { Sink } from '../sink/types';
import { TransferError, friendlyMessage } from './errors';
import { Receiver } from './receiver';
import { Sender, buildManifest } from './sender';
import { SpeedMeter } from './speed';
import type { Ctrl, Manifest } from './protocol';

export type TransferStatus =
  | 'offering'
  | 'awaiting'
  | 'transferring'
  | 'complete'
  | 'cancelled'
  | 'error';

export interface ActiveTransfer {
  id: string;
  direction: 'send' | 'receive';
  peerId: string;
  peerName: string;
  peerEmoji: string;
  manifest: Manifest;
  totalBytes: number;
  written: number;
  perFile: number[];
  doneFiles: number[];
  status: TransferStatus;
  bytesPerSecond: number;
  /** Best sustained rate this pair of devices reached. */
  peakBytesPerSecond: number;
  etaSeconds: number;
  error?: string;
  sas: string[];
  link: string;
  sinkTier: SinkTier;
}

export interface IncomingOffer {
  transferId: string;
  peerId: string;
  peerName: string;
  peerEmoji: string;
  manifest: Manifest;
  totalBytes: number;
  sas: string[];
}

export interface EngineSnapshot {
  ready: boolean;
  peers: RemotePeer[];
  roomId: string | null;
  signaling: ConnState | 'unavailable';
  signalingReason: string | null;
  online: boolean;
  tier: SinkTier;
  active: ActiveTransfer | null;
  incoming: IncomingOffer | null;
  staged: StagedTransfer[];
  code: string | null;
  notice: string | null;
}

interface PendingSend {
  transferId: string;
  seq: number;
  files: File[];
  manifest: Manifest;
  sender?: Sender;
}

interface PendingReceive {
  transferId: string;
  seq: number;
  chunk: number;
  manifest: Manifest;
  sink: Sink;
  receiver: Receiver;
}

export class Engine {
  readonly changed = new Emitter<EngineSnapshot>();

  private self!: PeerInfo;
  private tier: SinkTier = 'none';
  private transport: AblySignaling | null = null;
  private peers = new Map<string, Peer>();
  private remotes: RemotePeer[] = [];
  private signaling: ConnState | 'unavailable' = 'connecting';
  private signalingReason: string | null = null;
  private online = true;
  private seqCounter = 0;

  private sending = new Map<string, PendingSend>();
  private receiving = new Map<string, PendingReceive>();
  private active: ActiveTransfer | null = null;
  private incoming: IncomingOffer | null = null;
  private staged: StagedTransfer[] = [];
  private notice: string | null = null;

  private meter = new SpeedMeter();
  private tick: ReturnType<typeof setInterval> | null = null;
  private offlinePeer: Peer | null = null;

  // ── lifecycle ─────────────────────────────────────────────────────────────
  async start(self: PeerInfo) {
    this.self = self;

    // Storage detection spawns a worker and can take seconds. It is only needed
    // to receive, so it must not delay showing who is on the network — that
    // wait was the whole reason the list appeared "after a while".
    const tierReady = detectTier().then((tier) => {
      this.tier = tier;
      this.staged = tier === 'opfs' ? listStagedTransfers() : [];
      this.emit();
    });

    // navigator.onLine is instant. A failed transport start is a better and
    // faster signal than a separate HTTP probe, so the probe is gone.
    this.online = typeof navigator === 'undefined' || navigator.onLine !== false;

    if (this.online) {
      this.transport = new AblySignaling(self);
      this.transport.onPeers((p) => {
        this.remotes = p;
        this.emit();
      });
      this.transport.onState((s) => {
        this.signaling = s;
        this.emit();
      });
      this.transport.onSignal((from, msg) => {
        void this.peerFor(from).handleSignal(msg);
      });
      try {
        await this.transport.start();
        this.signaling = 'connected';
      } catch (err) {
        this.transport = null;
        this.online = false;
        this.signaling = 'unavailable';
        this.signalingReason =
          err instanceof SignalingUnavailable ? err.message : 'Could not reach the pairing service.';
      }
    } else {
      this.signaling = 'unavailable';
      this.signalingReason = 'No internet — use offline pairing.';
    }

    this.startTicker();
    this.emit();
    await tierReady;
  }

  private async probeOnline(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch('/api/health', { method: 'HEAD', signal: ctrl.signal });
      clearTimeout(t);
      return res.ok;
    } catch {
      return false;
    }
  }

  async stop() {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    for (const p of this.peers.values()) p.close();
    this.peers.clear();
    this.offlinePeer?.close();
    await this.transport?.stop();
  }

  // ── peers ─────────────────────────────────────────────────────────────────
  private peerFor(remoteId: string): Peer {
    const existing = this.peers.get(remoteId);
    if (existing) return existing;

    const peer = new Peer({
      remoteId,
      self: this.self,
      selfSink: this.tier,
      polite: this.self.peerId < remoteId,
      mode: 'trickle',
      config: ONLINE_CFG,
      signal: (msg) => void this.transport?.send(remoteId, msg),
    });
    this.wirePeer(peer);
    this.peers.set(remoteId, peer);
    return peer;
  }

  private wirePeer(peer: Peer) {
    peer.onCtrl.on((msg) => void this.onCtrl(peer, msg));
    peer.onFrame.on((frame) => {
      for (const r of this.receiving.values()) r.receiver.handleFrame(frame);
    });
    peer.onState.on((s) => {
      if (s === 'failed' && this.active && this.active.peerId === peer.remoteId) {
        this.failActive(
          'Could not reach that device on this network. Both devices must be on the ' +
            'same Wi-Fi — sendit never sends files over the internet.',
        );
      }
      this.emit();
    });
  }

  // ── sending ───────────────────────────────────────────────────────────────
  async send(remoteId: string, files: File[]) {
    if (this.active) return;
    const peer = this.peerFor(remoteId);
    const manifest = buildManifest(files);
    const totalBytes = files.reduce((n, f) => n + f.size, 0);
    const transferId = crypto.randomUUID();
    const seq = ++this.seqCounter & 0xffff;

    this.sending.set(transferId, { transferId, seq, files, manifest });
    this.active = {
      id: transferId,
      direction: 'send',
      peerId: remoteId,
      peerName: peer.remote?.peer.name ?? this.remoteName(remoteId),
      peerEmoji: peer.remote?.peer.emoji ?? '📱',
      manifest,
      totalBytes,
      written: 0,
      perFile: new Array<number>(manifest.length).fill(0),
      doneFiles: [],
      status: 'offering',
      bytesPerSecond: 0,
      peakBytesPerSecond: 0,
      etaSeconds: Infinity,
      sas: peer.sas,
      link: pairLabel(peer.stats),
      sinkTier: this.tier,
    };
    this.emit();

    try {
      await withTimeout(
        peer.ready,
        25000,
        'Could not reach that device on this network. Both devices must be on the ' +
          'same Wi-Fi (turn mobile data off if the phone is using it) — sendit never ' +
          'sends files over the internet.',
      );
    } catch (err) {
      this.failActive(err instanceof Error ? err.message : 'Could not connect.');
      return;
    }

    this.active.sas = peer.sas;
    this.active.status = 'awaiting';
    this.emit();

    peer.sendCtrl({
      t: 'offer',
      transferId,
      seq,
      files: manifest,
      totalBytes,
      chunk: peer.chunk,
    });
  }

  /**
   * The product rule: bytes only ever travel over the local network.
   *
   * STUN can still help ICE find a working pair, and it never carries data, but
   * if the pair it settles on is server-reflexive or relayed then the transfer
   * itself would leave the LAN. That is refused rather than allowed to run up
   * someone's mobile data.
   */
  private localPathViolation(peer: Peer): boolean {
    return !!peer.stats && !isDirect(peer.stats);
  }

  private readonly NOT_LOCAL =
    'That connection is not on the local network, so sendit stopped it. ' +
    'Put both devices on the same Wi-Fi — files are never sent over the internet.';

  private async beginSending(peer: Peer, transferId: string, resume?: { index: number; offset: number }) {
    const pending = this.sending.get(transferId);
    if (!pending || !this.active) return;

    if (this.localPathViolation(peer)) {
      peer.sendCtrl({ t: 'cancel', transferId, by: 'sender', reason: 'not-local' });
      this.failActive(this.NOT_LOCAL);
      return;
    }

    const sender = new Sender({
      data: peer.data,
      chunk: peer.chunk,
      seq: pending.seq,
      files: pending.files,
      manifest: pending.manifest,
    });
    pending.sender = sender;

    this.active.status = 'transferring';
    this.meter.reset();
    this.emit();

    try {
      await sender.run(resume ?? { index: 0, offset: 0 });
      if (sender.isCancelled) return;
      peer.sendCtrl({ t: 'done', transferId });
    } catch (err) {
      const te = err instanceof TransferError ? err : new TransferError('protocol');
      peer.sendCtrl({ t: 'error', transferId, code: te.code, message: te.message });
      this.failActive(te.message);
    }
  }

  // ── receiving ─────────────────────────────────────────────────────────────
  /** Call directly from the Accept click — the FSA picker needs that gesture. */
  async accept(): Promise<void> {
    const offer = this.incoming;
    if (!offer) return;
    const peer = this.peers.get(offer.peerId);
    if (!peer) return;

    let sink: Sink;
    try {
      if (this.tier === 'fsa') {
        const fsa = new FsaSink();
        fsa.setDirectory(await FsaSink.pickDirectory());
        sink = fsa;
      } else if (this.tier === 'opfs') {
        sink = new OpfsSink();
      } else {
        peer.sendCtrl({ t: 'decline', transferId: offer.transferId, reason: 'unsupported' });
        this.incoming = null;
        this.notice = 'This browser is too old to receive files. Sending still works.';
        this.emit();
        return;
      }
    } catch {
      // Receiver bailed (dismissed the folder picker, or storage refused).
      // Tell the sender, otherwise it waits on "Waiting for them to accept…"
      // forever with no way back.
      peer.sendCtrl({ t: 'decline', transferId: offer.transferId, reason: 'user' });
      this.incoming = null;
      this.emit();
      return;
    }

    if (this.localPathViolation(peer)) {
      peer.sendCtrl({ t: 'decline', transferId: offer.transferId, reason: 'unsupported' });
      this.incoming = null;
      this.notice = this.NOT_LOCAL;
      this.emit();
      sink.dispose();
      return;
    }

    const chunk = peer.chunk;
    try {
      await sink.prepare(offer.transferId, offer.manifest);
    } catch (err) {
      peer.sendCtrl({ t: 'decline', transferId: offer.transferId, reason: 'storage' });
      this.incoming = null;
      this.notice = err instanceof Error ? err.message : 'Could not prepare storage.';
      this.emit();
      return;
    }

    const receiver = new Receiver({
      sink,
      manifest: offer.manifest,
      chunk,
      seq: this.pendingSeq.get(offer.transferId) ?? 0,
      sendProgress: (written, index, off) =>
        peer.sendCtrl({ t: 'progress', transferId: offer.transferId, written, index, offset: off }),
      onFileDone: (index) => {
        if (this.active) this.active.doneFiles = [...this.active.doneFiles, index];
        this.emit();
      },
      onComplete: () => {
        peer.sendCtrl({ t: 'complete', transferId: offer.transferId });
        this.finishActive();
      },
      onError: (err) => {
        peer.sendCtrl({ t: 'error', transferId: offer.transferId, code: err.code, message: err.message });
        this.failActive(err.message);
      },
    });

    this.receiving.set(offer.transferId, {
      transferId: offer.transferId,
      seq: this.pendingSeq.get(offer.transferId) ?? 0,
      chunk,
      manifest: offer.manifest,
      sink,
      receiver,
    });

    this.active = {
      id: offer.transferId,
      direction: 'receive',
      peerId: offer.peerId,
      peerName: offer.peerName,
      peerEmoji: offer.peerEmoji,
      manifest: offer.manifest,
      totalBytes: offer.totalBytes,
      written: 0,
      perFile: new Array<number>(offer.manifest.length).fill(0),
      doneFiles: [],
      status: 'transferring',
      bytesPerSecond: 0,
      peakBytesPerSecond: 0,
      etaSeconds: Infinity,
      sas: peer.sas,
      link: pairLabel(peer.stats),
      sinkTier: this.tier,
    };
    this.incoming = null;
    this.meter.reset();
    this.emit();

    peer.sendCtrl({ t: 'accept', transferId: offer.transferId });
    await receiver.start();
  }

  decline() {
    const offer = this.incoming;
    if (!offer) return;
    this.peers
      .get(offer.peerId)
      ?.sendCtrl({ t: 'decline', transferId: offer.transferId, reason: 'user' });
    this.incoming = null;
    this.emit();
  }

  private pendingSeq = new Map<string, number>();

  // ── control channel ───────────────────────────────────────────────────────
  private async onCtrl(peer: Peer, msg: Ctrl) {
    switch (msg.t) {
      case 'offer': {
        if (this.active || this.incoming) {
          peer.sendCtrl({ t: 'decline', transferId: msg.transferId, reason: 'busy' });
          return;
        }
        this.pendingSeq.set(msg.transferId, msg.seq);
        this.incoming = {
          transferId: msg.transferId,
          peerId: peer.remoteId,
          peerName: peer.remote?.peer.name ?? 'Device',
          peerEmoji: peer.remote?.peer.emoji ?? '📱',
          manifest: msg.files,
          totalBytes: msg.totalBytes,
          sas: peer.sas,
        };
        this.emit();
        break;
      }

      case 'accept':
        await this.beginSending(peer, msg.transferId, msg.resume);
        break;

      case 'decline': {
        const reasons: Record<string, string> = {
          user: 'Declined.',
          storage: 'Not enough space on the other device.',
          busy: 'That device is busy with another transfer.',
          unsupported: "That device's browser can't receive files.",
        };
        this.endActive('cancelled', reasons[msg.reason] ?? 'Declined.');
        break;
      }

      case 'progress': {
        const pending = this.sending.get(msg.transferId);
        pending?.sender?.noteAck(msg.written);
        if (this.active?.id === msg.transferId && this.active.direction === 'send') {
          this.active.written = msg.written;
          this.active.perFile[msg.index] = msg.offset;
        }
        break;
      }

      case 'done':
        // Receiver decides completion; nothing to do but wait for its 'complete'.
        break;

      case 'complete':
        if (this.active?.direction === 'send') this.finishActive();
        break;

      case 'cancel':
        this.cancelLocal(msg.transferId);
        this.endActive('cancelled', msg.by === 'sender' ? 'Sender cancelled.' : 'Receiver cancelled.');
        break;

      case 'resume': {
        await this.beginSending(peer, msg.transferId, { index: msg.index, offset: msg.offset });
        break;
      }

      case 'error':
        // transferId is optional on this variant — a peer may report a failure
        // that isn't tied to a specific transfer.
        if (msg.transferId) this.cancelLocal(msg.transferId);
        this.failActive(friendlyMessage(msg.code, msg.message));
        break;
    }
  }

  // ── transfer state ────────────────────────────────────────────────────────
  cancel() {
    const a = this.active;
    if (!a) return;
    this.peers
      .get(a.peerId)
      ?.sendCtrl({ t: 'cancel', transferId: a.id, by: a.direction === 'send' ? 'sender' : 'receiver' });
    this.cancelLocal(a.id);
    this.endActive('cancelled', 'Cancelled.');
  }

  private cancelLocal(transferId: string) {
    this.sending.get(transferId)?.sender?.cancel();
    this.sending.delete(transferId);
    const rx = this.receiving.get(transferId);
    if (rx) {
      rx.receiver.cancel();
      void rx.sink.abort();
      rx.sink.dispose();
      this.receiving.delete(transferId);
    }
  }

  private finishActive() {
    if (!this.active) return;
    this.active.status = 'complete';
    this.active.written = this.active.totalBytes;
    const rx = this.receiving.get(this.active.id);
    if (rx) {
      rx.receiver.dispose();
      this.receiving.delete(this.active.id);
      if (this.tier === 'opfs') this.staged = listStagedTransfers();
    }
    this.sending.delete(this.active.id);
    this.emit();
  }

  private failActive(message: string) {
    if (!this.active) return;
    this.cancelLocal(this.active.id);
    this.active.status = 'error';
    this.active.error = message;
    this.emit();
  }

  private endActive(status: TransferStatus, message: string) {
    if (!this.active) return;
    this.active.status = status;
    this.active.error = message;
    this.emit();
  }

  dismissActive() {
    this.active = null;
    this.notice = null;
    this.emit();
  }

  dismissNotice() {
    this.notice = null;
    this.emit();
  }

  refreshStaged() {
    this.staged = listStagedTransfers();
    this.emit();
  }

  /** Rename this device and tell everyone on the network right away. */
  async updateIdentity(self: PeerInfo) {
    this.self = self;
    await this.transport?.updateIdentity(self);
    this.emit();
  }

  // ── pairing code ──────────────────────────────────────────────────────────
  async joinCode(code: string) {
    await this.transport?.joinCode(code);
    this.emit();
  }

  async leaveCode() {
    await this.transport?.leaveCode();
    this.emit();
  }

  // ── offline QR pairing ────────────────────────────────────────────────────
  async createOfflineOffer(): Promise<string> {
    this.offlinePeer?.close();
    const peer = new Peer({
      remoteId: 'offline',
      self: this.self,
      selfSink: this.tier,
      polite: true,
      mode: 'manual',
      config: OFFLINE_CFG,
    });
    this.offlinePeer = peer;
    this.wirePeer(peer);
    const sdp = await peer.createManualOffer();
    return encodeSignalToText(sdp, 'offer', this.self.name);
  }

  /** Scanned the other device's offer: returns our answer payload. */
  async answerOffline(text: string): Promise<string> {
    const { type, sdp, name } = decodeSignalFromText(text);
    if (type !== 'offer') throw new Error('That code is an answer, not an invite.');
    this.offlinePeer?.close();
    const peer = new Peer({
      remoteId: 'offline',
      self: this.self,
      selfSink: this.tier,
      polite: false,
      mode: 'manual',
      config: OFFLINE_CFG,
    });
    this.offlinePeer = peer;
    this.wirePeer(peer);
    this.registerOffline(peer, name);
    const answer = await peer.acceptManualOffer(sdp);
    return encodeSignalToText(answer, 'answer', this.self.name);
  }

  /** Scanned the answer back on the inviting device. */
  async completeOffline(text: string): Promise<void> {
    const { type, sdp, name } = decodeSignalFromText(text);
    if (type !== 'answer') throw new Error('That code is an invite, not an answer.');
    const peer = this.offlinePeer;
    if (!peer) throw new Error('Start over — the invite expired.');
    this.registerOffline(peer, name);
    await peer.acceptManualAnswer(sdp);
  }

  private registerOffline(peer: Peer, name: string) {
    this.peers.set('offline', peer);
    const duplicate = this.remotes.some(
      (r) => r.peerId !== 'offline' && r.name === name && r.via === 'network',
    );
    if (!duplicate && !this.remotes.some((r) => r.peerId === 'offline')) {
      this.remotes = [
        ...this.remotes,
        {
          peerId: 'offline',
          name: name || 'Paired device',
          emoji: '🔗',
          device: 'phone',
          os: '',
          browser: '',
          model: '',
          modelConfidence: 'guess',
          via: 'code',
        },
      ];
    }
    this.emit();
  }

  offlineReady(): Promise<void> {
    if (!this.offlinePeer) return Promise.reject(new Error('no offline peer'));
    return withTimeout(
      this.offlinePeer.ready,
      60000,
      'The other device did not connect in time. Start over and keep both codes on screen.',
    );
  }

  // ── snapshot ──────────────────────────────────────────────────────────────
  private remoteName(peerId: string) {
    return this.remotes.find((r) => r.peerId === peerId)?.name ?? 'Device';
  }

  private startTicker() {
    // 4 Hz: fast enough to feel live, slow enough that React never sees a chunk.
    this.tick = setInterval(() => {
      const a = this.active;
      if (!a || a.status !== 'transferring') return;
      const rx = this.receiving.get(a.id);
      if (rx) {
        a.written = rx.receiver.written;
        a.perFile = [...rx.receiver.perFile];
      }
      a.bytesPerSecond = this.meter.sample(a.written);
      a.peakBytesPerSecond = this.meter.peak;
      a.etaSeconds = this.meter.eta(Math.max(0, a.totalBytes - a.written));
      const peer = this.peers.get(a.peerId);
      if (peer) {
        a.link = pairLabel(peer.stats);
        if (!a.sas.length) a.sas = peer.sas;
        if (this.localPathViolation(peer)) {
          peer.sendCtrl({
            t: 'cancel',
            transferId: a.id,
            by: a.direction === 'send' ? 'sender' : 'receiver',
            reason: 'not-local',
          });
          this.cancelLocal(a.id);
          this.failActive(this.NOT_LOCAL);
          return;
        }
      }
      this.emit();
    }, 250);
  }

  snapshot(): EngineSnapshot {
    return {
      ready: !!this.self,
      peers: this.remotes,
      roomId: this.transport?.roomId ?? null,
      signaling: this.signaling,
      signalingReason: this.signalingReason,
      online: this.online,
      tier: this.tier,
      active: this.active ? { ...this.active } : null,
      incoming: this.incoming,
      staged: this.staged,
      code: this.transport?.activeCode ?? null,
      notice: this.notice,
    };
  }

  private emit() {
    this.changed.emit(this.snapshot());
  }

  debugPeer(peerId: string) {
    return this.peers.get(peerId) ?? null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(message)), ms)),
  ]);
}
