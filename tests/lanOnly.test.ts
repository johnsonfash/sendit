import { describe, expect, it } from 'vitest';
import { OFFLINE_CFG, ONLINE_CFG } from '@/lib/rtc/peer';
import { isDirect, pairLabel, usesInternet } from '@/lib/rtc/stats';

/**
 * The product guarantee: file bytes never leave the local network.
 *
 * It rests entirely on there being no ICE servers. A STUN server would hand the
 * browser its own public address, and a device on mobile data would then happily
 * connect over the internet — slower, and billed to the user. That regression is
 * one innocent-looking config line, so it gets a test.
 */
describe('LAN-only guarantee', () => {
  it('configures no STUN or TURN servers', () => {
    for (const cfg of [ONLINE_CFG, OFFLINE_CFG]) {
      expect(cfg.iceServers).toEqual([]);
    }
  });

  it('never accepts an ICE server being added back', () => {
    const withStun = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
    // Guard against someone "fixing connectivity" by pasting this in.
    expect(withStun.iceServers).not.toEqual(ONLINE_CFG.iceServers);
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
    expect(pairLabel(pair('host', 'srflx'))).toBe('over the internet');
    expect(pairLabel(pair('relay', 'relay'))).toBe('relayed');
    expect(pairLabel(null)).toBe('connecting');
  });
});
