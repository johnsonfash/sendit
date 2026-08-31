/**
 * Compact SDP codec for offline (QR) pairing — PLAN §9.3 / §9.4.
 *
 * A raw data-channel SDP is 1.5–4 KB, which needs a QR version ~40 that phone
 * cameras struggle with. We carry only what the far side cannot regenerate
 * (ufrag, pwd, DTLS fingerprint, setup role, SCTP params, candidates) and
 * rebuild the rest from a fixed template. Typical payload: 120–200 bytes.
 */

export const QR_VERSION = 1;

export interface CompactSignal {
  isAnswer: boolean;
  setupPassive: boolean;
  ufrag: string;
  pwd: string;
  fingerprint: Uint8Array; // 32 raw bytes
  sctpPort: number;
  maxMessageSize: number;
  name: string;
  candidates: CompactCandidate[];
}

export interface CompactCandidate {
  type: 'host' | 'srflx';
  address: string;
  port: number;
  priority: number;
}

const MAX_CANDIDATES = 6;

// ─── byte buffer helpers ─────────────────────────────────────────────────────
class Writer {
  private parts: number[] = [];
  u8(v: number) {
    this.parts.push(v & 0xff);
  }
  u16(v: number) {
    this.parts.push((v >>> 8) & 0xff, v & 0xff);
  }
  u32(v: number) {
    this.parts.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }
  bytes(b: ArrayLike<number>) {
    for (let i = 0; i < b.length; i++) this.parts.push(b[i]! & 0xff);
  }
  lenPrefixed(b: ArrayLike<number>) {
    this.u8(b.length);
    this.bytes(b);
  }
  finish(): Uint8Array {
    return new Uint8Array(this.parts);
  }
}

class Reader {
  private i = 0;
  constructor(private buf: Uint8Array) {}
  get remaining() {
    return this.buf.length - this.i;
  }
  u8(): number {
    if (this.i >= this.buf.length) throw new Error('truncated');
    return this.buf[this.i++]!;
  }
  u16(): number {
    return (this.u8() << 8) | this.u8();
  }
  u32(): number {
    return ((this.u8() << 24) | (this.u8() << 16) | (this.u8() << 8) | this.u8()) >>> 0;
  }
  bytes(n: number): Uint8Array {
    if (this.i + n > this.buf.length) throw new Error('truncated');
    const out = this.buf.subarray(this.i, this.i + n);
    this.i += n;
    return out;
  }
  lenPrefixed(): Uint8Array {
    return this.bytes(this.u8());
  }
}

// ─── base64url ───────────────────────────────────────────────────────────────
export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ─── address encoding ────────────────────────────────────────────────────────
const KIND_IPV4 = 0;
const KIND_IPV6 = 1;
const KIND_MDNS = 2;
const KIND_STR = 3;

const RE_IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const RE_MDNS = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.local$/i;

function parseIPv4(s: string): Uint8Array | null {
  const m = RE_IPV4.exec(s);
  if (!m) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const v = Number(m[i + 1]);
    if (v > 255) return null;
    out[i] = v;
  }
  return out;
}

const formatIPv4 = (b: Uint8Array) => `${b[0]}.${b[1]}.${b[2]}.${b[3]}`;

function parseIPv6(s: string): Uint8Array | null {
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const expand = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const g of part.split(':')) {
      if (g === '') return null;
      // trailing IPv4 form, e.g. ::ffff:192.168.1.5
      const v4 = parseIPv4(g);
      if (v4) {
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = expand(halves[0]!);
  const tail = halves.length === 2 ? expand(halves[1]!) : [];
  if (!head || !tail) return null;
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 0 : fill !== 0) return null;
  const groups = [...head, ...new Array<number>(Math.max(0, fill)).fill(0), ...tail];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  groups.forEach((g, i) => {
    out[i * 2] = (g >>> 8) & 0xff;
    out[i * 2 + 1] = g & 0xff;
  });
  return out;
}

