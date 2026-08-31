import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Used by the client to tell "no internet" from "no peers". */
export async function GET() {
  return NextResponse.json(
    { ok: true, signaling: !!process.env.ABLY_API_KEY },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function HEAD() {
  return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}
