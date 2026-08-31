import { describe, expect, it } from 'vitest';
import {
  compactToSdp,
  decodeCompact,
  decodeSignalFromText,
  encodeCompact,
  encodeSignalToText,
  extractPayload,
  sdpToCompact,
} from '@/lib/signaling/qr';

/**
 * Representative data-channel SDPs. Chrome hides LAN IPs behind mDNS names,
 * Firefox emits raw IPv4 host candidates, Safari answers with setup:active.
 */
const CHROME_OFFER = [
  'v=0',
  'o=- 1234567890123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=candidate:1829696780 1 udp 2122260223 6f9e1b47-3f6a-4a9c-9f4e-2c1d0a7b5e33.local 54321 typ host generation 0 network-id 1',
  'a=candidate:8390 1 tcp 1518280447 6f9e1b47-3f6a-4a9c-9f4e-2c1d0a7b5e33.local 9 typ host tcptype active generation 0',
  'a=ice-ufrag:Xk3Q',
  'a=ice-pwd:mQ8kPzR2vT7wYb1nLc4dHj9F',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 3D:8B:1C:44:9A:2E:57:F0:6B:D1:88:23:AC:5F:90:E4:71:0D:B6:32:59:CE:47:1A:8F:24:D0:63:95:7B:E2:11',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
].join('\r\n');

const FIREFOX_ANSWER = [
  'v=0',
  'o=mozilla...THIS_IS_SDPARTA-99.0 900 0 IN IP4 0.0.0.0',
  's=-',
  't=0 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=candidate:0 1 UDP 2122252543 192.168.1.42 51234 typ host',
  'a=candidate:1 1 UDP 2122187007 fd12:3456:789a:1::5 51235 typ host',
  'a=candidate:2 1 UDP 1686052863 fe80::1c2d:3e4f:5a6b:7c8d 51236 typ host',
  'a=ice-ufrag:9f2c',
  'a=ice-pwd:0aB1cD2eF3gH4iJ5kL6mN7oP',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:active',
  'a=mid:0',
  'a=sctp-port:5000',
].join('\r\n');

const SAFARI_ANSWER = [
  'v=0',
  'o=- 5555 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2113937151 10.0.0.7 61000 typ host',
  'a=ice-ufrag:AbCd',
  'a=ice-pwd:zZyYxXwWvVuUtTsSrRqQpPoO',
  'a=fingerprint:sha-256 01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F:20',
  'a=setup:passive',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:65536',
].join('\r\n');

describe('compact SDP codec', () => {
  it('round-trips a Chrome offer with an mDNS candidate', () => {
    const sig = sdpToCompact(CHROME_OFFER, 'offer', 'Pixel 9 Pro');
    const back = decodeCompact(encodeCompact(sig));

    expect(back.ufrag).toBe('Xk3Q');
    expect(back.pwd).toBe('mQ8kPzR2vT7wYb1nLc4dHj9F');
    expect(back.name).toBe('Pixel 9 Pro');
    expect(back.isAnswer).toBe(false);
    expect(back.sctpPort).toBe(5000);
    expect(back.maxMessageSize).toBe(262144);
    expect([...back.fingerprint]).toEqual([...sig.fingerprint]);
    // The TCP candidate must be dropped; only the UDP mDNS host survives.
    expect(back.candidates).toHaveLength(1);
    expect(back.candidates[0]!.address).toBe('6f9e1b47-3f6a-4a9c-9f4e-2c1d0a7b5e33.local');
    expect(back.candidates[0]!.port).toBe(54321);
    expect(back.candidates[0]!.type).toBe('host');
  });

  it('keeps IPv4 and IPv6 but drops link-local addresses', () => {
    const sig = sdpToCompact(FIREFOX_ANSWER, 'answer', 'Laptop');
    const back = decodeCompact(encodeCompact(sig));
    const addrs = back.candidates.map((c) => c.address);

    expect(addrs).toContain('192.168.1.42');
    expect(addrs).toContain('fd12:3456:789a:1::5');
    expect(addrs.some((a) => a.startsWith('fe80:'))).toBe(false);
    expect(back.isAnswer).toBe(true);
  });

  it('preserves the DTLS setup role', () => {
    const passive = decodeCompact(encodeCompact(sdpToCompact(SAFARI_ANSWER, 'answer', 'iPhone')));
    expect(passive.setupPassive).toBe(true);
    expect(compactToSdp(passive).sdp).toContain('a=setup:passive');

    const active = decodeCompact(encodeCompact(sdpToCompact(FIREFOX_ANSWER, 'answer', 'PC')));
    expect(active.setupPassive).toBe(false);
    expect(compactToSdp(active).sdp).toContain('a=setup:active');
  });

  it('rebuilds an SDP that carries every field the far side needs', () => {
    const { type, sdp } = compactToSdp(
      decodeCompact(encodeCompact(sdpToCompact(CHROME_OFFER, 'offer', 'Phone'))),
    );

    expect(type).toBe('offer');
    expect(sdp).toContain('a=ice-ufrag:Xk3Q');
    expect(sdp).toContain('a=ice-pwd:mQ8kPzR2vT7wYb1nLc4dHj9F');
    expect(sdp).toContain('m=application 9 UDP/DTLS/SCTP webrtc-datachannel');
    expect(sdp).toContain('a=max-message-size:262144');
    expect(sdp).toContain('typ host');
    // Without this the far side waits for candidates that will never arrive.
    expect(sdp).toContain('a=end-of-candidates');
    expect(sdp).toMatch(/a=fingerprint:sha-256 3D:8B:1C:44/);
  });

  it('fits comfortably inside one scannable QR code', () => {
    const text = encodeSignalToText(CHROME_OFFER, 'offer', 'Pixel 9 Pro');
    // Raw SDP is ~1.1 KB here; the budget that keeps QR versions low is ~300.
    expect(text.length).toBeLessThan(300);
    expect(text.length).toBeLessThan(CHROME_OFFER.length / 3);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding
  });

  it('accepts a bare payload or a full pairing URL', () => {
    const text = encodeSignalToText(CHROME_OFFER, 'offer', 'Phone');
    expect(extractPayload(text)).toBe(text);
    expect(extractPayload(`https://sendit.app/#o=${text}`)).toBe(text);
    expect(extractPayload(`https://sendit.app/?o=${text}&x=1`)).toBe(text);

    const decoded = decodeSignalFromText(`https://sendit.app/#o=${text}`);
    expect(decoded.type).toBe('offer');
    expect(decoded.name).toBe('Phone');
    expect(decoded.sdp).toContain('a=ice-ufrag:Xk3Q');
  });

  it('rejects a payload from an incompatible version', () => {
    const bytes = encodeCompact(sdpToCompact(CHROME_OFFER, 'offer', 'x'));
    bytes[0] = 99;
    expect(() => decodeCompact(bytes)).toThrow(/unsupported QR version/);
  });

  it('throws on an SDP with no ICE credentials rather than emitting junk', () => {
    expect(() => sdpToCompact('v=0\r\ns=-\r\n', 'offer', 'x')).toThrow();
  });
});
