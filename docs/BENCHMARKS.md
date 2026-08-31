# Benchmarks

## 2026-08-31 — automated two-context validation

Two headless Chromium contexts in **one process**, over loopback, on a machine
that was simultaneously downloading the gcloud SDK. The **throughput numbers
here are meaningless** — no radio, no second device, contended network. What
these runs do establish is **correctness** and the **shape** of the cost curve.

Receiver forced to the OPFS tier (`delete window.showDirectoryPicker`), which is
the path Safari, Firefox and Android Chrome take.

### Single file, integrity checked

| Metric | Result |
|---|---|
| Payload | 8 MB incompressible (`randomBytes`) |
| Candidate pair | `host ↔ host` — reported as **direct** |
| Wall clock | 4.4 s |
| SHA-256 | **matches source byte-for-byte** ✓ |

### Many files vs one file — the design claim

The whole architecture rests on "one continuous stream, never one request per
file". LocalSend degrades from ~1 MB/s to ~80 KB/s across a thousand files
because it issues an HTTP POST per file. This is the equivalent measurement:

| Case | Wall clock | Files landed | Bytes |
|---|---|---|---|
| 1 file × 16 MB | 4.5 s | 1 | 16,777,216 ✓ |
| 256 files × 64 KB | 5.1 s | 256 | 16,777,216 ✓ |

**Ratio: 1.13×** against a 1.20× acceptance bar → **PASS**.

256 files cost 13% more than a single file of the same total size. The residual
is per-file `close()`/commit on the sink, not per-file connection setup.

## 2026-08-31 — first real hardware measurement

iPhone (iOS 26, Chrome) → MacBook Air M2 (macOS 26, Chrome), both on the same
Wi-Fi. Receiver on the OPFS tier.

| Metric | Result |
|---|---|
| Payload | 118 MB video (`.mp4`, already compressed) |
| Candidate pair | `host ↔ host` — **direct** |
| Throughput | **6.0 MB/s** |
| Data used for file bytes | **none** — never left the LAN |

### The same pair, an hour earlier

| Setup | Chip | Throughput |
|---|---|---|
| iPhone on 5G, Mac on Wi-Fi | `via router` | 0.52 → 0.99 MB/s |
| Both on the same Wi-Fi | `direct` | **6.0 MB/s** |

A 6x difference from one variable. The slow figure was the carrier uplink, not
the transport, and it was billed as mobile data. This is why the link type is
now stated in the UI rather than inferred: without it the obvious conclusion is
"the app is slow", and the actual fault is invisible.

Sits inside the 3–10 MB/s the plan predicted for phone-to-phone-class hardware,
at the upper end — the Mac being the receiver helps, since it writes to disk
faster than a phone can.

## Still to measure (needs real hardware — PLAN §17)

Nothing below has been run. Every speed figure in `PLAN.md` §15 remains a
prediction until these are done.

- [x] ~~iPhone ↔ Mac, same Wi-Fi~~ — 6.0 MB/s, direct (2026-08-31)
- [ ] Android Chrome ↔ iPhone Safari, 5 GHz — the headline case
- [ ] Android Chrome ↔ Mac Chrome (FSA tier on the receiver)
- [ ] Mac ↔ Mac, 5 GHz — expect the highest number
- [ ] 2.4 GHz vs 5 GHz on the same pair
- [ ] iPhone personal hotspot, airplane mode, offline QR pairing
- [ ] Sender backgrounded 20 s mid-transfer (wake lock + resume)
- [ ] Wi-Fi pulled for 5 s mid-transfer (ICE restart + `resume`)
- [ ] > 4 GB single file to an iPhone (the OPFS-on-disk claim)
- [ ] 1000 small files on real phones
- [ ] Low-storage refusal path

## Fixed during validation

**OPFS tier was never selected on any device except desktop Chrome/Edge.**
`hasOPFS()` tested for `createSyncAccessHandle` on the main thread, where it does
not exist — the method is `[Exposed=DedicatedWorker]`. Detection therefore
returned `'none'`, and every receiver that wasn't desktop Chrome declined
incoming transfers with "this browser is too old". The probe now runs inside the
worker. Caught only because the end-to-end test asserted on received bytes
rather than on UI state.
