'use client';

import { SAS_EMOJI } from '../names';
import { Ctrl, PROTO, chunkFor, decodeFrame, type Frame } from '../transfer/protocol';
import { Emitter, type ConnState, type SignalMsg } from '../signaling/types';
import type { PeerInfo } from '../identity';
import type { SinkTier } from '../env';
import { readPairStats, type PairStats } from './stats';

/**
 * STUN is needed, TURN is not — and that distinction is the whole guarantee.
 *
 * STUN only tells a browser its own public address. It never carries file data.
 * We need it because plenty of routers filter mDNS multicast between clients,
 * and without it two devices on the SAME Wi-Fi can fail to resolve each other's
 * `.local` candidates and never connect at all.
 *
 * TURN is the one that would relay bytes through a third-party server, and it
 * is deliberately absent. With no TURN configured the data path is always
 * device-to-device: either straight across the LAN, or hairpinned through the
 * router the two devices share. It can never traverse the open internet.
 */
export const ONLINE_CFG: RTCConfiguration = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }],
  bundlePolicy: 'max-bundle',
};

export const OFFLINE_CFG: RTCConfiguration = { iceServers: [], bundlePolicy: 'max-bundle' };

export interface Hello {
  peer: PeerInfo;
  maxMessageSize: number;
  sink: SinkTier;
  proto: number;
}

export type PeerMode = 'trickle' | 'manual';

export interface PeerOpts {
  remoteId: string;
  self: PeerInfo;
  selfSink: SinkTier;
  polite: boolean;
  mode: PeerMode;
  config: RTCConfiguration;
  /** Only used in 'trickle' mode. */
  signal?: (msg: SignalMsg) => void;
}

/**
 * One WebRTC connection to one remote device, reused for any number of
 * transfers in either direction. Two externally-negotiated data channels:
 * `ctrl` (JSON) and `data` (binary frames).
 */
export class Peer {
  readonly remoteId: string;
  readonly self: PeerInfo;
  readonly mode: PeerMode;
  readonly pc: RTCPeerConnection;
  readonly ctrl: RTCDataChannel;
  readonly data: RTCDataChannel;

  readonly onCtrl = new Emitter<Ctrl>();
  readonly onFrame = new Emitter<Frame>();
  readonly onState = new Emitter<ConnState>();
  readonly onHello = new Emitter<Hello>();

  remote: Hello | null = null;
  chunk = 0;
  sas: string[] = [];
  stats: PairStats | null = null;
  state: ConnState = 'connecting';

  private polite: boolean;
  private selfSink: SinkTier;
  private signal?: (msg: SignalMsg) => void;
  private makingOffer = false;
  private ignoreOffer = false;
  private closed = false;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openResolve!: () => void;
  private openReject!: (e: Error) => void;

  /** Resolves when both channels are open and the remote `hello` has arrived. */
  readonly ready: Promise<void>;

  constructor(opts: PeerOpts) {
    this.remoteId = opts.remoteId;
    this.self = opts.self;
    this.selfSink = opts.selfSink;
    this.polite = opts.polite;
    this.mode = opts.mode;
    this.signal = opts.signal;

    this.pc = new RTCPeerConnection(opts.config);

    this.ctrl = this.pc.createDataChannel('ctrl', { negotiated: true, id: 0, ordered: true });
    this.data = this.pc.createDataChannel('data', { negotiated: true, id: 1, ordered: true });
    this.ctrl.binaryType = 'arraybuffer';
    this.data.binaryType = 'arraybuffer'; // Firefox defaults to 'blob'

    this.ready = new Promise<void>((res, rej) => {
      this.openResolve = res;
      this.openReject = rej;
    });

    this.wireChannels();
    this.wirePeerConnection();
  }

