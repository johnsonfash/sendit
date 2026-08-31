'use client';

import type * as AblyTypes from 'ably';
import type { PeerInfo } from '../identity';
import { Emitter, SignalMsg, type ConnState, type RemotePeer, type SignalingTransport } from './types';

export class SignalingUnavailable extends Error {
  constructor(
    message: string,
    readonly reason: 'unconfigured' | 'offline' | 'failed',
  ) {
    super(message);
    this.name = 'SignalingUnavailable';
  }
}

interface TokenResponse {
  tokenRequest?: AblyTypes.TokenRequest;
  peerId: string;
  roomId: string;
  ipFamily: 'v4' | 'v6';
  error?: string;
  message?: string;
}

export class AblySignaling implements SignalingTransport {
  self: PeerInfo;
  roomId: string | null = null;
  ipFamily: 'v4' | 'v6' | null = null;

  private client: AblyTypes.Realtime | null = null;
  private roomChannel: AblyTypes.RealtimeChannel | null = null;
  private codeChannel: AblyTypes.RealtimeChannel | null = null;
  private inbox: AblyTypes.RealtimeChannel | null = null;
  private code: string | null = null;
  private members = new Map<string, RemotePeer>();

  private peersEmitter = new Emitter<RemotePeer[]>();
  private signalEmitter = new Emitter<{ from: string; msg: SignalMsg }>();
  private stateEmitter = new Emitter<ConnState>();

  constructor(self: PeerInfo) {
    this.self = self;
  }

  onPeers(cb: (peers: RemotePeer[]) => void) {
    return this.peersEmitter.on(cb);
  }
  onSignal(cb: (from: string, msg: SignalMsg) => void) {
    return this.signalEmitter.on(({ from, msg }) => cb(from, msg));
  }
  onState(cb: (s: ConnState) => void) {
    return this.stateEmitter.on(cb);
  }

