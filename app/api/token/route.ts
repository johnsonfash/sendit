import { createHash, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Group devices that share a public IP into one room. IPv6 is truncated to the
 * /64 prefix so privacy-extension address rotation on the same LAN still lands
 * in the same room.
 */
function normalizeIp(ip: string): { key: string; family: 'v4' | 'v6' } {
  const clean = ip.trim().replace(/^\[|\]$/g, '');
  if (clean.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(clean)) {
    const hextets = clean.split(':');
    // Keep the first four groups (the /64 prefix); ignore any zone id.
    return { key: hextets.slice(0, 4).join(':').toLowerCase(), family: 'v6' };
  }
  return { key: clean, family: 'v4' };
}

function clientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.headers.get('x-real-ip')?.trim() || '0.0.0.0';
}

export async function POST(req: Request) {
  let peerId = '';
  try {
    const body = (await req.json()) as { peerId?: unknown };
    if (typeof body.peerId === 'string' && UUID_RE.test(body.peerId)) peerId = body.peerId;
  } catch {
    /* empty body is fine */
  }
  if (!peerId) peerId = randomUUID();

  const { key, family } = normalizeIp(clientIp(req));
  const salt = process.env.ROOM_SALT || 'linkit-dev-salt';
  const roomId = createHash('sha256').update(`${salt}:${key}`).digest('hex').slice(0, 16);

  const apiKey = process.env.ABLY_API_KEY;
  if (!apiKey) {
    // Offline/QR pairing still works without this; the UI degrades gracefully.
    return NextResponse.json(
      {
        error: 'signaling_unconfigured',
        message: 'ABLY_API_KEY is not set. Offline QR pairing still works.',
        peerId,
        roomId,
        ipFamily: family,
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const Ably = await import('ably');
    const rest = new Ably.Rest({ key: apiKey });
    const tokenRequest = await rest.auth.createTokenRequest({
      clientId: peerId,
      ttl: 60 * 60 * 1000,
      capability: {
        // Presence rooms: discovery only.
        'room:*': ['presence', 'subscribe'],
        // Anyone may address us; we only listen on our own channel.
        'peer:*': ['publish'],
        [`peer:${peerId}`]: ['subscribe', 'publish'],
      },
    });

    return NextResponse.json(
      { tokenRequest, peerId, roomId, ipFamily: family },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    console.error('[linkit] token error', err);
    return NextResponse.json(
      { error: 'token_failed', message: 'Could not mint a signaling token.', peerId, roomId },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
