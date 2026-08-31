# linkit — Execution Plan

> Kept under the original name. The app shipped as **sendit** (senditfast.vercel.app); this is the spec as written, and renaming it would also rewrite the storage keys it documents, which the code deliberately kept unchanged.

> **Send anything to any device on the same Wi-Fi. No cloud. No app. No data.**
> Browser-to-browser file transfer over WebRTC, Next.js on Vercel, with an offline QR-pairing mode for hotspots with no internet.

**Status:** Plan v1.0 — 2026-08-31. All decisions below are FINAL unless marked `[open]`. Do not re-litigate the stack or the transport; build it.

---

## 0. Read this first (for the executing model)

You are implementing a **mobile-first, one-page Next.js app** plus **one API route**. This document is the spec. It was produced after research into why existing tools (Snapdrop/PairDrop/LocalSend) are slow and what the browser can and cannot do in 2026. The rationale is in §2 and Appendix A; you do not need to re-research it.

**Non-negotiables**

1. Files never touch a server. Only signaling (a few KB) goes through the internet.
2. One long-lived WebRTC connection per peer pair; **one continuous byte stream** per transfer. Never per-file connections, never per-file HTTP requests.
3. **Never hold a whole file in memory** on either end. Sender reads in chunks with read-ahead; receiver streams to disk (File System Access API) or to OPFS via a Worker.
4. Two pairing modes, same transfer engine: **Online** (Ably presence rooms keyed by public IP + 6-digit code) and **Offline** (two-way QR scan carrying a compacted SDP, zero server).
5. Works as an installable PWA that fully loads offline after the first visit.
6. Every constant in §10.1 is fixed. Tune only after the benchmark protocol in §17 shows a reason.

**Do NOT**

- Do not zip before sending. Do not compress anything. (§2.3)
- Do not use `setTimeout` pacing on the data channel. Use `bufferedamountlow`. (§10.4)
- Do not open multiple data channels "for speed" — SCTP shares one congestion window; it gains nothing.
- Do not lazy-load (`next/dynamic`, `import()`) any module needed for the offline QR path. It must be in the precache.
- Do not add TURN, accounts, history sync, or cross-network relay in v1.
- Do not use WebSockets on Vercel functions — they are not supported. Signaling goes through Ably (§7).
- Do not hash files for integrity in v1. SCTP is reliable and DTLS is authenticated; WebCrypto has no incremental digest and hashing halves phone throughput.

---

## 1. Product definition

