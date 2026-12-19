// J14 — /admin/kpi (PR #603) is indistinguishable from a missing path for everyone but the admin.
//
// The stack's web server has no ADMIN_EMAILS, so NOBODY is the admin here (the page fails
// closed). For a signed-out visitor and a signed-in non-admin, every request shape Next answers
// differently (a document GET, an RSC GET, an RSC prefetch) must get exactly what a path with no
// route gets: same status, same content type, same cache header, the same bytes (so the same
// stylesheets), the same response HEADERS (journeys/admin-404-headers.mjs says which may differ,
// and why: outside /admin, Next's `x-middleware-rewrite` and, on Next 15 RSC answers,
// `x-nextjs-rewritten-path`, which every /admin/* path carries alike),
// and no KPI text. Before the fix, `RSC: 1` on /admin/kpi answered 200 and the
// 404 document linked the page's own stylesheet (PR #603 R1, fable F2).
// src/middleware.ts rewrites /admin/** for non-admins; its unit test is
// apps/web/test/admin-kpi-middleware.test.mjs.
import { Journey, mintUser, newContext } from './lib.mjs';
import { headerDiff } from './admin-404-headers.mjs';

export const id = 'j14-admin-404';

const MODES = [
  ['document', {}],
  ['RSC', { RSC: '1' }],
  ['RSC prefetch', { RSC: '1', 'Next-Router-Prefetch': '1' }],
];
/**
 * Paths with no route. Under /admin every path a non-admin asks for is rewritten to the same
 * route-less path, so /admin/kpi must equal /admin/no-such-page byte for byte: which admin pages
 * exist is not disclosed. Outside /admin the one difference allowed is the document's `urlParts`
 * (Next echoes the path it rendered: `_admin-not-found` for every /admin path, the request's own
 * path elsewhere), plus the `x-middleware-rewrite` (and, on Next 15 RSC answers,
 * `x-nextjs-rewritten-path`) header every /admin/* path carries; the RSC
 * answers and everything else, stylesheets and the other headers included, must be identical.
 */
const MISSING = [['/admin/no-such-page', (b) => b], ['/no-such-page-j14', (b) => b.replace(/(\\?"urlParts\\?":)\[[^\]]*\]/g, '$1[]')]];
/**
 * /admin/kpi and its encoded spellings (#603 R8, fable S1): Next's production router looks a path
 * up again after decodeURIComponent, so each must be rewritten by the middleware (gate 1) and
 * answer byte for byte like /admin/no-such-page, never reach the page module.
 */
const ADMIN_PATHS = ['/admin/kpi', '/%61dmin/kpi', '/admin%2Fkpi', '/%2Fadmin/kpi'];
const stylesheets = (b) => [...new Set(b.match(/\/_next\/static\/css\/[^"\\]+\.css/g) ?? [])].sort().join(' ');

async function fetchShape(ctx, path, headers) {
  const r = await ctx.request.get(path, { headers, maxRedirects: 0 });
  const h = r.headers();
  return { status: r.status(), type: h['content-type'] ?? '', cache: h['cache-control'] ?? '', headers: h, body: await r.text() };
}

export default async function run() {
  const j = new Journey(id, '/admin/kpi answers exactly like a missing path for non-admins');
  const anon = await newContext();
  const user = mintUser('j14');
  const signed = await newContext({ user });
  const log = { console: [], http: [] };
  try {
    for (const [who, ctx] of [['signed out', anon.ctx], ['signed in, not the admin', signed.ctx]]) {
      for (const [mode, headers] of MODES) for (const target of ADMIN_PATHS) {
        const admin = await fetchShape(ctx, target, headers);
        j.check(`${who}, ${mode}: ${target} is a 404`, admin.status === 404, `HTTP ${admin.status}`);
        j.check(`${who}, ${mode}: ${target}: no KPI text`, !/Beta KPIs|Allowance debits|Activation/.test(admin.body), admin.body.slice(0, 120));
        for (const [path, norm] of MISSING) {
          const miss = await fetchShape(ctx, path, headers);
          const a = { ...admin, body: norm(admin.body), css: stylesheets(admin.body) };
          const m = { ...miss, body: norm(miss.body), css: stylesheets(miss.body) };
          const diff = ['status', 'type', 'cache', 'css', 'body'].filter((k) => a[k] !== m[k]);
          const hdrs = headerDiff(admin.headers, miss.headers, { outsideAdmin: !path.startsWith('/admin/') });
          if (hdrs.length) diff.push(`headers [${hdrs.join(', ')}]`);
          j.check(`${who}, ${mode}: ${target} = ${path} (status, type, cache, stylesheets, bytes, headers)`, diff.length === 0,
            diff.length ? `differs in ${diff.join(', ')}; lengths ${a.body.length}/${m.body.length}`
              : `${a.body.length} bytes; headers ${Object.keys(admin.headers).sort().join(',')}`);
        }
      }
      // What a person sees: the ordinary 404 page, nothing else.
      const pg = await ctx.newPage();
      const res = await pg.goto('/admin/kpi');
      const t = await j.text(pg, `admin-kpi-${who.split(',')[0].replace(' ', '-')}`);
      j.check(`${who}: the page shows the ordinary 404 (HTTP 404, no KPI text)`, res?.status() === 404 && !/Beta KPIs/.test(t), `HTTP ${res?.status()}`);
      await pg.close();
    }
    log.console.push(...anon.log.console, ...signed.log.console);
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
  } finally {
    await anon.ctx.close();
    await signed.ctx.close();
  }
  return j.result(log);
}
