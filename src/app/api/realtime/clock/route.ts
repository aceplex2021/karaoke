import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/realtime/clock
 * Shared server clock for anchor-based multi-TV sync (Model 2).
 */
export async function GET() {
  return NextResponse.json(
    { serverMs: Date.now() },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
