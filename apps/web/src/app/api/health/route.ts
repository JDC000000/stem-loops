import { NextResponse } from 'next/server';

import { servicesOk } from '@/lib/service-health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET (and HEAD) /api/health: 200 while songs are being processed, else 503. For an outside uptime checker: no
// login, and the body says only yes or no. What is checked, and the limits: lib/service-health.ts.
export async function GET() {
  const ok = await servicesOk();
  return NextResponse.json({ ok }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}