**What it is:** A single web page. Open it on two devices on the same Wi-Fi (or one device on the other's hotspot). They see each other. Tap a device, pick files, the other side accepts, bytes flow directly device-to-device. Works Android ↔ iPhone ↔ Mac ↔ Windows ↔ Linux with nothing installed.

**Who it's for:** Anyone who has ever emailed themselves a file. The Android ↔ iPhone case is the headline — AirDrop and Quick Share can't do it.

**Core promises (in priority order)**
1. Nothing to install, works across every OS.
2. Private: files never leave the local network; the server never sees a byte.
3. Zero mobile data used for the files.
4. As fast as a browser can go (honest: 3–10 MB/s phone↔phone, 15–40 MB/s laptop↔laptop on 5 GHz).
5. Works with no internet at all (hotspot / QR mode).

**Non-goals (v1)**
- Cross-network / internet transfers (no TURN).
- Accounts, history, cloud fallback.
- Chat / text snippets (trivial to add later on the ctrl channel — not v1).
- Native apps.

---

## 2. Reality constraints → design decisions

These numbers drive the architecture. Sources in Appendix A.

### 2.1 Speed ceilings (why we don't promise "ultra fast")

| Layer | Ceiling | Consequence |
|---|---|---|
| Wi-Fi 5/6 real-world | ~200–600 Mbps (25–75 MB/s) | Router is rarely the bottleneck |
| Phone hotspot | ~50–150 Mbps (6–18 MB/s) | Hotspot mode will be slower; say so in UI |
| WebRTC DataChannel stack (SCTP/DTLS/UDP, `usrsctp`) | CPU-bound ~500 Mbps on a desktop i7; 128 KiB SCTP window; congestion control tuned for calls | Phones will do 3–10 MB/s. Laptops 15–40 MB/s. Nothing we do in JS changes this ceiling; we can only avoid making it worse |
| iOS Safari | No File System Access API; no service-worker streamed downloads | Receiver must stage to OPFS on disk, then hand the user a Save/Share (§11) |
| LocalSend (native, for comparison) | Degrades from ~1 MB/s to 80 KB/s as file count rises (one HTTP POST per file); ~6 MB/s cap with encryption on | **The real enemy is per-file overhead, not the network.** One stream fixes it |

**Decision:** Optimize for *not being stupid* — one stream, chunked reads, disk-backed writes, awake screens, 5 GHz nudges — and let the physical layer set the number. Show a live, honest MB/s so slow never looks broken.

### 2.2 Same-network blockers we cannot code around

- **AP / client isolation** (guest Wi-Fi, hotels, offices, campuses): devices can reach the internet but not each other. ICE will fail on host candidates. Detect (§8.5) and explain.
- **mDNS candidate obfuscation:** browsers publish `xxxx.local` instead of LAN IPs. Works on the same broadcast domain (same router / same hotspot). Fails across VLANs/mesh segments. Nothing to do except detect and explain. Note: once the site has camera permission (we ask for it in QR mode), Chrome exposes real host IPs instead of mDNS — a helpful side-effect.
- **Chrome Local Network Access permission** (Chrome 142+): currently gates fetch/subresources, **not WebRTC yet**, but Chrome says it's coming. Structure the connection code so a future permission prompt is a UI state, not a rewrite.

### 2.3 Why not zip

Zip-then-send adds a full read+write pass over every byte before the first byte moves, and blows memory on phones. The *benefit* people saw from zipping in LocalSend was "one upload instead of a thousand" — WebRTC gives us one stream for free. Zip is used in exactly one place: **on the receiver, on demand, from OPFS, streamed, store-only**, to give Safari users a single "Save all" download (§11.5).

---

## 3. Architecture

```
┌──────────────────────────────┐            ┌──────────────────────────────┐
│  Device A (browser / PWA)    │            │  Device B (browser / PWA)    │
│                              │            │                              │
│  UI (React) ── TransferEngine│◄══════════►│TransferEngine ── UI (React)  │
│        │            │        │  WebRTC    │       │              │       │
│   Signaling      Sink        │  DataChan  │     Sink        Signaling    │
│   (Ably | QR)   (FSA | OPFS) │  (LAN,     │  (FSA | OPFS)  (Ably | QR)   │
└──────┬───────────────────────┘   DTLS)    └───────────────────────┬──────┘
       │  presence + SDP/ICE (KB)                                   │
       ▼                                                            ▼
   ┌────────────────────────────────────────────────────────────────────┐
   │ Ably Realtime (free tier)  ◄──token──  Vercel: /api/token (Next.js)│
   │  room:<ipHash> presence · peer:<id> direct messages                 │
   └────────────────────────────────────────────────────────────────────┘
        (Offline mode: this whole bottom row is replaced by two QR scans)
```

**Layers (all client-side except `/api/token`):**

| Layer | Module | Responsibility |
|---|---|---|
| Identity | `lib/identity.ts` | Stable `peerId`, display name, emoji, device type (localStorage) |
| Signaling | `lib/signaling/{types,ably,qr}.ts` | Discover peers; exchange SDP/ICE. Interface-driven so Ably can be swapped |
| Peer | `lib/rtc/peer.ts` | `RTCPeerConnection` lifecycle, perfect negotiation, two negotiated data channels, stats |
| Transfer | `lib/transfer/{protocol,sender,receiver,engine}.ts` | Manifest, framing, backpressure, progress, cancel, resume |
| Sink | `lib/sink/{types,fsa,opfs}.ts` + `workers/opfs-writer.ts` | Stream bytes to disk; finalize; expose files for Save/Share/Zip |
| Zip | `lib/zip/zipFromOpfs.ts` | Receiver-side streaming store-only ZIP64 from OPFS files |
| PWA | `app/sw.ts` (Serwist), `app/manifest.ts` | Precache app shell; offline start; wake lock helper |
| UI | `app/page.tsx`, `components/**` | One page, state-machine driven |
| API | `app/api/token/route.ts` | Ably token request + room id from client IP |

---

## 4. Stack & dependencies (exact)

- **Runtime:** Next.js 16 (App Router, latest stable), React 19, TypeScript `strict`, Node 20+, **pnpm**.
- **Styling:** Tailwind CSS v4, CSS variables for tokens (§13.2). No component library — the surface is small; hand-build the ~12 components.
- **Fonts:** `geist` package (Geist Sans + Geist Mono, bundled, offline-safe). No Google Fonts (offline).
- **Icons:** `lucide-react`.
- **Motion:** `motion` (framer-motion successor). Respect `prefers-reduced-motion`.
- **Realtime:** `ably` (client + REST on server).
- **QR:** `qrcode` (generate, canvas/SVG) and `jsqr` (decode, pure JS, no WASM — precaches trivially). `[open]` swap to `barcode-detector` ponyfill later if scan reliability is poor.
- **Zip:** `client-zip` v2+ (streaming, ZIP64, store-only).
- **Validation:** `zod` for all ctrl-channel and signaling messages.
- **PWA:** `@serwist/next` + `serwist`. If Serwist and Turbopack disagree at build time, build with `next build --webpack`. Do not hand-roll a SW.
- **IDs:** `crypto.randomUUID()`.

Dev/test: `vitest` for codec + protocol unit tests; `playwright` optional for a two-tab local smoke test.

---

## 5. Project structure

```
linkit/
├─ app/
│  ├─ layout.tsx                 # fonts, theme-color, viewport-fit=cover, <Providers>
│  ├─ page.tsx                   # the one page: <App/> (client component)
│  ├─ manifest.ts                # PWA manifest (standalone, icons, share_target v1.5)
│  ├─ sw.ts                      # Serwist service worker source
│  ├─ globals.css                # tokens, resets, safe-area utilities
│  └─ api/
│     ├─ token/route.ts          # POST → { tokenRequest, peerId, roomId, ipFamily }
│     └─ health/route.ts         # GET → { ok: true }
├─ components/
│  ├─ App.tsx                    # top-level state machine + screen switch
│  ├─ IdentityCard.tsx           # you: emoji + name (editable), network chip
│  ├─ Radar.tsx                  # animated ring of nearby peers
│  ├─ PeerList.tsx / PeerRow.tsx
│  ├─ PairSheet.tsx              # "Pair with code" + "Offline (QR)" entry points
│  ├─ QrShow.tsx / QrScan.tsx    # offline pairing wizard steps
│  ├─ FilePicker.tsx             # input[multiple], folder input, drag-drop overlay
│  ├─ IncomingSheet.tsx          # accept/decline with size + storage check + SAS emoji
│  ├─ TransferView.tsx           # progress ring, MB/s, ETA, per-file rows, cancel
│  ├─ ReceivedView.tsx           # Save / Share / Save all (.zip) / Clear
│  ├─ DebugPanel.tsx             # getStats: candidate pair, RTT, chunk, buffer (toggle: 5 taps on logo)
│  ├─ Toast.tsx, Sheet.tsx, Button.tsx, ProgressRing.tsx, Chip.tsx
├─ lib/
│  ├─ identity.ts
│  ├─ env.ts                     # capability detection (fsa, opfsSync, wakeLock, share, camera)
│  ├─ signaling/
│  │  ├─ types.ts                # SignalingTransport interface + message schemas (zod)
│  │  ├─ ably.ts                 # online implementation
│  │  └─ qr.ts                   # offline: compact SDP codec + manual transport
│  ├─ rtc/
│  │  ├─ peer.ts                 # Peer class (pc + ctrl + data channels)
│  │  └─ stats.ts                # selected candidate pair, RTT, bytes
│  ├─ transfer/
│  │  ├─ protocol.ts             # constants, ctrl message zod schemas, frame encode/decode
│  │  ├─ sender.ts
│  │  ├─ receiver.ts
│  │  ├─ speed.ts                # EMA speed + ETA
│  │  └─ engine.ts               # ties peer + sink + sender/receiver; emits UI events
│  ├─ sink/
│  │  ├─ types.ts                # Sink interface
│  │  ├─ fsa.ts                  # showDirectoryPicker sink (desktop Chrome/Edge)
│  │  └─ opfs.ts                 # main-thread proxy to worker
│  ├─ zip/zipFromOpfs.ts
│  ├─ names.ts                   # adjective+animal generator, emoji set
│  └─ wakeLock.ts
├─ workers/
│  └─ opfs-writer.ts             # SyncAccessHandle writer
├─ public/icons/*                # 192/512 maskable + apple-touch-icon
├─ tests/ (vitest)               # sdpCodec.test.ts, frame.test.ts, protocol.test.ts
├─ next.config.ts                # withSerwist, headers()
├─ .env.local.example            # ABLY_API_KEY=, ROOM_SALT=
└─ PLAN.md
```

---

## 6. Backend: `POST /api/token`

The only server code. Node runtime, `export const dynamic = 'force-dynamic'`.

**Request:** `{ peerId?: string }` — client sends its persisted id if it has one.

**Steps**
1. `peerId = body.peerId` if it matches `^[0-9a-f-]{36}$`, else `crypto.randomUUID()`.
2. Client IP: first entry of `x-forwarded-for` (Vercel sets it), fallback `x-real-ip`.
3. Normalize: IPv4 → as-is. IPv6 → first 4 hextets (/64 prefix) so privacy-extension rotation on the same LAN still lands in one room. Record `ipFamily: 'v4' | 'v6'`.
4. `roomId = sha256(ROOM_SALT + normalizedIp).hex.slice(0, 16)`. `ROOM_SALT` is a static secret env var (rotating it would split rooms mid-session; IPs are never stored so a static salt is fine).
5. Ably token via `new Ably.Rest({ key: ABLY_API_KEY }).auth.createTokenRequest({ clientId: peerId, ttl: 3_600_000, capability })` where

```json
{
  "room:*":          ["presence", "subscribe"],
  "peer:*":          ["publish"],
  "peer:<peerId>":   ["subscribe"]
}
```

6. Respond `{ tokenRequest, peerId, roomId, ipFamily }`. Cache-Control: `no-store`.

**Why per-peer channels:** SDP/ICE for a pair must not be broadcast to the whole room. Each client subscribes only to `peer:<self>`; anyone may publish to it. Presence lives on `room:<roomId>` and `room:c<code>`.

`GET /api/health` → `{ ok: true }` for uptime checks.

That is the entire backend.

---

## 7. Signaling layer

### 7.1 Interface (`lib/signaling/types.ts`)

```ts
export interface PeerInfo { peerId: string; name: string; emoji: string; device: 'phone'|'tablet'|'desktop'; browser: string; }

export type SignalMsg =
  | { type: 'offer';     sdp: string }
  | { type: 'answer';    sdp: string }
  | { type: 'candidate'; candidate: RTCIceCandidateInit | null }  // null = end-of-candidates
  | { type: 'bye' };

export interface SignalingTransport {
  readonly self: PeerInfo;
  start(): Promise<void>;
  stop(): Promise<void>;
  onPeers(cb: (peers: PeerInfo[]) => void): () => void;         // full snapshot each time
  onSignal(cb: (from: string, msg: SignalMsg) => void): () => void;
  send(to: string, msg: SignalMsg): Promise<void>;
  joinCode(code: string): Promise<void>;                          // online only; no-op offline
  leaveCode(): Promise<void>;
}
```

All inbound payloads are parsed with zod; invalid → dropped + console.warn.

### 7.2 Online implementation (`lib/signaling/ably.ts`)

- `new Ably.Realtime({ authUrl: '/api/token', authMethod: 'POST', authParams: { peerId }, echoMessages: false })`.
- On connect: read `roomId` from the token response (store it on the auth callback — use `authCallback` instead of `authUrl` so the response body is available to the client: fetch `/api/token` yourself, keep `roomId`, return `tokenRequest`).
- Presence: `room:<roomId>` → `presence.enter(PeerInfo)`; subscribe `enter|leave|update|present`; maintain a `Map<peerId, PeerInfo>`; emit snapshot (excluding self).
- Code rooms: `joinCode('482913')` → additionally enter `room:c482913` and merge its presence into the same snapshot (tag peers with `via: 'network' | 'code'`). Only one code room at a time.
- Direct: `send(to, msg)` → `channels.get('peer:'+to).publish('s', { from: self.peerId, ...msg })`. Inbound: `channels.get('peer:'+self.peerId).subscribe('s', ...)`.
- Reconnect: Ably re-enters presence automatically; on `connection.state === 'suspended'`, surface a "reconnecting" chip.
- Room codes are 6 digits, generated client-side, shown big on one device and typed on the other. No server storage: the code *is* the channel name.

### 7.3 Offline implementation (`lib/signaling/qr.ts`)

No transport at all — the "send" is the user showing a QR, the "receive" is the camera. See §9.

---

## 8. WebRTC peer layer (`lib/rtc/peer.ts`)

### 8.1 Configuration

```ts
const ONLINE_CFG: RTCConfiguration = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }],
  bundlePolicy: 'max-bundle',
};
const OFFLINE_CFG: RTCConfiguration = { iceServers: [], bundlePolicy: 'max-bundle' };
```

STUN is only for the "easy NAT" bonus; same-LAN connects on host candidates. Offline mode must use `iceServers: []` or gathering waits on a STUN timeout that will never answer.

### 8.2 Channels — negotiated, symmetric

Both sides create the same two channels **before** any offer, so either side can initiate and no in-band open handshake is needed:

```ts
ctrl = pc.createDataChannel('ctrl', { negotiated: true, id: 0, ordered: true });
data = pc.createDataChannel('data', { negotiated: true, id: 1, ordered: true });
data.binaryType = 'arraybuffer';   // Firefox defaults to 'blob' — set explicitly
ctrl.binaryType = 'arraybuffer';
```

`ctrl` carries JSON (UTF-8 strings). `data` carries binary frames (§10.3). Reliable + ordered on both; head-of-line blocking is irrelevant on a reliable LAN link and ordering lets frames be offset-addressed with no per-chunk bookkeeping.

### 8.3 Negotiation (online) — perfect negotiation

Implement the standard perfect-negotiation pattern verbatim (MDN "Perfect negotiation"). `polite = self.peerId < remote.peerId` (string compare). `onnegotiationneeded` → `setLocalDescription()` → `send({type:'offer', sdp})`. Trickle ICE: every `onicecandidate` → `send({type:'candidate', candidate})` (null at the end). Glare is handled by rollback on the polite side.

A `Peer` is created lazily when the user taps a remote device or when an `offer` arrives from one. One `Peer` per remote `peerId`, reused for any number of transfers in either direction. Idle peers are kept open (cheap); closed on `bye` or after 10 min idle.

### 8.4 Ready condition

`peer.ready` resolves when `ctrl.readyState === 'open' && data.readyState === 'open'`. Immediately on ready, both sides send `hello` (§10.2) and read `pc.sctp?.maxMessageSize` to fix `CHUNK` (§10.1).

### 8.5 Diagnosis (`lib/rtc/stats.ts`)

Every 1 s while connected: `pc.getStats()` → find `transport.selectedCandidatePairId` → local/remote candidate `type` (`host|srflx|prflx|relay`), `address`, `protocol`, `currentRoundTripTime`, `bytesSent/Received`. Surface in DebugPanel and use for messaging:

- `iceConnectionState: 'failed'` in online mode with both peers in the same IP room → show **"Your Wi-Fi is blocking device-to-device traffic (guest/AP isolation). Try a personal hotspot or the same home router."**
- Selected pair is `srflx↔srflx` → chip "via router (hairpin)" — still works, may be slower.
- Selected pair is `host↔host` → chip "direct".

### 8.6 Reconnect

On `connectionState: 'disconnected'` wait 3 s; if not back → `pc.restartIce()` (online mode re-signals automatically via `onnegotiationneeded`). Negotiated channels survive an ICE restart. If `failed` → tear down, keep transfer state, and if online, create a new `Peer` and resume (§10.8). Offline mode: show "Connection lost — re-pair to resume" (partial data is kept; resume works after re-pairing because `transferId` is stable).

---

## 9. Offline QR mode

Zero server, zero internet. Requirements: both devices have the PWA cached (§12) and a camera. A laptop without a webcam can only be the **first** side (show offer QR) if the phone can display its answer QR back to… nothing. So: **if `!camera` → offline mode unavailable on that device; suggest online mode or the other device initiating.** `[open]` v2: paste-code fallback for camera-less desktops.

### 9.1 Flow

```
A: "Send offline"                       B: "Receive offline"
A: pc(OFFLINE_CFG), channels,           B: opens scanner
   createOffer, setLocal,
   await gathering complete (≤3 s cap)
A: show QR = encode(offer) ────────────► B: scans → decode → setRemote(offer)
                                        B: createAnswer, setLocal, await gathering
A: opens scanner        ◄────────────── B: show QR = encode(answer)
A: scans → setRemote(answer)
   ICE + DTLS run over the LAN → channels open → same transfer engine
```

**Timing constraint:** B's ICE starts checking as soon as it sets the offer. A must scan B's answer within ~30 s or B's ICE may reach `failed`. UI shows a 30 s ring on B's QR screen; on expiry both sides offer "Start over" (regenerates everything).

**Same-screen trick:** the offer QR is a URL: `https://<host>/#o=<payload>`. Scanning it with the phone's *native* camera opens the app straight into "answer" mode — one less tap. The answer must be scanned by A's in-app scanner (A is already on the page).

### 9.2 Why compact: QR budget

A raw SDP is 1.5–4 KB — scannable only at QR version ~40 which phones struggle with. We carry only what the other side can't regenerate: ufrag, pwd, DTLS fingerprint, setup role, SCTP params, candidates. Typical result: **~120–200 bytes → ~170–270 base64url chars → QR version 6–9 at ECC M**. Scans instantly.

### 9.3 Compact SDP codec (`lib/signaling/qr.ts`) — byte layout

Big-endian. All strings ASCII.

```
u8   version            = 1
u8   flags              bit0: 0=offer 1=answer · bit1: setup (0=actpass for offer / active for answer, 1=passive) · bits2-7 reserved 0
u8   ufragLen, bytes    ufrag (4..256)
u8   pwdLen,   bytes    pwd   (22..256)
u8[32] fingerprint      sha-256 raw bytes (parse "AA:BB:..:FF")
u16  sctpPort           (default 5000)
u32  maxMessageSize     (0 if absent)
u8   nameLen, bytes     display name (UTF-8, ≤ 32 bytes) — for the pairing UI
u8   candCount
repeat candCount:
  u8   candType         0=host 1=srflx (others dropped)
  u8   addrKind         0=IPv4 (4 bytes) · 1=IPv6 (16 bytes) · 2=mDNS UUID (16 bytes, "<uuid>.local" → parsed uuid) · 3=other string (u8 len + bytes)
  ...  addr
  u16  port
  u32  priority
```

Encode → `base64url` (no padding). Decode is the exact inverse. Round-trip unit tests required (`tests/sdpCodec.test.ts`) with real Chrome, Safari, and Firefox SDP fixtures (capture them during development and commit as fixtures).

**Candidate filtering on encode:** keep `typ host` (all address kinds) and `typ srflx` (won't exist offline; harmless). Drop `tcp` candidates and `fe80::` link-local. Keep at most 6.

### 9.4 SDP reconstruction template (decode side)

```
v=0
o=- 4611731400430051336 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
a=msid-semantic: WMS
m=application 9 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 0.0.0.0
a=ice-ufrag:<ufrag>
a=ice-pwd:<pwd>
a=ice-options:trickle
a=fingerprint:sha-256 <XX:XX:…>
a=setup:<actpass|active|passive>
a=mid:0
a=sctp-port:<sctpPort>
a=max-message-size:<maxMessageSize>          (omit line if 0)
a=candidate:<i> 1 udp <priority> <addr> <port> typ <host|srflx> generation 0
… one line per candidate …
a=end-of-candidates
```

`<addr>` for kind 2 is `<uuid>.local`. Foundation `<i>` is the candidate index. `type` of the `RTCSessionDescriptionInit` is `offer` / `answer` from flags bit0. Validate by feeding the reconstructed SDP to `setRemoteDescription` in all three browser engines during M5.

### 9.5 Gathering completion

```ts
await pc.setLocalDescription(await pc.createOffer());
await Promise.race([
  new Promise<void>(r => pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r())),
  sleep(3000),
]);
const sdp = pc.localDescription!.sdp;  // includes gathered candidates
```

With `iceServers: []` this completes in well under a second.

### 9.6 QR rendering & scanning

- Render with `qrcode` to a canvas at ≥ 280 CSS px, ECC `M`, 4-module quiet zone, pure black on pure white **regardless of theme**. Show "Turn brightness up" hint the first time.
- Scanner: `getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } } })` → draw frames to an offscreen canvas at ~10 fps → `jsQR(imageData)`; on decode, vibrate (`navigator.vibrate?.(30)`) and stop the stream. Accept both the bare payload and the `#o=` URL form.
- Both directions use the same `QrShow`/`QrScan` components with role props.

---

## 10. Transfer protocol

### 10.1 Constants (`lib/transfer/protocol.ts`) — FIXED

```ts
export const CHUNK_MIN   = 16 * 1024;       // safe everywhere
export const CHUNK_MAX   = 256 * 1024;      // Chrome's maxMessageSize
export const HIGH_WATER  = 4 * 1024 * 1024; // stop sending above this bufferedAmount
export const LOW_WATER   = 1 * 1024 * 1024; // bufferedAmountLowThreshold
export const READ_AHEAD  = 4;               // chunks pre-read from disk
export const RECV_WINDOW = 32 * 1024 * 1024;// max bytes sent but not yet acked-as-written
export const PROGRESS_MS = 250;             // receiver → sender ack cadence
export const FRAME_HDR   = 12;              // bytes
export const MAX_NAME    = 255;
```

`CHUNK` is decided per connection after `hello`:

```ts
const m = Math.min(local.maxMessageSize || CHUNK_MIN, remote.maxMessageSize || CHUNK_MIN);
export const chunkFor = (m: number) => Math.max(CHUNK_MIN, Math.min(CHUNK_MAX, m - FRAME_HDR - 64));
// then round down to a multiple of 16 KiB
```

Where `local.maxMessageSize = pc.sctp?.maxMessageSize` (Chrome already reports the negotiated min; Safari/Firefox report their own — hence exchanging it in `hello`). Chrome's send buffer hard limit is 16 MiB; `HIGH_WATER` = 4 MiB keeps SCTP saturated on LAN with plenty of headroom. `RECV_WINDOW` bounds receiver memory if its disk is slower than the network.

### 10.2 Control messages (`ctrl` channel, JSON, zod-validated)

```ts
type Manifest = { index: number; name: string; size: number; type: string; lastModified: number; relPath: string }[];

type Ctrl =
 | { t: 'hello';    peer: PeerInfo; maxMessageSize: number; sink: 'fsa'|'opfs'; proto: 1 }
 | { t: 'offer';    transferId: string; seq: number; files: Manifest; totalBytes: number; chunk: number }
 | { t: 'accept';   transferId: string; resume?: { index: number; offset: number } }
 | { t: 'decline';  transferId: string; reason: 'user'|'storage'|'busy'|'unsupported' }
 | { t: 'progress'; transferId: string; written: number; index: number; offset: number }  // receiver → sender
 | { t: 'done';     transferId: string }                                                   // sender: last frame sent
 | { t: 'complete'; transferId: string }                                                   // receiver: all files closed
 | { t: 'cancel';   transferId: string; by: 'sender'|'receiver'; reason?: string }
 | { t: 'resume';   transferId: string; index: number; offset: number }                    // after reconnect
 | { t: 'error';    transferId?: string; code: string; message: string };
```

- `seq` is a per-connection `u16` transfer counter (wraps) used in the data frame header to discard stale frames after a cancel.
- `chunk` in `offer` is the sender's chosen `CHUNK`; the receiver uses it to compute offsets.
- Only **one active transfer per direction per peer** at a time; a second `offer` while busy → `decline: busy`.

### 10.3 Data frame (`data` channel, binary)

```
offset  size  field
0       u16   seq          (transfer sequence from `offer`)
2       u16   reserved = 0
4       u32   fileIndex
8       u32   chunkIndex   (offset = chunkIndex * chunk)
12      …     payload      (chunk bytes; last chunk of a file may be shorter; zero-size files send no frames)
```

Build as one `Uint8Array(FRAME_HDR + payload.byteLength)` and `data.send(frame)`. The 64 KiB memcpy is negligible; do not try to avoid it.

### 10.4 Sender algorithm (`lib/transfer/sender.ts`)

```ts
async function send(files: File[], manifest: Manifest, start = { index: 0, offset: 0 }) {
  data.bufferedAmountLowThreshold = LOW_WATER;
  for (let i = start.index; i < files.length; i++) {
    const file = files[i];
    if (file.size !== manifest[i].size) throw new TransferError('changed', `${file.name} changed on disk`);
    let readAt = i === start.index ? start.offset : 0;
    let chunkIndex = readAt / CHUNK;               // offsets are always chunk-aligned
    const q: Promise<ArrayBuffer>[] = [];
    const fill = () => { while (q.length < READ_AHEAD && readAt < file.size) { q.push(file.slice(readAt, readAt + CHUNK).arrayBuffer()); readAt += CHUNK; } };
    fill();
    while (q.length) {
      const buf = await q.shift()!;                 // NotReadableError → TransferError('unreadable')
      fill();                                      // keep disk busy while we wait on the network
      await drain();                               // bufferedAmount ≤ HIGH_WATER
      await window();                              // sent - ackedWritten ≤ RECV_WINDOW
      if (cancelled) return;
      data.send(frame(seq, i, chunkIndex++, buf));
      sent += buf.byteLength;
    }
  }
  ctrl.send(JSON.stringify({ t: 'done', transferId }));
}
function drain() { return data.bufferedAmount <= HIGH_WATER ? Promise.resolve()
  : new Promise<void>(r => data.addEventListener('bufferedamountlow', () => r(), { once: true })); }
```

Notes: `send()` throws if the buffer would exceed 16 MiB — `drain()` prevents that. `window()` awaits the next `progress` message when the unacked window is full. Progress UI on the sender uses **acked `written`**, not `sent` (bufferedAmount ≠ delivered). Speed = EMA of `written` deltas over 1 s buckets (`lib/transfer/speed.ts`).

### 10.5 Receiver algorithm (`lib/transfer/receiver.ts`)

```ts
data.onmessage = ({ data: buf }: MessageEvent<ArrayBuffer>) => {
  const dv = new DataView(buf);
  if (dv.getUint16(0) !== active.seq) return;                    // stale frame after cancel
  const index = dv.getUint32(4), chunkIndex = dv.getUint32(8);
  const payload = new Uint8Array(buf, FRAME_HDR);
  const offset = chunkIndex * active.chunk;
  sink.write(index, offset, payload);                              // fire-and-track; sink acks bytes written
  expected(index, offset, payload.byteLength);                      // guard: offset must equal bytesSeen[index]
};
sink.onWritten(({ index, bytes }) => {
  written += bytes; writtenPerFile[index] += bytes;
  if (writtenPerFile[index] === manifest[index].size) sink.close(index).then(() => fileDone(index));
  throttle(PROGRESS_MS, () => ctrl.send(JSON.stringify({ t: 'progress', transferId, written, index, offset: writtenPerFile[index] })));
});
```

Zero-size files are finalized immediately on `accept`. After the last `close` resolves → `complete`. The receiver's speed is its own written-bytes EMA (the truthful number; the sender's is derived from the same acks).

### 10.6 Offer / accept UX contract

1. Sender picks files → builds `Manifest` (preserve `webkitRelativePath` as `relPath`; strip leading folder for single-folder drops? **No — keep it**, FSA sink recreates the tree) → `offer`.
2. Receiver sheet shows count, total, per-type icons, sender identity + **SAS emoji** (§14) → `navigator.storage.estimate()`; if `quota - usage < totalBytes * 1.05` → warn (opfs) / proceed (fsa, disk is the limit).
3. **Accept tap is the user gesture** that opens `showDirectoryPicker()` (fsa) — must be synchronous with the tap. Then `accept`. Decline → `decline: user`.
4. Sender starts on `accept`; both screens switch to `TransferView`.

### 10.7 Cancel

Either side sends `cancel` and immediately: sender stops the loop; receiver aborts open writables / deletes partial OPFS files for that transfer, bumps nothing (the `seq` guard drops in-flight frames — up to `HIGH_WATER` bytes may still arrive and are discarded). Peer connection stays up.

### 10.8 Resume (same session, after reconnect)

Receiver keeps `{ transferId, seq, chunk, manifest, writtenPerFile }` in memory and the partial files on disk. On channel re-open it sends `resume { index, offset }` where `index` = first incomplete file, `offset` = its acked-written bytes (chunk-aligned by construction). Sender continues from there with `start = { index, offset }` (FSA: `createWritable({ keepExistingData: true })`; OPFS: reopen the same handle, `write(at: offset)`). Resume across page reloads is **v2**.

### 10.9 Errors

`TransferError` codes: `changed`, `unreadable`, `storage`, `aborted`, `timeout`, `protocol`. Any error → `error` on ctrl (if open) → both sides show a specific message (§16) → transfer state cleared, peer kept.

---

## 11. Storage sinks (`lib/sink/*`)

### 11.1 Interface

```ts
interface Sink {
  readonly tier: 'fsa' | 'opfs';
  prepare(transferId: string, manifest: Manifest, resume?: { index: number; offset: number }): Promise<void>;
  write(index: number, offset: number, bytes: Uint8Array): void;     // non-blocking; acks via onWritten
  onWritten(cb: (e: { index: number; bytes: number }) => void): void;
  close(index: number): Promise<void>;                                 // flush + commit one file
  abort(): Promise<void>;                                              // delete partials
  file(index: number): Promise<File | null>;                           // opfs only: for Save/Share/Zip
}
```

### 11.2 Tier selection (`lib/env.ts`)

```
'showDirectoryPicker' in window            → fsa   (desktop Chrome / Edge / Opera)
else if OPFS sync access handles available → opfs  (Android Chrome, Safari 15.2+ iOS/macOS, Firefox 111+, everything else modern)
else                                       → unsupported (show "Update your browser" state; still allow SENDING)
```

Detect OPFS sync handles by actually creating a probe file in a worker at startup and calling `createSyncAccessHandle()`; cache result.

### 11.3 FSA sink (desktop) — files land directly where the user chose

- `dir = await showDirectoryPicker({ id: 'linkit', mode: 'readwrite', startIn: 'downloads' })` — from the Accept tap.
- Per file: walk `relPath` segments with `getDirectoryHandle(seg, { create: true })`; name collision → `name (1).ext`, `(2)`… (check with `getFileHandle(name)` try/catch).
- `w = await handle.createWritable({ keepExistingData: !!resume })`; `write({ type: 'write', position: offset, data })`; `close()` on completion (this is the commit — FSA writes to a swap file until close).
- `onWritten` fires when each `write()` promise resolves. Keep a per-file promise chain so writes stay ordered.

### 11.4 OPFS sink (everything else) — stage on disk, hand back a File

Main thread → `workers/opfs-writer.ts` (module Worker). Protocol:

```
→ { op:'prepare', transferId, count }                 // creates /inbox/<transferId>/
→ { op:'write', index, offset, bytes }  [transfer bytes.buffer]
→ { op:'close', index }
→ { op:'abort', transferId }
← { op:'written', index, bytes }                      // batched: every 16 writes or 100 ms
← { op:'closed', index }
← { op:'error', index?, message }
```

Worker: `root = await navigator.storage.getDirectory()`; file `/inbox/<transferId>/<index>.bin` via `createSyncAccessHandle()`; `handle.write(bytes, { at: offset })`; on `close` → `flush()`, `close()`. Files are named by index; the manifest (names/types) is stored in `localStorage['linkit.inbox.<transferId>']` so received files survive a reload and can be listed/cleared later.

Flow control: main thread counts outstanding writes; if > 64, it stops calling `sink.write` and buffers frames in memory — this is bounded by `RECV_WINDOW` anyway because the sender waits for acks.

`file(index)` → `new File([await fileHandle.getFile()], manifest.name, { type, lastModified })` — a disk-backed Blob; no copy, no RAM.

Startup: request `navigator.storage.persist()` once; show leftover inbox transfers as "Received earlier" with Clear.

### 11.5 Save / Share / Save all (OPFS tier only; FSA files are already saved)

Per file row (available the moment that file closes — don't wait for the batch):
- **Share** → `navigator.share({ files: [file] })` when `navigator.canShare?.({ files })` — on iOS this is the share sheet with *Save Image / Save to Files*; the best path for photos/videos.
- **Save** → `<a href={URL.createObjectURL(file)} download={name}>` click; revoke after 60 s. Works on iOS 13+, Android, desktop Firefox/Safari.

Batch:
- **Save all as .zip** → `client-zip` `downloadZip(iterable, { buffersAreUTF8: true })` where each entry `input` is the OPFS `File` (streamed by the library) → `response.body.pipeTo(new WritableStream(...))` that forwards to the worker as a new OPFS file `/inbox/<transferId>/all.zip` → then Save/Share that File. Store-only (default), ZIP64 automatic. Disk-to-disk; constant memory. Show its own progress.
- **Clear** → delete `/inbox/<transferId>` and the localStorage manifest.

### 11.6 iOS note

Because staging is on disk (OPFS), the old "~4 GB in RAM" wall does not apply. The remaining limit is Safari's origin storage quota — check `navigator.storage.estimate()` before accepting and refuse with a clear message when insufficient. Verify actual quota on a real iPhone during M4 and record it in `docs/DEVICE-NOTES.md`.

---

## 12. PWA & offline

- `@serwist/next` with `precacheEntries` = build manifest (default). `navigationPreload`, `skipWaiting`, `clientsClaim` on. Runtime caching: none needed (no remote assets). **Rule: no `next/dynamic` / `import()` for anything on the QR path** — `qrcode`, `jsqr`, the codec, the peer layer, the transfer engine, and the sinks must all be in the initial chunks.
- `app/manifest.ts`: `name: 'linkit'`, `display: 'standalone'`, `start_url: '/'`, `theme_color`/`background_color` from tokens, maskable 192/512 icons, `id: '/'`. `[v1.5]` `share_target` (POST, `multipart/form-data`, `files`) so Android "Share → linkit" pre-selects files; the SW handles the POST and hands files to the page via `postMessage`.
- `<meta name="apple-mobile-web-app-capable">`, `viewport-fit=cover`, `apple-touch-icon`.
- Install prompt: capture `beforeinstallprompt`; show a subtle "Install for offline use" chip once, after the first successful transfer. iOS: show "Add to Home Screen" hint in the Offline sheet if not standalone.
- `lib/wakeLock.ts`: `navigator.wakeLock.request('screen')` on transfer start; release on end; re-acquire on `visibilitychange → visible`. If unavailable, show "Keep the screen on" banner.
- `visibilitychange → hidden` during a transfer: show a persistent notification-style banner when the tab returns ("Transfer paused while in background — resuming").
- Offline detection: `navigator.onLine` + a failed `/api/health` HEAD with 2 s timeout → app starts directly in **Offline mode** with the QR entry points primary and the radar hidden.

---

## 13. Frontend UX

### 13.1 App state machine (`components/App.tsx`)

```
boot → (online? 'radar' : 'offline-home')
radar ──tap peer──► picking ──files──► offering ──accept──► sending ──done──► sent ──► radar
radar ◄──────────────────────── incoming (sheet) ──accept──► receiving ──complete──► received
offline-home → qr-show(offer) → qr-scan(answer) → connected → picking… (as above)
offline-home → qr-scan(offer) → qr-show(answer) → connected → incoming… (as above)
any → error (inline, recoverable) → radar / offline-home
```

Incoming offers can arrive on any idle screen; they always present as a bottom sheet over the current screen.

### 13.2 Design system

**Direction:** calm, precise, "hardware-like". Dark by default, light supported, follows system. Big type for the numbers that matter (MB/s, ETA), tabular numerals, generous tap targets, everything reachable by thumb (primary actions in a sticky bottom bar / sheets).

Tokens (`globals.css`, CSS variables; Tailwind v4 `@theme`):

```
--bg           #0A0A0B   (light #F7F7F8)
--surface      #141416   (light #FFFFFF)
--surface-2    #1C1C1F   (light #F0F0F2)
--hairline     rgba(255,255,255,.08)  (light rgba(0,0,0,.08))
--text         #F5F5F7   (light #0F0F10)
--muted        #8A8A93   (light #6B6B75)
--accent       #7CFF6B   (light #16A34A)   ← progress, success, "direct" chip
--accent-ink   #052E0A   (text on accent)
--warn         #FFC65C
--danger       #FF5C5C
--radius-card  20px   --radius-pill 999px   --radius-sheet 28px
--shadow-sheet 0 -12px 40px rgba(0,0,0,.45)
font-sans: Geist Sans · font-mono: Geist Mono (all numerals: `font-variant-numeric: tabular-nums`)
type scale: 12 / 14 / 16 / 20 / 28 / 44(display numbers)
spacing: 4-pt grid · min tap target 44×44 · page gutter 20px · safe-area insets everywhere
```

Motion (`motion`): sheets spring `{ stiffness: 420, damping: 38 }`; radar ring slow pulse 2.4 s; peer chips fade+scale in; progress ring uses `stroke-dashoffset` driven by a ref (not React state per chunk). All disabled under `prefers-reduced-motion`.

### 13.3 Screens (mobile wireframes)

**Radar (home)**
```
┌──────────────────────────────┐
│ linkit           ● direct ⓘ │  ← network chip: "on Wi-Fi · room 4 devices" / "offline"
│                              │
│      ╭───────────────╮       │
│      │   🦊 Brave Fox │ ✎    │  ← IdentityCard (tap name to edit; emoji picker)
│      ╰───────────────╯       │
│                              │
│        ·   🐙        ·       │
│     ·        ◎        🦉     │  ← Radar: you at center, peers on ring, pulse
│        ·         🐢    ·     │
│                              │
│  Nearby                      │
│  🐙 Quiet Octopus  iPhone  › │  ← PeerRow (tap = pick files → send)
│  🦉 Calm Owl       MacBook › │
│  🐢 Swift Turtle   Pixel   › │
│                              │
│  No one here? Same Wi-Fi?    │  ← empty state copy + two buttons
│ [ Pair with code ] [ Offline ]│  ← sticky bottom bar
└──────────────────────────────┘
```

**Pair sheet** — two tabs: *Show code* (six huge digits, "Enter this on the other device") / *Enter code* (6 boxes, auto-advance, numeric keypad). Third row: *Offline (no internet)* → QR wizard.

**QR wizard** — full-bleed: step indicator (1/2), giant QR on white card OR camera viewfinder with a rounded-square reticle; caption copy per role; 30 s ring on the answer step; "Start over" ghost button.

**File picker** — native input opens immediately on peer tap (mobile). Desktop: drop zone overlay covers the whole page on `dragenter`; "Choose files" + "Choose folder" buttons. After selection: review list (name, size, type icon), total, remove ×, **Send to 🐙 Quiet Octopus** primary button.

**Incoming sheet**
```
┌──────────────────────────────┐
│ 🦊 Brave Fox wants to send   │
│ 12 files · 2.4 GB            │
│ 📷 8 photos 🎬 3 videos 📄 1 │
│ Safety code  🍉 🚀 🐝 🌙      │  ← compare on both screens
│ Free space   58 GB ✓         │
│ [ Decline ]   [ Accept ]     │
└──────────────────────────────┘
```

**Transfer view**
```
┌──────────────────────────────┐
│ ← Sending to 🐙 Quiet Octopus│
│                              │
│         ╭────────╮           │
│         │  62 %  │           │  ← ProgressRing, display numerals
│         ╰────────╯           │
│   9.4 MB/s        1:12 left  │  ← mono, tabular; "direct" chip beneath
│                              │
│ ✓ IMG_0412.HEIC       4.1 MB │
│ ● VID_0413.MOV   38%  812 MB │  ← per-file rows, virtualized past 50 rows
│ ○ IMG_0414.HEIC       3.9 MB │
│                              │
│ Keep this screen on          │  ← banner if no wake lock
│ [        Cancel          ]   │
└──────────────────────────────┘
```

**Received view** — per-file rows with `Share` / `Save` icon buttons (opfs) or "Saved to ~/Downloads/linkit" (fsa); **Save all (.zip)** primary when > 1 file on opfs; **Clear** ghost.

**Debug panel** — hidden; 5 taps on the wordmark: candidate pair, addresses, RTT, chunk, bufferedAmount, written/s, sink tier, UA.

### 13.4 Copy (voice: short, plain, confident)

- Empty radar: "No devices nearby yet. Open linkit on the other device — same Wi-Fi."
- Isolation failure: "This Wi-Fi blocks devices from talking to each other (common on guest networks). Try a personal hotspot, or the same home router."
- Offline entry: "No internet? No problem. Pair by scanning QR codes."
- Slow band hint (when < 2 MB/s for 10 s on phone↔phone): "Slow? Both devices on 5 GHz Wi-Fi helps a lot."
- Background: "Transfers pause when linkit is in the background."

### 13.5 Accessibility

Focus rings on all controls; `aria-live="polite"` region for progress at 10 s intervals; sheets trap focus, close on Esc/scrim; hit areas ≥ 44 px; color is never the only status signal (icons ✓ ● ○ ✕); QR always black-on-white.

### 13.6 Rendering performance rules

- Transfer byte counters live in refs; a 4 Hz `setInterval` copies them into state. **No `setState` per chunk.**
- Progress ring and per-file bars update via `style` mutation in that 4 Hz tick.
- File rows: virtualize (simple windowing; no dependency) past 50 files.
- No re-creation of `Peer`/`Sink` objects on re-render — hold them in a `useRef`/module singleton.

---

## 14. Security & privacy

- Transport: DTLS 1.2+ (mandatory in WebRTC). Files are end-to-end encrypted between the two browsers.
- Signaling MITM (online mode only): the Ably channel or a compromised server could swap DTLS fingerprints. Mitigation: **SAS emoji** — after `ready`, both sides compute `sha256(sort([localFp, remoteFp]).join('|'))` from `pc.getStats()` certificate fingerprints (or parse `a=fingerprint` from local/remote descriptions) → map first 4 bytes to a 4-emoji code from a fixed 64-emoji table → shown on the Incoming sheet and Transfer view. Users compare only when they care. Offline QR mode carries the fingerprint in the QR — no MITM surface.
- Nothing is auto-accepted. Every transfer requires an explicit Accept on the receiver.
- Room grouping by IP means strangers behind the same CGNAT/public IP may see each other (PairDrop has the same property). Mitigations: Accept gate, SAS, "Pair with code" for certainty, and names/emoji are random with no PII.
- Server stores nothing. IPs are salted-hashed in memory per request and never logged. Ably sees presence metadata (random name/emoji/device type) and SDP blobs (contain local IPs or mDNS names) — document this in the privacy note.
- Headers (`next.config.ts`): `Permissions-Policy: camera=(self)`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Content-Type-Options: nosniff`. No COOP/COEP needed (no SharedArrayBuffer).
- File names from the manifest are sanitized before touching FSA paths: strip `..`, path separators, control chars; cap at `MAX_NAME`.

---

## 15. Performance rules (do / don't)

| Do | Don't |
|---|---|
| One `Peer` per pair, reused | New connection per transfer or per file |
| `CHUNK` from negotiated `maxMessageSize` (typically 256 KiB Chrome↔Chrome, 16 KiB with old Safari) | Fixed 16 KiB everywhere (3–5× more JS calls than needed) |
| `bufferedamountlow` gating with 4 MiB / 1 MiB | `setTimeout` pacing, or `await` per `send` |
| 4-chunk disk read-ahead | `await file.slice().arrayBuffer()` serially |
| Stream to FSA / OPFS via Worker | Accumulate `ArrayBuffer[]` then `new Blob()` |
| Application window (32 MiB) on acked-written bytes | Unbounded receiver memory when disk is slow |
| Wake lock + visibility handling | Silent stalls when the phone locks |
| Show receiver-truth speed | Show sender `bufferedAmount`-based speed |

Expected results after M7 (record real numbers in `docs/BENCHMARKS.md`): laptop↔laptop 5 GHz 15–40 MB/s; Android↔Mac 8–20 MB/s; Android↔iPhone 3–10 MB/s; 1000×50 KB files within 20 % of a single 50 MB file.

---

## 16. Edge cases & error handling matrix

| Situation | Detection | Behavior / copy |
|---|---|---|
| No peers in room | presence empty 5 s | Empty state + code/offline buttons |
| IPv4 vs IPv6 split rooms | user reports | "Pair with code" always available; show `ipFamily` in debug |
| AP isolation | `iceConnectionState failed`, both in same room | Isolation message (§13.4) |
| Offline QR: answer scanned too late | `iceConnectionState failed` on B | "Timed out — start over" both sides |
| Receiver low storage | `estimate()` before accept | opfs: block with number; fsa: allow |
| File changed/unreadable mid-send | size mismatch / `NotReadableError` | `error: changed|unreadable` → both sides message, transfer ends |
| Tab hidden / phone locked | `visibilitychange` | Wake lock; banner; resume logic on reconnect |
| Connection drop mid-transfer | `connectionState` | 3 s grace → ICE restart → `resume` (online); offline → re-pair to resume |
| Sender closes tab | `bye` / channel close | Receiver: keep completed files, delete partial, toast |
| Duplicate names in one manifest | pre-check | Suffix `(1)`, `(2)` |
| Names with path chars / very long | sanitize | Strip / truncate; keep extension |
| > 1 offer at once | `busy` | Decline with "busy" toast on sender |
| Old browser (no OPFS sync, no FSA) | env probe | Receiving disabled with update hint; sending still works |
| iOS photo picker re-encodes HEIC→JPEG | n/a | Note in FAQ; nothing to fix |
| Chrome LNA prompt (future) | `connectionState failed` + Chrome ≥ 14x | Add permission-explainer state; no rewrite |

---

## 17. Testing & benchmark protocol

**Unit (vitest):** SDP codec round-trip on committed fixtures (Chrome/Safari/Firefox offers and answers, with mDNS and IPv4/IPv6 candidates); frame encode/decode; zod schemas; name sanitizer; speed EMA.

**Device matrix (manual, every milestone from M3):**
Android Chrome ↔ iPhone Safari · Android Chrome ↔ Mac Chrome · iPhone Safari ↔ Mac Safari · Mac Chrome ↔ Windows Edge · Firefox desktop as receiver (opfs tier) · iPad.

**Benchmark set:** `big.bin` 2 GiB · `mid/` 100 × 20 MB · `many/` 1000 × 50 KB · `photos/` 300 real HEIC/JPG · `tree/` nested folders (fsa path recreation).

**Runs per pair:** 5 GHz same router · 2.4 GHz · iPhone personal hotspot (offline QR, airplane mode + hotspot) · Android hotspot · sender backgrounded 20 s mid-transfer · cancel at 50 % then new transfer · pull Wi-Fi 5 s mid-transfer (resume) · low-storage refusal.

**Record:** MB/s (receiver truth), candidate pair type, CHUNK, CPU temp anecdotes, failures. Commit to `docs/BENCHMARKS.md`. Tune `HIGH_WATER`/`CHUNK_MAX` only with a before/after row here.

**Two-tab local smoke:** two Chrome profiles on the same machine hit `https://localhost:3000`; both land in the same room (same IP); transfer `mid/`; asserts complete + byte counts. Run before every push.

---

## 18. Milestones (build order + acceptance)

**M1 — Skeleton & identity (½ day)**
Next 16 + Tailwind v4 + Geist + tokens; `lib/identity.ts`; `/api/token`; Ably presence; Radar shows peers across two devices on the same Wi-Fi; "Pair with code" works. No transfer yet.
*Accept:* two devices see each other within 3 s on the same router and via code across networks.

**M2 — Peer connection (½ day)**
`Peer` with perfect negotiation, negotiated channels, `hello`, CHUNK negotiation, DebugPanel with candidate pair. Tap a peer → connected chip.
*Accept:* `host↔host` pair shown between Android and iPhone; ctrl round-trip works.

**M3 — Transfer engine + FSA sink (1–1½ days)**
Manifest, offer/accept, frames, sender loop with backpressure + window, receiver, FSA sink, TransferView with truthful speed, cancel.
*Accept:* 2 GiB file Mac → Mac at ≥ 15 MB/s on 5 GHz; 1000 small files within 20 % of one big file; memory flat in DevTools.

**M4 — OPFS sink + Save/Share/Zip (1 day)**
Worker writer, tier detection, ReceivedView, Share/Save, `client-zip` "Save all", inbox persistence + Clear, storage estimate gate.
*Accept:* 3 GB video Android → iPhone completes and saves to Photos via Share; 300 photos → single zip → Files; RAM flat on iPhone.

**M5 — Offline QR mode (1 day)**
Codec + tests, QR show/scan UI, offline detection, `OFFLINE_CFG`, timing ring.
*Accept:* two phones, airplane mode, one hotspot: pair in < 20 s and transfer 500 MB with no internet.

**M6 — PWA, wake lock, resume, polish (1 day)**
Serwist precache, manifest/icons, install hints, wake lock, visibility banners, ICE-restart resume, error copy, a11y pass, light theme, reduced motion.
*Accept:* app opens with Wi-Fi on and internet off; pulling Wi-Fi for 5 s mid-transfer resumes without restarting the file.

**M7 — Benchmarks & tuning (½ day)**
Run §17, write `docs/BENCHMARKS.md`, adjust constants only with evidence, write README.

---

## 19. Deployment

**Ably:** create a free app → copy the root API key → `ABLY_API_KEY`. Enable *Presence* on channels (default on). No other config.

**Vercel:** import the repo; framework Next.js; env vars `ABLY_API_KEY`, `ROOM_SALT` (32 random bytes hex) for Production + Preview. Hobby plan is sufficient. Custom domain recommended because the QR URL embeds the host (`https://<host>/#o=…`); keep it short.

**Local dev on real phones (HTTPS is mandatory for WebRTC + camera + PWA):**
`pnpm dev --experimental-https` (Next generates a local cert via mkcert; trust it on each phone once), open `https://<your-lan-ip>:3000`. Alternatively push a branch and test on the Vercel preview URL — simplest for iPhone.

**Analytics:** none in v1. If ever added, count only anonymous events (transfer started/completed, bytes bucketed, tier, pair type). Never file names.

---

## 20. Later (v2 backlog, not now)

- TURN relay (Cloudflare Calls TURN free 1 TB/mo) for cross-network with an explicit "uses internet data" warning.
- Persistent pairing (shared secret → private room) like PairDrop.
- Resume across reloads (persist transfer state to IndexedDB; FSA handle permission re-prompt).
- Web Share Target (Android "Share to linkit").
- Text/clipboard snippets on the ctrl channel.
- Paste-code fallback for camera-less desktops in offline mode.
- Self-hosted signaling (60-line `ws` server; `SignalingTransport` already abstracts it) if Ably limits or costs ever matter.
- Per-file skip during a transfer.

---

## Appendix A — Research facts this plan relies on

- WebRTC data channels underperform raw TCP by design (SCTP congestion control tuned for interactive media); ~50–100 Mbps typical where TCP would do 500 Mbps on the same link. `usrsctp`-based stacks are CPU-bound near 500 Mbit/s on desktop; browsers keep the default 128 KiB SCTP window.
- Chromium closes the channel on messages > 256 KiB; 16 KiB is the universally safe chunk; `pc.sctp.maxMessageSize` exposes the negotiated max. Throughput pattern: send until buffer fills, wait for `bufferedamountlow`; `setTimeout` pacing tanks throughput; send buffer hard cap 16 MiB.
- PairDrop/Snapdrop: signaling server only; same-public-IP rooms; files never touch the server. In a 3-way test PairDrop was slowest; gap appears > 500 MB.
- LocalSend slowness is dominated by per-file HTTP POSTs (1 MB/s → 80 KB/s as file count grows; a single no-compression zip of the same data ran steadily at 4 MB/s on 2.4 GHz) and by TLS overhead (~6 MB/s cap with encryption on). iPad↔PC reports as low as 2.2 Mb/s.
- `client-zip` streams with constant memory (~36 MB RSS for ~6 GB) and v2 writes ZIP64.
- Safari lacks File System Access pickers on all platforms and lacks service-worker streamed downloads (StreamSaver falls back to Blob). OPFS with sync access handles is available in Safari, Chrome, Firefox → disk-backed staging is the universal fallback.
- Chrome 142+ Local Network Access permission gates fetch/subresources; WebRTC/WebSockets/WebTransport "not yet gated", planned.
- mDNS host candidates hide LAN IPs; peers on the same broadcast domain still connect; Chrome exposes real IPs once the origin has camera/mic permission.
- Serverless-QR WebRTC pairing is proven; compact encodings bring SDP from ~2.5 KB to well under 200 bytes.
- Direct Sockets (raw TCP/UDP) exist only for Chrome Isolated Web Apps on desktop — not usable by a normal website. Vercel functions do not support WebSockets.

Sources: handrive.ai (WebRTC vs file transfer) · sctplab/usrsctp#245 · lgrahl.de (DC size limits) · blog.mozilla.org/webrtc (large messages) · developer.mozilla.org (bufferedamountlow, perfect negotiation) · schlagmichdoch/PairDrop docs · makeuseof.com (LocalSend/Blip/PairDrop test) · localsend/localsend#1657, #2010, #899, #384, discussions #2045/#1551 · Touffy/client-zip · jimmywarting/StreamSaver.js#69 · developer.chrome.com/blog/local-network-access · bloggeek.me (mDNS) · magarcia.io (air-gapped WebRTC QR) · developer.chrome.com/docs/iwa/direct-sockets.
