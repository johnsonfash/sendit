# sendit

**Send files to any device on the same Wi-Fi. No app, no cloud, no mobile data.**

### → [senditfast.vercel.app](https://senditfast.vercel.app)

Open it on two devices on the same network. They find each other automatically.

**Files never touch the internet.** sendit configures no TURN server, so no
relay exists that could carry your data, and it checks the path ICE actually
chose: unless both ends are local addresses the transfer is refused before the
first byte, and cancelled if the path ever changes. Two devices on different
networks fail to connect rather than quietly routing the transfer over the
internet and charging it to someone's mobile data. A STUN server is configured
because some routers block devices from discovering each other directly; STUN
only tells a browser its own address and never carries a byte. Only device
discovery uses the network — a couple of KB, once — and offline QR pairing skips
even that.

Files go browser-to-browser over WebRTC. The server only introduces the two
devices — it never sees a byte of your data. Works Android ↔ iPhone ↔ Mac ↔
Windows ↔ Linux, and keeps working on a hotspot with no internet at all.

## Quick start

```bash
pnpm install
cp .env.local.example .env.local   # optional — see below
pnpm dev                           # http://localhost:3001
```

Without `ABLY_API_KEY` the app boots straight into **offline mode**: automatic
discovery is off, but QR pairing works. That is enough to test a real transfer.

### Testing on real phones

WebRTC, the camera and PWA install all require HTTPS on anything that isn't
`localhost`, so use:

```bash
pnpm dev:https                     # Next generates a local cert
```

then open `https://<your-lan-ip>:3001` on the phone and trust the certificate
once. Deploying a preview to Vercel is usually less friction on iOS.

## How it works

| Step | What happens |
|---|---|
| Discover | Devices sharing a public IP land in the same presence room (or pair with a 6-digit code, or scan a QR offline) |
| Connect | WebRTC handshake, then a direct DTLS-encrypted link over the LAN |
| Transfer | **One** data channel, all files streamed back-to-back as length-framed chunks |
| Store | Straight to disk — File System Access on desktop Chrome/Edge, OPFS via a worker everywhere else |

Two deliberate choices explain most of the performance:

- **One stream, never one-request-per-file.** LocalSend degrades from ~1 MB/s to
  ~80 KB/s across a thousand files because it does an HTTP POST per file. Here,
  1 file and 5,000 files run at the same speed.
- **Never buffer a whole file.** The sender reads 16–256 KiB slices with
  read-ahead; the receiver writes each chunk to disk immediately. This is what
  lets an iPhone receive a file far larger than its RAM.

Expect **3–10 MB/s phone↔phone** and **15–40 MB/s laptop↔laptop** on 5 GHz.
That ceiling is the WebRTC data-channel stack and the radio, not this code.

## Offline mode (hotspot, no internet)

Visit once with internet so the PWA caches itself, then it opens with no network
at all. Pairing is two QR scans: a custom binary codec squeezes the SDP from
~1.1 KB to under 200 bytes so it fits in a small, instantly-scannable code.

## Device names

Devices name themselves as accurately as the platform allows:

| Platform | Method | Result |
|---|---|---|
| Android / Chromium | UA Client Hints `model` | Exact — "Pixel 9 Pro", "Galaxy S24 Ultra" |
| iPhone / iPad | Screen metrics + `safe-area-inset-top` + iOS version | Usually 1–3 candidates, e.g. "iPhone 15 Pro" |
| Mac | WebGL renderer | "Mac (M3 Pro)" |
| Anything else | Platform | "Windows PC" |

Any of it can be overridden by tapping your own name. The identity is a random
UUID mirrored in localStorage **and** IndexedDB, with `storage.persist()`
requested, so a device keeps its name across Safari's 7-day eviction.

## Commands

```bash
pnpm dev         # dev server on :3001 (Turbopack)
pnpm dev:https   # same, with a local HTTPS cert for phone testing
pnpm build       # production build (webpack — Serwist needs it)
pnpm test        # unit tests
pnpm typecheck
pnpm lint
```

## Deploying

Push to Vercel and set `ABLY_API_KEY` and `ROOM_SALT`. The Hobby plan is enough
— the only server code is a token endpoint and a health check.

## Privacy

- Files never touch a server, in any mode.
- The server hashes your IP to make a room id and stores nothing.
- Every transfer needs an explicit Accept, and both screens show a 4-emoji
  safety code derived from the DTLS fingerprints — matching codes mean nobody
  is in the middle.

See `PLAN.md` for the full specification, tuning constants and benchmarks.
