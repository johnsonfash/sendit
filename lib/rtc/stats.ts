export interface PairStats {
  localType: string;
  remoteType: string;
  localAddress: string;
  remoteAddress: string;
  protocol: string;
  rttMs: number | null;
  bytesSent: number;
  bytesReceived: number;
}

/** "direct" when both ends are host candidates — i.e. genuinely peer-to-peer on the LAN. */
const LOCAL_TYPES = new Set(['host', 'prflx']);

/**
 * Both ends on a local interface. `prflx` counts: peer-reflexive candidates are
 * discovered from each other's traffic, not from a server, so they are still
 * the LAN. Only `srflx` (needs STUN) and `relay` (needs TURN) mean the internet,
 * and with no ICE servers configured neither can occur.
 */
export function isDirect(s: PairStats | null): boolean {
  return !!s && LOCAL_TYPES.has(s.localType) && LOCAL_TYPES.has(s.remoteType);
}

export function pairLabel(s: PairStats | null): string {
  if (!s) return 'connecting';
  if (isDirect(s)) return 'direct';
  if (s.localType === 'relay' || s.remoteType === 'relay') return 'relayed';
  // Peers only ever see each other when they share a public IP, so a
  // server-reflexive pair is the two of them hairpinning through their own
  // router — still no third party in the data path.
  return 'via your router';
}

/**
 * True when the two devices never found each other on the LAN, so the bytes are
 * going out to the internet and back. On a phone that means mobile data, and a
 * speed set by the uplink rather than by Wi-Fi — worth saying out loud rather
 * than hiding behind a small chip.
 */
export function usesInternet(s: PairStats | null): boolean {
  return !!s && !isDirect(s);
}

export async function readPairStats(pc: RTCPeerConnection): Promise<PairStats | null> {
  let report: RTCStatsReport;
  try {
    report = await pc.getStats();
  } catch {
    return null;
  }

  type Candidate = { candidateType?: string; address?: string; ip?: string; protocol?: string };
  const candidates = new Map<string, Candidate>();
  let pair:
    | {
        localCandidateId?: string;
        remoteCandidateId?: string;
        currentRoundTripTime?: number;
        bytesSent?: number;
        bytesReceived?: number;
      }
    | undefined;

  report.forEach((raw) => {
    const s = raw as unknown as { type: string; id: string; state?: string; nominated?: boolean };
    if (s.type === 'local-candidate' || s.type === 'remote-candidate') {
      candidates.set(s.id, raw as unknown as Candidate);
    } else if (s.type === 'candidate-pair' && s.state === 'succeeded') {
      // Prefer the nominated pair; otherwise take any succeeded one.
      const p = raw as unknown as typeof pair & { nominated?: boolean };
      if (!pair || s.nominated) pair = p;
    }
  });

  if (!pair) return null;
  const local = pair.localCandidateId ? candidates.get(pair.localCandidateId) : undefined;
  const remote = pair.remoteCandidateId ? candidates.get(pair.remoteCandidateId) : undefined;

  return {
    localType: local?.candidateType ?? '?',
    remoteType: remote?.candidateType ?? '?',
    localAddress: local?.address ?? local?.ip ?? '?',
    remoteAddress: remote?.address ?? remote?.ip ?? '?',
    protocol: local?.protocol ?? '?',
    rttMs:
      typeof pair.currentRoundTripTime === 'number'
        ? Math.round(pair.currentRoundTripTime * 1000)
        : null,
    bytesSent: pair.bytesSent ?? 0,
    bytesReceived: pair.bytesReceived ?? 0,
  };
}
