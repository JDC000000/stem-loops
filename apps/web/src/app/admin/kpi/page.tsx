// /admin/kpi — beta health and growth, for Jon only.
//
// GATE (server-side, before any query): getAdminUser() = verified Supabase session whose email
// is on the ADMIN_EMAILS allowlist. Everyone else gets notFound() (HTTP 404, the app's normal
// 404 page): signed out, signed in but not listed, and EVERYONE while ADMIN_EMAILS is unset.
// Never 403 and never a /login redirect, so the route is not disclosed.
//
// Read-only aggregates (lib/admin/kpi.ts), counts only: no email, title, link or file name is
// ever selected. Server Component only; nothing here ships to the browser.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { db } from '@/lib/db';
import { getAdminUser } from '@/lib/admin/gate';
import { loadKpis, sentryIssuesUrl } from '@/lib/admin/kpi';
import { KpiView } from './KpiView';

export const metadata: Metadata = {
  title: 'KPI',
  robots: { index: false, follow: false, nocache: true },
};
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export default async function AdminKpiPage() {
  const admin = await getAdminUser();
  if (!admin) notFound();
  const k = await loadKpis(db);
  return <KpiView k={k} sentryUrl={sentryIssuesUrl()} />;
}