  private async fetchToken(): Promise<TokenResponse> {
    const res = await fetch('/api/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: this.self.peerId }),
    });
    const json = (await res.json()) as TokenResponse;
    if (!res.ok || !json.tokenRequest) {
      throw new SignalingUnavailable(
        json.message || 'Signaling is unavailable.',
        json.error === 'signaling_unconfigured' ? 'unconfigured' : 'failed',
      );
    }
    return json;
  }

  async start(): Promise<void> {
    if (this.client) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new SignalingUnavailable('No internet connection.', 'offline');
    }

    const first = await this.fetchToken();
    this.roomId = first.roomId;
    this.ipFamily = first.ipFamily;

    const Ably = await import('ably');
    let pending: AblyTypes.TokenRequest | null = first.tokenRequest ?? null;

    this.client = new Ably.Realtime({
      clientId: this.self.peerId,
      echoMessages: false,
      authCallback: (_params, callback) => {
        if (pending) {
          const t = pending;
          pending = null;
          callback(null, t);
          return;
        }
        this.fetchToken()
          .then((r) => {
            this.roomId = r.roomId;
            callback(null, r.tokenRequest!);
          })
          .catch((err: Error) => callback(err.message, null));
      },
    });

    this.client.connection.on((change) => {
      const s = change.current;
      if (s === 'connected') this.stateEmitter.emit('connected');
      else if (s === 'connecting') this.stateEmitter.emit('connecting');
      else if (s === 'disconnected' || s === 'suspended') this.stateEmitter.emit('reconnecting');
      else if (s === 'failed' || s === 'closed') this.stateEmitter.emit('failed');
    });

    // Our private inbox for SDP/ICE.
    this.inbox = this.client.channels.get(`peer:${this.self.peerId}`);
    await this.inbox.subscribe('s', (m) => {
      const from = typeof m.clientId === 'string' ? m.clientId : '';
      const parsed = SignalMsg.safeParse(m.data);
      if (!from || from === this.self.peerId) return;
      if (!parsed.success) {
        console.warn('[sendit] bad signal payload', parsed.error.issues[0]?.message);
        return;
      }
      this.signalEmitter.emit({ from, msg: parsed.data });
    });

    this.roomChannel = this.client.channels.get(`room:${this.roomId}`);
    await this.joinPresence(this.roomChannel, 'network');
  }

  private async joinPresence(channel: AblyTypes.RealtimeChannel, via: 'network' | 'code') {
    // Apply the event stream directly. Re-fetching the whole member list on
    // every join and leave added a network round trip to something the
    // websocket had already told us, which is why devices took seconds to
    // appear and lingered after they left.
    await channel.presence.subscribe(['enter', 'present', 'update'], (m) => {
      const peer = this.toPeer(m, via);
      if (peer) {
        this.members.set(peer.peerId, peer);
        this.emitPeers();
      }
    });
    await channel.presence.subscribe('leave', (m) => {
      const id = (m.data as Partial<PeerInfo> | undefined)?.peerId || m.clientId;
      if (id && this.members.delete(id)) this.emitPeers();
    });
    await channel.presence.enter(this.presenceData());
    void this.refreshPeers();
  }

  private toPeer(m: AblyTypes.PresenceMessage, via: 'network' | 'code'): RemotePeer | null {
    const d = m.data as Partial<PeerInfo> | undefined;
    const id = d?.peerId || m.clientId;
    if (!id || id === this.self.peerId) return null;
    return {
      peerId: id,
      name: d?.name || 'Device',
      emoji: d?.emoji || '💻',
      device: d?.device || 'desktop',
      os: d?.os || '',
      browser: d?.browser || '',
      model: d?.model || '',
      modelConfidence: d?.modelConfidence || 'guess',
      via,
    };
  }

  private emitPeers() {
    this.peersEmitter.emit([...this.members.values()]);
  }

  /** Broadcast a changed display name to every room we are present in. */
  async updateIdentity(self: PeerInfo) {
    this.self = self;
    const data = this.presenceData();
    for (const ch of [this.roomChannel, this.codeChannel]) {
      try {
        await ch?.presence.update(data);
      } catch {
        /* presence re-enters on reconnect anyway */
      }
    }
  }

  private presenceData() {
    const { peerId, name, emoji, device, os, browser, model, modelConfidence } = this.self;
    return { peerId, name, emoji, device, os, browser, model, modelConfidence };
  }

  /** One-off reconciliation, for initial sync and after leaving a code room. */
  private async refreshPeers() {
    const seen = new Map<string, RemotePeer>();
    const collect = async (ch: AblyTypes.RealtimeChannel | null, via: 'network' | 'code') => {
      if (!ch) return;
      let members: AblyTypes.PresenceMessage[] = [];
      try {
        members = await ch.presence.get();
      } catch {
        return;
      }
      for (const m of members) {
        const d = m.data as Partial<PeerInfo> | undefined;
        const id = d?.peerId || m.clientId;
        if (!id || id === this.self.peerId) continue;
        // A peer found on the network room wins over the same peer via code.
        if (seen.has(id) && seen.get(id)!.via === 'network') continue;
        seen.set(id, {
          peerId: id,
          name: d?.name || 'Device',
          emoji: d?.emoji || '💻',
          device: d?.device || 'desktop',
          os: d?.os || '',
          browser: d?.browser || '',
          model: d?.model || '',
          modelConfidence: d?.modelConfidence || 'guess',
          via,
        });
      }
    };
    await collect(this.roomChannel, 'network');
    await collect(this.codeChannel, 'code');
    this.members = seen;
    this.emitPeers();
  }

  async joinCode(code: string): Promise<void> {
    if (!this.client) throw new SignalingUnavailable('Not connected.', 'failed');
    await this.leaveCode();
    this.code = code;
    this.codeChannel = this.client.channels.get(`room:c${code}`);
    await this.joinPresence(this.codeChannel, 'code');
  }

  async leaveCode(): Promise<void> {
    const ch = this.codeChannel;
    this.codeChannel = null;
    this.code = null;
    if (!ch) return;
    try {
      await ch.presence.leave();
      ch.presence.unsubscribe();
      ch.unsubscribe();
      this.client?.channels.release(ch.name);
    } catch {
      /* best effort */
    }
    await this.refreshPeers();
  }

  get activeCode() {
    return this.code;
  }

  async send(to: string, msg: SignalMsg): Promise<void> {
    if (!this.client) return;
    const ch = this.client.channels.get(`peer:${to}`);
    await ch.publish('s', msg);
  }

  async stop(): Promise<void> {
    try {
      await this.leaveCode();
      if (this.roomChannel) await this.roomChannel.presence.leave();
    } catch {
      /* best effort */
    }
    this.client?.close();
    this.client = null;
    this.roomChannel = null;
    this.inbox = null;
    this.peersEmitter.clear();
    this.signalEmitter.clear();
    this.stateEmitter.clear();
  }
}

/** Six-digit pairing code, avoiding a leading zero so it reads cleanly. */
export function makeCode(): string {
  const n = 100000 + Math.floor(crypto.getRandomValues(new Uint32Array(1))[0]! % 900000);
  return String(n);
}