  // ── Channel plumbing ──────────────────────────────────────────────────────
  private wireChannels() {
    const maybeOpen = () => {
      if (this.ctrl.readyState === 'open' && this.data.readyState === 'open') this.sendHello();
    };
    this.ctrl.onopen = maybeOpen;
    this.data.onopen = maybeOpen;

    this.ctrl.onmessage = (ev: MessageEvent) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data));
      } catch {
        console.warn('[sendit] ctrl: bad JSON');
        return;
      }
      const res = Ctrl.safeParse(parsed);
      if (!res.success) {
        console.warn('[sendit] ctrl: schema rejected', res.error.issues[0]?.message);
        return;
      }
      const msg = res.data;
      if (msg.t === 'hello') {
        const hello: Hello = {
          peer: msg.peer,
          maxMessageSize: msg.maxMessageSize,
          sink: msg.sink,
          proto: msg.proto,
        };
        this.remote = hello;
        const localMax = this.pc.sctp?.maxMessageSize ?? 0;
        const negotiated = Math.min(localMax || Infinity, msg.maxMessageSize || Infinity);
        this.chunk = chunkFor(Number.isFinite(negotiated) ? negotiated : 0);
        void this.computeSas();
        this.setState('connected');
        this.onHello.emit(hello);
        this.openResolve();
        return;
      }
      this.onCtrl.emit(msg);
    };

    this.data.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      const frame = decodeFrame(ev.data);
      if (frame) this.onFrame.emit(frame);
    };

    const onClose = () => {
      if (!this.closed) this.setState('reconnecting');
    };
    this.ctrl.onclose = onClose;
    this.data.onclose = onClose;
  }

  private sendHello() {
    this.sendCtrl({
      t: 'hello',
      peer: this.self,
      maxMessageSize: this.pc.sctp?.maxMessageSize ?? 0,
      sink: this.selfSink,
      proto: PROTO,
    });
  }

  // ── Negotiation ───────────────────────────────────────────────────────────
  private wirePeerConnection() {
    if (this.mode === 'trickle') {
      this.pc.onnegotiationneeded = async () => {
        try {
          this.makingOffer = true;
          await this.pc.setLocalDescription();
          const sdp = this.pc.localDescription?.sdp;
          if (sdp) this.signal?.({ type: 'offer', sdp });
        } catch (err) {
          console.warn('[sendit] negotiation failed', err);
        } finally {
          this.makingOffer = false;
        }
      };
      this.pc.onicecandidate = ({ candidate }) => {
        this.signal?.({ type: 'candidate', candidate: candidate ? candidate.toJSON() : null });
      };
    }

    this.pc.oniceconnectionstatechange = () => {
      if (this.pc.iceConnectionState === 'failed') {
        try {
          this.pc.restartIce();
        } catch {
          /* not supported everywhere */
        }
      }
    };

    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState;
      if (s === 'connected') {
        this.clearDisconnectTimer();
        if (this.remote) this.setState('connected');
        this.startStats();
      } else if (s === 'disconnected') {
        this.setState('reconnecting');
        this.clearDisconnectTimer();
        this.disconnectTimer = setTimeout(() => {
          if (this.pc.connectionState === 'disconnected') {
            try {
              this.pc.restartIce();
            } catch {
              /* ignore */
            }
          }
        }, 3000);
      } else if (s === 'failed') {
        this.setState('failed');
        this.openReject(new Error('connection failed'));
      } else if (s === 'closed') {
        this.stopStats();
      }
    };
  }

  /** Trickle mode: feed a signalling message in. Implements perfect negotiation. */
  async handleSignal(msg: SignalMsg) {
    if (this.closed) return;
    try {
      if (msg.type === 'offer' || msg.type === 'answer') {
        const description = { type: msg.type, sdp: msg.sdp } as RTCSessionDescriptionInit;
        const offerCollision =
          msg.type === 'offer' && (this.makingOffer || this.pc.signalingState !== 'stable');
        this.ignoreOffer = !this.polite && offerCollision;
        if (this.ignoreOffer) return;
        await this.pc.setRemoteDescription(description);
        if (msg.type === 'offer') {
          await this.pc.setLocalDescription();
          const sdp = this.pc.localDescription?.sdp;
          if (sdp) this.signal?.({ type: 'answer', sdp });
        }
      } else if (msg.type === 'candidate') {
        if (!msg.candidate) return; // end-of-candidates
        try {
          await this.pc.addIceCandidate(msg.candidate);
        } catch (err) {
          if (!this.ignoreOffer) console.warn('[sendit] addIceCandidate', err);
        }
      } else if (msg.type === 'bye') {
        this.close();
      }
    } catch (err) {
      console.warn('[sendit] handleSignal', err);
    }
  }

  // ── Manual (QR) mode ──────────────────────────────────────────────────────
  /** Create an offer and wait for ICE gathering, so the QR carries candidates. */
  async createManualOffer(timeoutMs = 3000): Promise<string> {
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this.waitForGathering(timeoutMs);
    return this.pc.localDescription!.sdp;
  }

  async acceptManualOffer(sdp: string, timeoutMs = 3000): Promise<string> {
    await this.pc.setRemoteDescription({ type: 'offer', sdp });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this.waitForGathering(timeoutMs);
    return this.pc.localDescription!.sdp;
  }

  async acceptManualAnswer(sdp: string): Promise<void> {
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
  }

  private waitForGathering(timeoutMs: number): Promise<void> {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      };
      const check = () => {
        if (this.pc.iceGatheringState === 'complete') done();
      };
      const timer = setTimeout(done, timeoutMs);
      this.pc.addEventListener('icegatheringstatechange', check);
    });
  }

  // ── Short authentication string (PLAN §14) ────────────────────────────────
  private async computeSas() {
    try {
      const local = fingerprintOf(this.pc.localDescription?.sdp);
      const remote = fingerprintOf(this.pc.remoteDescription?.sdp);
      if (!local || !remote) return;
      const material = [local, remote].sort().join('|');
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
      const bytes = new Uint8Array(digest);
      this.sas = [0, 1, 2, 3].map((i) => SAS_EMOJI[bytes[i]! % SAS_EMOJI.length]!);
    } catch {
      this.sas = [];
    }
  }

  // ── Misc ──────────────────────────────────────────────────────────────────
  sendCtrl(msg: Ctrl) {
    if (this.ctrl.readyState !== 'open') return;
    try {
      this.ctrl.send(JSON.stringify(msg));
    } catch (err) {
      console.warn('[sendit] sendCtrl', err);
    }
  }

  private setState(s: ConnState) {
    if (this.state === s) return;
    this.state = s;
    this.onState.emit(s);
  }

  private startStats() {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(async () => {
      this.stats = await readPairStats(this.pc);
    }, 1000);
  }

  private stopStats() {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
  }

  private clearDisconnectTimer() {
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }

  close(sendBye = true) {
    if (this.closed) return;
    this.closed = true;
    if (sendBye && this.mode === 'trickle') this.signal?.({ type: 'bye' });
    this.stopStats();
    this.clearDisconnectTimer();
    this.onCtrl.clear();
    this.onFrame.clear();
    this.onHello.clear();
    try {
      this.ctrl.close();
      this.data.close();
      this.pc.close();
    } catch {
      /* already torn down */
    }
    this.setState('idle');
    this.onState.clear();
  }
}

export function fingerprintOf(sdp: string | undefined): string | null {
  if (!sdp) return null;
  const m = /^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/m.exec(sdp);
  return m ? m[1]!.toUpperCase() : null;
}
