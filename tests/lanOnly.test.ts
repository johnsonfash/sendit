import { describe, expect, it } from 'vitest';
import { OFFLINE_CFG, ONLINE_CFG } from '@/lib/rtc/peer';
import { isDirect, pairLabel, usesInternet } from '@/lib/rtc/stats';

/**
 * The product guarantee: no third party is ever in the data path.
 *
 * That rests on TURN being absent, not on STUN. STUN only tells a browser its
 * own public address and never carries a byte of file data; TURN is the one
 * that would relay the transfer through someone else's server. Removing STUN
 * as well looks safer but is not: plenty of routers filter mDNS between
 * clients, and without STUN two devices on the SAME Wi-Fi can fail to connect
 * at all. Adding a TURN url here is the regression this guards.
 */
const urlsOf = (cfg: RTCConfiguration) =>
  (cfg.iceServers ?? []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));

describe('no-relay guarantee', () => {
  it('configures no TURN server anywhere', () => {
    for (const cfg of [ONLINE_CFG, OFFLINE_CFG]) {
      for (const url of urlsOf(cfg)) {
        expect(url.startsWith('turn:')).toBe(false);
        expect(url.startsWith('turns:')).toBe(false);
      }
    }
  });

  it('offline pairing contacts nothing at all', () => {
    expect(OFFLINE_CFG.iceServers).toEqual([]);
  });

  it('uses STUN only, so same-Wi-Fi devices can still find each other', () => {
    expect(urlsOf(ONLINE_CFG).length).toBeGreaterThan(0);
    expect(urlsOf(ONLINE_CFG).every((u) => u.startsWith('stun:'))).toBe(true);
  });
});

const pair = (localType: string, remoteType: string) => ({
  localType,
  remoteType,
  localAddress: '192.168.1.2',
  remoteAddress: '192.168.1.3',
  protocol: 'udp',
  rttMs: 3,
  bytesSent: 0,
  bytesReceived: 0,
});

describe('link classification', () => {
  it('treats host and peer-reflexive pairs as local', () => {
    expect(isDirect(pair('host', 'host'))).toBe(true);
    expect(isDirect(pair('prflx', 'host'))).toBe(true);
    expect(isDirect(pair('host', 'prflx'))).toBe(true);
    expect(usesInternet(pair('host', 'host'))).toBe(false);
  });

  it('treats server-reflexive and relayed pairs as the internet', () => {
    expect(isDirect(pair('srflx', 'srflx'))).toBe(false);
    expect(isDirect(pair('host', 'srflx'))).toBe(false);
    expect(isDirect(pair('relay', 'host'))).toBe(false);
    expect(usesInternet(pair('host', 'srflx'))).toBe(true);
  });

  it('labels links in words a user can act on', () => {
    expect(pairLabel(pair('host', 'host'))).toBe('direct');
    // Peers only ever see each other when they share a public IP, so a
    // reflexive pair means their own router, not the open internet.
    expect(pairLabel(pair('host', 'srflx'))).toBe('via your router');
    expect(pairLabel(pair('relay', 'relay'))).toBe('relayed');
    expect(pairLabel(null)).toBe('connecting');
  });
});
