import { z } from 'zod';
import type { PeerInfo } from '../identity';

export type { PeerInfo };

/** A peer as shown in the UI, plus how we learned about it. */
export interface RemotePeer extends PeerInfo {
  via: 'network' | 'code';
}

export const SignalMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('offer'), sdp: z.string().max(64000) }),
  z.object({ type: z.literal('answer'), sdp: z.string().max(64000) }),
  z.object({
    type: z.literal('candidate'),
    candidate: z
      .object({
        candidate: z.string().max(1000).optional(),
        sdpMid: z.string().nullable().optional(),
        sdpMLineIndex: z.number().nullable().optional(),
        usernameFragment: z.string().nullable().optional(),
      })
      .nullable(),
  }),
  z.object({ type: z.literal('bye') }),
]);
export type SignalMsg = z.infer<typeof SignalMsg>;

export type ConnState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

export interface SignalingTransport {
  readonly self: PeerInfo;
  /** Room the transport joined, for display/debug. */
  readonly roomId: string | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Fires with a full snapshot of currently visible peers (never includes self). */
  onPeers(cb: (peers: RemotePeer[]) => void): () => void;
  onSignal(cb: (from: string, msg: SignalMsg) => void): () => void;
  onState(cb: (s: ConnState) => void): () => void;
  send(to: string, msg: SignalMsg): Promise<void>;
  joinCode(code: string): Promise<void>;
  leaveCode(): Promise<void>;
}

/** Tiny typed event emitter used by the transports and the engine. */
export class Emitter<T> {
  private listeners = new Set<(v: T) => void>();
  on(cb: (v: T) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit(v: T) {
    for (const cb of [...this.listeners]) {
      try {
        cb(v);
      } catch (err) {
        console.warn('[linkit] listener threw', err);
      }
    }
  }
  clear() {
    this.listeners.clear();
  }
}