function formatIPv6(b: Uint8Array): string {
  const groups: number[] = [];
  for (let i = 0; i < 8; i++) groups.push((b[i * 2]! << 8) | b[i * 2 + 1]!);
  // longest run of zeros -> "::"
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart < 0) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(':');
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${head}::${tail}`;
}

const HEX = '0123456789abcdef';

function parseUuid(s: string): Uint8Array {
  const hex = s.replace(/-/g, '');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function formatUuid(b: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < 16; i++) hex += HEX[(b[i]! >> 4) & 0xf]! + HEX[b[i]! & 0xf]!;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ─── fingerprint ─────────────────────────────────────────────────────────────
function parseFingerprint(s: string): Uint8Array {
  const parts = s.split(':');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(parts[i] ?? '0', 16);
  return out;
}

function formatFingerprint(b: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < 32; i++) parts.push((HEX[(b[i]! >> 4) & 0xf]! + HEX[b[i]! & 0xf]!).toUpperCase());
  return parts.join(':');
}

// ─── SDP -> CompactSignal ────────────────────────────────────────────────────
const RE_CANDIDATE =
  /^a=candidate:(\S+) (\d+) (udp|tcp) (\d+) (\S+) (\d+) typ (host|srflx|prflx|relay)/i;

export function sdpToCompact(sdp: string, type: 'offer' | 'answer', name: string): CompactSignal {
  const line = (re: RegExp) => re.exec(sdp)?.[1] ?? '';
  const ufrag = line(/^a=ice-ufrag:(\S+)/m);
  const pwd = line(/^a=ice-pwd:(\S+)/m);
  const fp = line(/^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/m);
  const setup = line(/^a=setup:(\S+)/m);
  const sctpPort = Number(line(/^a=sctp-port:(\d+)/m) || 5000);
  const maxMessageSize = Number(line(/^a=max-message-size:(\d+)/m) || 0);

  if (!ufrag || !pwd || !fp) throw new Error('SDP missing ICE credentials or fingerprint');

  const candidates: CompactCandidate[] = [];
  for (const raw of sdp.split(/\r?\n/)) {
    const m = RE_CANDIDATE.exec(raw.trim());
    if (!m) continue;
    const transport = m[3]!.toLowerCase();
    const candType = m[7]!.toLowerCase();
    const address = m[5]!;
    if (transport !== 'udp') continue; // TCP candidates are useless here
    if (candType !== 'host' && candType !== 'srflx') continue;
    if (/^fe80:/i.test(address)) continue; // link-local, not routable between devices
    candidates.push({
      type: candType,
      address,
      port: Number(m[6]),
      priority: Number(m[4]) >>> 0,
    });
    if (candidates.length >= MAX_CANDIDATES) break;
  }

  return {
    isAnswer: type === 'answer',
    setupPassive: setup === 'passive',
    ufrag,
    pwd,
    fingerprint: parseFingerprint(fp),
    sctpPort,
    maxMessageSize,
    name: name.slice(0, 32),
    candidates,
  };
}

// ─── CompactSignal <-> bytes ─────────────────────────────────────────────────
export function encodeCompact(sig: CompactSignal): Uint8Array {
  const w = new Writer();
  const enc = new TextEncoder();
  w.u8(QR_VERSION);
  w.u8((sig.isAnswer ? 1 : 0) | (sig.setupPassive ? 2 : 0));
  w.lenPrefixed(enc.encode(sig.ufrag));
  w.lenPrefixed(enc.encode(sig.pwd));
  w.bytes(sig.fingerprint);
  w.u16(sig.sctpPort);
  w.u32(sig.maxMessageSize);

  let nameBytes = enc.encode(sig.name);
  while (nameBytes.length > 255) nameBytes = nameBytes.subarray(0, 255);
  w.lenPrefixed(nameBytes);

  const cands = sig.candidates.slice(0, MAX_CANDIDATES);
  w.u8(cands.length);
  for (const c of cands) {
    w.u8(c.type === 'srflx' ? 1 : 0);
    const v4 = parseIPv4(c.address);
    const mdns = RE_MDNS.exec(c.address);
    if (v4) {
      w.u8(KIND_IPV4);
      w.bytes(v4);
    } else if (mdns) {
      w.u8(KIND_MDNS);
      w.bytes(parseUuid(mdns[1]!));
    } else {
      const v6 = parseIPv6(c.address);
      if (v6) {
        w.u8(KIND_IPV6);
        w.bytes(v6);
      } else {
        w.u8(KIND_STR);
        w.lenPrefixed(enc.encode(c.address));
      }
    }
    w.u16(c.port);
    w.u32(c.priority);
  }
  return w.finish();
}

export function decodeCompact(bytes: Uint8Array): CompactSignal {
  const r = new Reader(bytes);
  const dec = new TextDecoder();
  const version = r.u8();
  if (version !== QR_VERSION) throw new Error(`unsupported QR version ${version}`);
  const flags = r.u8();
  const ufrag = dec.decode(r.lenPrefixed());
  const pwd = dec.decode(r.lenPrefixed());
  const fingerprint = new Uint8Array(r.bytes(32));
  const sctpPort = r.u16();
  const maxMessageSize = r.u32();
  const name = dec.decode(r.lenPrefixed());
  const count = r.u8();

  const candidates: CompactCandidate[] = [];
  for (let i = 0; i < count; i++) {
    const type = r.u8() === 1 ? 'srflx' : 'host';
    const kind = r.u8();
    let address: string;
    if (kind === KIND_IPV4) address = formatIPv4(r.bytes(4));
    else if (kind === KIND_IPV6) address = formatIPv6(r.bytes(16));
    else if (kind === KIND_MDNS) address = `${formatUuid(r.bytes(16))}.local`;
    else address = dec.decode(r.lenPrefixed());
    candidates.push({ type, address, port: r.u16(), priority: r.u32() });
  }

  return {
    isAnswer: (flags & 1) === 1,
    setupPassive: (flags & 2) === 2,
    ufrag,
    pwd,
    fingerprint,
    sctpPort,
    maxMessageSize,
    name,
    candidates,
  };
}

// ─── CompactSignal -> SDP (PLAN §9.4 template) ───────────────────────────────
export function compactToSdp(sig: CompactSignal): { type: 'offer' | 'answer'; sdp: string } {
  const setup = sig.setupPassive ? 'passive' : sig.isAnswer ? 'active' : 'actpass';
  const lines = [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${sig.ufrag}`,
    `a=ice-pwd:${sig.pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${formatFingerprint(sig.fingerprint)}`,
    `a=setup:${setup}`,
    'a=mid:0',
    `a=sctp-port:${sig.sctpPort}`,
  ];
  if (sig.maxMessageSize > 0) lines.push(`a=max-message-size:${sig.maxMessageSize}`);
  sig.candidates.forEach((c, i) => {
    const family = c.address.includes(':') && !RE_MDNS.test(c.address) ? 'IP6' : 'IP4';
    lines.push(
      `a=candidate:${i} 1 udp ${c.priority} ${c.address} ${c.port} typ ${c.type} generation 0`,
    );
    void family;
  });
  lines.push('a=end-of-candidates');
  return { type: sig.isAnswer ? 'answer' : 'offer', sdp: lines.join('\r\n') + '\r\n' };
}

// ─── Top-level helpers used by the UI ────────────────────────────────────────
export function encodeSignalToText(sdp: string, type: 'offer' | 'answer', name: string): string {
  return toBase64Url(encodeCompact(sdpToCompact(sdp, type, name)));
}

export function decodeSignalFromText(text: string): {
  type: 'offer' | 'answer';
  sdp: string;
  name: string;
} {
  const payload = extractPayload(text);
  const sig = decodeCompact(fromBase64Url(payload));
  const { type, sdp } = compactToSdp(sig);
  return { type, sdp, name: sig.name };
}

/** Accepts a bare payload or a full `https://host/#o=<payload>` URL. */
export function extractPayload(text: string): string {
  const t = text.trim();
  const hash = t.indexOf('#o=');
  if (hash >= 0) return t.slice(hash + 3);
  const q = t.indexOf('?o=');
  if (q >= 0) return t.slice(q + 3).split('&')[0]!;
  return t;
}

export function buildPairUrl(origin: string, payload: string): string {
  return `${origin.replace(/\/$/, '')}/#o=${payload}`;
}
