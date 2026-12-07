// /admin/kpi — beta health and growth, for Jon only.
//
// GATE, twice, both server-side and before any query:
//   1. src/middleware.ts: every request under /admin from anyone but the admin is rewritten to a
//      path with no route, so it gets exactly the response of any other missing path (status,
//      body, stylesheets, RSC payload). The path is matched raw and percent-decoded
//      (`/%61dmin/kpi`, `/admin%2Fkpi`: isAdminPath). This module, and its CSS, never run for them.
//   2. here: getAdminUser() again (verified Supabase session, CONFIRMED auth email on the
//      ADMIN_EMAILS allowlist), notFound() otherwise, in case the middleware is ever bypassed.
// Never 403 and never a /login redirect.
//
// Read-only aggregates (lib/admin/kpi.ts), counts only: no email, title, link or file name is
// ever selected. A statement past STATEMENT_TIMEOUT_MS renders "Timed out", not a hang.
// Server Component only; nothing here ships to the browser.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { db } from '@/lib/db';
import { getAdminUser } from '@/lib/admin/gate';
import { isStatementTimeout, loadKpis, sentryIssuesUrl, STATEMENT_TIMEOUT_MS, TOTAL_DEADLINE_MS, type Kpis } from '@/lib/admin/kpi';
import { KpiTimedOut, KpiView } from './KpiView';

export const metadata: Metadata = {
  title: 'KPI',
  robots: { index: false, follow: false, nocache: true },
};
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export default async function AdminKpiPage() {
  const admin = await getAdminUser();
  if (!admin) notFound();
  let k: Kpis;
  try {
    k = await loadKpis(db);
  } catch (e) {
    if (isStatementTimeout(e)) return <KpiTimedOut seconds={STATEMENT_TIMEOUT_MS / 1000} totalSeconds={TOTAL_DEADLINE_MS / 1000} />;
    throw e;
  }
  return <KpiView k={k} sentryUrl={sentryIssuesUrl()} />;
}
