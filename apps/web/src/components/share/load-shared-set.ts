// SERVER ONLY. What both /s/ pages do first: the per-IP read limit (before any database work),
// then the set behind the token. A bad token of any kind is the app's ordinary 404.
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { clientIpHashOf } from '@/lib/client-ip';
import { admitJobRead } from '@/lib/read-rate-limit';
import { getSharedSet } from '@/lib/set-share-server';
import type { SharedSet } from '@/lib/set-share';

export async function loadSharedSet(token: string): Promise<SharedSet | 'rate_limited'> {
  // clientIpHashOf reads request.headers only.
  const req = { headers: await headers() } as unknown as NextRequest;
  if (!admitJobRead(clientIpHashOf(req))) return 'rate_limited';
  return (await getSharedSet(token)) ?? notFound();
}
