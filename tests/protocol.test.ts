import { describe, expect, it } from 'vitest';
import {
  CHUNK_MAX,
  CHUNK_MIN,
  Ctrl,
  FRAME_HDR,
  chunkFor,
  decodeFrame,
  encodeFrame,
  formatBytes,
  formatDuration,
  sanitizeName,
  sanitizePath,
  uniqueName,
} from '@/lib/transfer/protocol';

describe('frame codec', () => {
  it('round-trips header fields and payload', () => {
    const payload = new Uint8Array([1, 2, 3, 4, 250, 251]);
    const frame = decodeFrame(encodeFrame(4242, 7, 999, payload).buffer as ArrayBuffer)!;

    expect(frame.seq).toBe(4242);
    expect(frame.fileIndex).toBe(7);
    expect(frame.chunkIndex).toBe(999);
    expect([...frame.payload]).toEqual([...payload]);
  });

  it('handles the largest indices we can ever emit', () => {
    const frame = decodeFrame(
      encodeFrame(0xffff, 0xfffffff0, 0xfffffff1, new Uint8Array(0)).buffer as ArrayBuffer,
    )!;
    expect(frame.seq).toBe(0xffff);
    expect(frame.fileIndex).toBe(0xfffffff0);
    expect(frame.chunkIndex).toBe(0xfffffff1);
    expect(frame.payload.byteLength).toBe(0);
  });

  it('wraps the sequence counter instead of overflowing the field', () => {
    const frame = decodeFrame(encodeFrame(0x1_0001, 0, 0, new Uint8Array(1)).buffer as ArrayBuffer)!;
    expect(frame.seq).toBe(1);
  });

  it('rejects a runt frame', () => {
    expect(decodeFrame(new ArrayBuffer(FRAME_HDR - 1))).toBeNull();
  });
});

describe('chunk negotiation', () => {
  it('never goes below the cross-browser safe size', () => {
    expect(chunkFor(0)).toBe(CHUNK_MIN);
    expect(chunkFor(1024)).toBe(CHUNK_MIN);
    expect(chunkFor(16384)).toBe(CHUNK_MIN);
  });

  it('never exceeds the size Chromium will accept', () => {
    expect(chunkFor(1024 * 1024)).toBe(CHUNK_MAX);
    expect(chunkFor(262144)).toBeLessThanOrEqual(CHUNK_MAX);
  });

  it('always leaves room for the frame header', () => {
    for (const max of [16384, 65536, 131072, 262144, 1048576]) {
      const chunk = chunkFor(max);
      if (max >= CHUNK_MIN + FRAME_HDR + 64) {
        expect(chunk + FRAME_HDR).toBeLessThanOrEqual(Math.max(max, CHUNK_MIN + FRAME_HDR));
      }
      expect(chunk % CHUNK_MIN).toBe(0);
    }
  });
});

describe('name sanitising', () => {
  it('strips path separators, so a name can never escape its folder', () => {
    // The invariant that matters is "no separators left", not "no dots":
    // a literal ".." inside a single filename cannot traverse anything.
    const out = sanitizeName('../../etc/passwd');
    expect(out).not.toContain('/');
    expect(out).not.toContain('\\');
    expect(out).not.toBe('..');
  });

  it('drops traversal segments when rebuilding a folder tree', () => {
    expect(sanitizePath('a/../../b/c.txt')).toEqual(['a', 'b', 'c.txt']);
    expect(sanitizePath('/leading/slash.txt')).toEqual(['leading', 'slash.txt']);
    expect(sanitizePath('../../../etc/passwd')).toEqual(['etc', 'passwd']);
    expect(sanitizePath('./a/./b')).toEqual(['a', 'b']);
  });

  it('removes characters that are illegal on Windows', () => {
    expect(sanitizeName('re:port<1>.txt')).toBe('re_port_1_.txt');
  });

  it('keeps ordinary names, digits and spaces intact', () => {
    expect(sanitizeName('IMG_0412 (1).HEIC')).toBe('IMG_0412 (1).HEIC');
    expect(sanitizeName('report 2026.pdf')).toBe('report 2026.pdf');
  });

  it('never returns an empty name', () => {
    expect(sanitizeName('   ')).toBe('file');
    expect(sanitizeName('..')).toBe('_');
  });

  it('preserves the extension when truncating', () => {
    const long = `${'a'.repeat(400)}.heic`;
    const out = sanitizeName(long);
    expect(out.length).toBeLessThanOrEqual(255);
    expect(out.endsWith('.heic')).toBe(true);
  });

  it('de-duplicates collisions the way a file manager would', () => {
    const taken = new Set<string>();
    expect(uniqueName('a.txt', taken)).toBe('a.txt');
    expect(uniqueName('a.txt', taken)).toBe('a (1).txt');
    expect(uniqueName('a.txt', taken)).toBe('a (2).txt');
    expect(uniqueName('noext', taken)).toBe('noext');
    expect(uniqueName('noext', taken)).toBe('noext (1)');
  });
});

describe('control message schema', () => {
  it('accepts a well-formed offer', () => {
    const ok = Ctrl.safeParse({
      t: 'offer',
      transferId: 'abc',
      seq: 1,
      totalBytes: 10,
      chunk: 16384,
      files: [
        { index: 0, name: 'a.txt', size: 10, type: 'text/plain', lastModified: 1, relPath: 'a.txt' },
      ],
    });
    expect(ok.success).toBe(true);
  });

  it('rejects a sequence number that cannot fit the wire field', () => {
    const bad = Ctrl.safeParse({
      t: 'offer',
      transferId: 'abc',
      seq: 70000,
      totalBytes: 0,
      chunk: 16384,
      files: [],
    });
    expect(bad.success).toBe(false);
  });

  it('rejects an unknown message type', () => {
    expect(Ctrl.safeParse({ t: 'drop-table', transferId: 'x' }).success).toBe(false);
  });

  it('rejects a negative size', () => {
    const bad = Ctrl.safeParse({
      t: 'progress',
      transferId: 'x',
      written: -1,
      index: 0,
      offset: 0,
    });
    expect(bad.success).toBe(false);
  });
});

describe('formatting', () => {
  it('formats byte counts the way the UI shows them', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
  });

  it('formats durations, including stalled transfers', () => {
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(72)).toBe('1:12');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatDuration(Infinity)).toBe('--');
  });
});
