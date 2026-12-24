// Beta QA 2026-11-26: Sign out (S5) and Send feedback (S4 / G5).
//
//   1. POST /api/auth/signout — same-origin only (CSRF), signs out with scope 'local', retries a
//      network-failed revoke with the captured token (#485), bounds each /logout call with a 2 s
//      timeout that counts as a network failure (#514), expires every Supabase auth cookie
//      (plain, chunked, code verifier) and the sl-history mirror (#486) even when Supabase fails,
//      leaves other cookies alone, and answers 303 → / (relative). Loaded through the repo's data-URL
//      transpile with the REAL same-origin guard (test/helpers/same-origin.mjs).
//   2. AccountActions — rendered with the real component: a mailto with the beta subject, and a
//      POST form to the route. Its row wraps and every control is >= 44px (phone: no overflow).
//   3. Placement — /account renders it (signed-in only: the page redirects signed-out visitors),
//      the top bar is unchanged (A4: still Play · Songs · Account on a phone, no Sign out or
//      feedback item, signed in or out), and /help carries the feedback link (rendered).

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import ts from 'typescript';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';
import { compile, navigationStub, authStub, toMarkup } from './helpers/render-chrome.mjs';
import { renderPage } from './helpers/render-landing-page.mjs';
import { withDom, setNativeValue } from './helpers/dom.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROUTE_SRC = join(WEB, 'src/app/api/auth/signout/route.ts');
const FEEDBACK = 'mailto:joncartwright00@gmail.com?subject=stem-loops%20beta%20feedback';

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

// ── 1. The route ─────────────────────────────────────────────────────────────

const NEXT_SERVER = dataUrl(`
  export class NextResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.headers = new Map(Object.entries(init.headers ?? {}));
    }
    static json(body, init = {}) { return new NextResponse(body, init); }
  }
`);
const SENTRY = dataUrl(`
  export function captureException(err, ctx) {
    globalThis.__so.sentry.push({ message: err?.message ?? String(err), tags: ctx?.tags, extra: ctx?.extra });
  }
`);
const HEADERS = dataUrl(`
  export function cookies() {
    const jar = globalThis.__so.jar;
    return {
      getAll: () => [...jar.entries()].map(([name, value]) => ({ name, value })),
      delete: (name) => { globalThis.__so.deleted.push(name); jar.delete(name); },
    };
  }
`);
/** mode: 'ok' | 'error' (signOut returns a retryable network error) | 'api-error' (signOut returns a
 *  non-retryable 400) | 'throws' (createServerClient throws) | 'hang' (signOut's POST /logout goes
 *  through the client fetch to a black-holed Supabase, #514). `admin` scripts what each retry's
 *  POST /logout returns, in order (null = revoked, 'hang' = black-holed). `token` is what getSession yields (a FAKE
 *  placeholder string, never a real token). */
const SUPABASE = (mode) =>
  dataUrl(`
  const NET = { name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' };
  const API = { name: 'AuthApiError', status: 400, message: 'bad request' };
  // #514: auth-js 2.117.3 sends every request through the client's fetch (global.fetch option)
  // and turns a rejected fetch, an abort included, into AuthRetryableFetchError(status 0). The
  // stub does the same with the fetch the route handed to createServerClient.
  async function viaFetch(so, jwt) {
    try {
      await (so.clientFetch ?? globalThis.fetch)('https://sb.example/auth/v1/logout?scope=local', {
        method: 'POST', headers: { Authorization: 'Bearer ' + jwt },
      });
      return { data: null, error: null };
    } catch (e) {
      return { data: null, error: { name: 'AuthRetryableFetchError', status: 0, message: String(e?.message ?? e) } };
    }
  }
  export async function createServerClient(opts) {
    if (${JSON.stringify(mode)} === 'throws') throw new Error('supabase unreachable');
    const so = globalThis.__so;
    so.clientFetch = opts?.fetch;
    return { auth: {
      getSession: async () => {
        so.getSession += 1;
        // #514 R1: an expired token makes auth-js refresh it, retrying for ~30 s; here it never ends.
        if (${JSON.stringify(mode)} === 'session-hang') return new Promise(() => {});
        return { data: { session: so.token ? { access_token: so.token } : null }, error: null };
      },
      signOut: async (opts) => {
        so.signOut.push(opts);
        // auth-js 2.117.3 removes the local session even when POST /logout fails: a token read
        // after this call finds nothing (the reason the route reads it first, #485).
        const jwt = so.token;
        so.token = null;
        const m = ${JSON.stringify(mode)};
        if (m === 'hang') return viaFetch(so, jwt);
        return { error: m === 'error' ? NET : m === 'api-error' ? API : null };
      },
      admin: { signOut: async (jwt, scope) => {
        so.admin.push([jwt, scope]);
        const next = so.adminResults.shift();
        if (next === 'throw') throw new TypeError('fetch failed');
        if (next === 'hang' || next === 'answer') return viaFetch(so, jwt);
        return { data: null, error: next === undefined ? NET : next };
      } },
    } };
  }
`);

const SESSION_COOKIES = ['sb-abcd-auth-token', 'sb-abcd-auth-token.0', 'sb-abcd-auth-token.1', 'sb-abcd-auth-token-code-verifier'];
// #486: the anonymous history mirror is per-browser, not per-user, so sign-out clears it too.
const CLEARED = [...SESSION_COOKIES, 'sl-history'];
const OTHER_COOKIES = ['sb-abcd-something-else', 'theme', 'sl-history-x'];
const NET = { name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' };
const FAKE_TOKEN = 'fake-access-token-for-tests';

/** The overall deadline on the route's Supabase block (#514 R1). */
const SUPABASE_DEADLINE_MS = 7000;

/** `deadlineAfterMs`: how long (real ms) the harness lets the deadline timer run before firing it.
 *  Every other timer fires at once; this one waits, so a block that ends in time beats it. */
async function callRoute({ mode = 'ok', headers = sameOriginHeaders(), adminResults = [], token = FAKE_TOKEN, deadlineAfterMs = 500 } = {}) {
  const js = toJs(readFileSync(ROUTE_SRC, 'utf8'))
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${NEXT_SERVER}'`)
    .replace(/from ['"]next\/headers['"]/g, `from '${HEADERS}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${SENTRY}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${SUPABASE(mode)}'`);
  assert.doesNotMatch(js, /from ['"](?:@\/|next\/|@sentry|@supabase)/, 'an import was left unstubbed');
  globalThis.__so = {
    jar: new Map([...CLEARED, ...OTHER_COOKIES].map((n) => [n, 'v'])),
    deleted: [], signOut: [], sentry: [], admin: [], adminResults: [...adminResults], token, getSession: 0,
    delays: [], fetches: [], clientFetch: undefined, deadlines: [], deadlineFired: false, cleared: new Set(),
  };
  const mod = await import(dataUrl(js) + '#' + Math.random());
  assert.equal(mod.GET, undefined, 'sign-out must not answer GET (a link or <img> could trigger it)');
  // The retry backoff runs on setTimeout: record each delay and fire it at once.
  // So does the per-call fetch timeout (#514), which is why a black-holed call ends at once here.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => {
    const so = globalThis.__so;
    if (ms === SUPABASE_DEADLINE_MS) {
      const handle = realSetTimeout(() => { so.deadlineFired = true; fn(); }, deadlineAfterMs);
      so.deadlines.push(handle);
      return handle;
    }
    so.delays.push(ms);
    return realSetTimeout(fn, 0);
  };
  globalThis.clearTimeout = (handle) => { globalThis.__so.cleared.add(handle); return realClearTimeout(handle); };
  // A black-holed Supabase: the request never answers. It ends only if its signal aborts.
  const realFetch = globalThis.fetch;
  // Unless the next admin result is 'answer': then Supabase replies 204 at once.
  globalThis.fetch = (url, init) => {
    globalThis.__so.fetches.push({ url, init });
    if (globalThis.__so.fetches.length > 1 && adminResults[globalThis.__so.fetches.length - 2] === 'answer') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return new Promise((_, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  let res;
  try {
    // A call that is not bounded never ends: fail this test (and restore the globals) instead.
    let guard;
    res = await Promise.race([
      mod.POST({ headers }),
      new Promise((_, reject) => {
        guard = realSetTimeout(() => reject(new Error('sign-out hung: a /logout call is unbounded')), 1000);
      }),
    ]).finally(() => realClearTimeout(guard));
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.fetch = realFetch;
  }
  return { mod, res, so: globalThis.__so };
}

test('signout: same-origin POST signs out locally, clears every auth cookie, 303 → /', async () => {
  const { mod, res, so } = await callRoute();
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(so.signOut, [{ scope: 'local' }]);
  assert.deepEqual(so.admin, [], 'a revoke that worked is not retried');
  assert.deepEqual(so.sentry, []);
  assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort());
  assert.deepEqual([...so.jar.keys()].sort(), [...OTHER_COOKIES].sort(), 'an unrelated cookie was touched');
  assert.equal(mod.dynamic, 'force-dynamic');
  assert.equal(mod.runtime, 'nodejs');
});

test('signout: the session and sl-history cookies are cleared even when Supabase errors or is unreachable', async () => {
  for (const mode of ['error', 'api-error', 'throws']) {
    const { res, so } = await callRoute({ mode });
    assert.equal(res.status, 303, mode);
    assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort(), mode);
    assert.equal(so.sentry.length, 1, `${mode}: the failure is reported once`);
    assert.equal(so.sentry[0].tags.route, 'api/auth/signout');
    assert.equal(so.sentry[0].tags.revoke, 'failed', `${mode}: tagged so a lingering session can be found`);
  }
});

// #485: supabase-js drops the local session even when POST /logout fails, so a second
// auth.signOut() would find no token and "succeed" without revoking anything. The retry posts
// the access token captured before the first attempt to /logout directly.
test('signout #485: a network failure is retried with the captured token, scope local, with backoff', async () => {
  const { res, so } = await callRoute({ mode: 'error', adminResults: [NET, null] });
  assert.equal(res.status, 303);
  assert.equal(so.getSession, 1);
  assert.deepEqual(so.signOut, [{ scope: 'local' }]);
  assert.deepEqual(so.admin, [[FAKE_TOKEN, 'local'], [FAKE_TOKEN, 'local']]);
  assert.deepEqual(so.delays, [150, 450], 'bounded backoff');
  assert.deepEqual(so.sentry, [], 'a revoke that worked on retry is not an error');
  assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort());
});

test('signout #485: a retry that throws (no HTTP status) is retried again', async () => {
  const { so } = await callRoute({ mode: 'error', adminResults: ['throw', null] });
  assert.equal(so.admin.length, 2);
  assert.deepEqual(so.sentry, [], 'the second retry revoked the session');
});

test('signout #485: retries stop after two; the lasting failure is reported once, without the token', async () => {
  const { res, so } = await callRoute({ mode: 'error', adminResults: [NET, 'throw'] });
  assert.equal(res.status, 303);
  assert.equal(so.admin.length, 2, 'exactly two retries');
  assert.equal(so.sentry.length, 1);
  assert.deepEqual(so.sentry[0].tags, { route: 'api/auth/signout', revoke: 'failed' });
  assert.doesNotMatch(JSON.stringify(so.sentry), new RegExp(FAKE_TOKEN), 'the token reached Sentry');
  assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort());
});

test('signout #485: 401/403/404 on retry means the session is already gone (supabase-js semantics)', async () => {
  for (const status of [401, 403, 404]) {
    const { so } = await callRoute({ mode: 'error', adminResults: [{ name: 'AuthApiError', status, message: 'x' }] });
    assert.equal(so.admin.length, 1, `${status}: no further retry`);
    assert.deepEqual(so.sentry, [], `${status}: not reported`);
  }
});

test('signout #485: a non-retryable error, or no token to retry with, is not retried', async () => {
  const api = await callRoute({ mode: 'api-error' });
  assert.deepEqual(api.so.admin, [], 'a 400 is not retried');
  assert.equal(api.so.sentry.length, 1);
  const noToken = await callRoute({ mode: 'error', token: null });
  assert.deepEqual(noToken.so.admin, [], 'nothing to retry with');
  assert.equal(noToken.so.sentry.length, 1);
  const retry5xx = await callRoute({ mode: 'error', adminResults: [{ name: 'AuthApiError', status: 400, message: 'x' }] });
  assert.equal(retry5xx.so.admin.length, 1, 'a non-retryable answer on retry stops the loop');
  assert.equal(retry5xx.so.sentry.length, 1);
});

// #514: no /logout call may hold sign-out. Each fetch the client makes carries a 2 s abort
// signal; a timeout is a network failure (AuthRetryableFetchError), so it is retried within the
// same two-retry budget, and the cookies are cleared and the 303 returned when all three time out.
const REVOKE_TIMEOUT_MS = 2000;

test('signout #514: the client is built with a fetch whose every call carries an abort signal', { timeout: 5000 }, async () => {
  const { so } = await callRoute({ mode: 'hang', adminResults: [null] });
  assert.equal(typeof so.clientFetch, 'function', 'createServerClient got no bounded fetch');
  assert.equal(so.fetches.length, 1);
  const { init } = so.fetches[0];
  assert.ok(init.signal instanceof AbortSignal, 'the /logout fetch has no signal');
  assert.equal(init.method, 'POST', 'the request is forwarded unchanged');
  assert.equal(init.headers.Authorization, 'Bearer ' + FAKE_TOKEN, 'the request is forwarded unchanged');
});

test('signout #514: a black-holed first call times out, is retried, and the retry revokes', { timeout: 5000 }, async () => {
  const { res, so } = await callRoute({ mode: 'hang', adminResults: [null] });
  assert.equal(res.status, 303);
  assert.deepEqual(so.delays, [REVOKE_TIMEOUT_MS, 150], 'bounded call, then the first backoff');
  assert.deepEqual(so.admin, [[FAKE_TOKEN, 'local']]);
  assert.deepEqual(so.sentry, [], 'a revoke that worked on retry is not an error');
  assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort());
});

test('signout #514: a call that is answered in time clears its timer (nothing aborts it later)', { timeout: 5000 }, async () => {
  const { so } = await callRoute({ mode: 'hang', adminResults: ['answer'] });
  assert.equal(so.fetches.length, 2);
  assert.equal(so.fetches[0].init.signal.aborted, true, 'the black-holed call was aborted');
  await new Promise((r) => setTimeout(r, 20)); // past the (0 ms in this harness) timeout
  assert.equal(so.fetches[1].init.signal.aborted, false, 'the answered call\'s timer still fired');
  assert.deepEqual(so.sentry, []);
});

test('signout #514: every call black-holed — each is bounded, two retries, then cookies cleared and 303', { timeout: 5000 }, async () => {
  const { res, so } = await callRoute({ mode: 'hang', adminResults: ['hang', 'hang', 'hang'] });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/');
  assert.equal(so.fetches.length, 3, 'the first call and exactly two retries');
  assert.ok(so.fetches.every(({ init }) => init.signal?.aborted), 'every call was aborted');
  assert.deepEqual(so.delays, [REVOKE_TIMEOUT_MS, 150, REVOKE_TIMEOUT_MS, 450, REVOKE_TIMEOUT_MS],
    'each call is bounded at 2 s (a sign-out waits at most ~6.6 s)');
  assert.equal(so.admin.length, 2);
  assert.equal(so.sentry.length, 1, 'the lasting failure is reported once');
  assert.deepEqual(so.sentry[0].tags, { route: 'api/auth/signout', revoke: 'failed' });
  assert.doesNotMatch(JSON.stringify(so.sentry), new RegExp(FAKE_TOKEN), 'the token reached Sentry');
  assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort());
  assert.deepEqual([...so.jar.keys()].sort(), [...OTHER_COOKIES].sort());
});

// #514 R1: getSession() is not capped by the per-call bound (an expired token makes auth-js retry
// its refresh for ~30 s), so the whole Supabase block races one 7 s deadline.
test('signout #514 R1: the token read hangs forever — the deadline ends the wait, cookies cleared, 303', { timeout: 5000 }, async () => {
  const { res, so } = await callRoute({ mode: 'session-hang', deadlineAfterMs: 0 });
  assert.equal(so.deadlines.length, 1, 'exactly one deadline, of SUPABASE_DEADLINE_MS');
  assert.equal(so.deadlineFired, true);
  assert.equal(so.getSession, 1);
  assert.deepEqual(so.signOut, [], 'the block was still stuck in the token read');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual([...so.deleted].sort(), [...CLEARED].sort(), 'session cookies and sl-history cleared');
  assert.deepEqual([...so.jar.keys()].sort(), [...OTHER_COOKIES].sort());
  assert.equal(so.sentry.length, 1, 'the deadline is reported once');
  assert.deepEqual(so.sentry[0].tags, { route: 'api/auth/signout', revoke: 'failed' });
  assert.match(so.sentry[0].message, /deadline/);
  assert.doesNotMatch(JSON.stringify(so.sentry), new RegExp(FAKE_TOKEN), 'the token reached Sentry');
});

test('signout #514 R1: a block that ends in time clears the deadline timer (it never fires)', { timeout: 5000 }, async () => {
  for (const [mode, adminResults] of [['ok', []], ['hang', ['hang', 'hang', 'hang']]]) {
    const { res, so } = await callRoute({ mode, adminResults, deadlineAfterMs: 100 });
    assert.equal(res.status, 303);
    assert.equal(so.deadlines.length, 1, 'exactly one deadline, of SUPABASE_DEADLINE_MS');
    const [handle] = so.deadlines;
    assert.ok(so.cleared.has(handle), `${mode}: the deadline timer was not cleared`);
    await new Promise((r) => setTimeout(r, 150)); // past when the deadline would have fired
    assert.equal(so.deadlineFired, false, `${mode}: the deadline fired after the block finished`);
    assert.equal(so.sentry.length, mode === 'ok' ? 0 : 1);
  }
});

test('signout: CSRF — cross-origin, null, missing Origin or Host are refused and nothing is cleared', async () => {
  const cases = [
    { origin: 'https://evil.example', host: 'stem-loops.com' },
    { origin: 'null', host: 'stem-loops.com' },
    { host: 'stem-loops.com' },
    { origin: 'https://stem-loops.com' },
    { origin: 'not a url', host: 'stem-loops.com' },
  ];
  for (const h of cases) {
    const { res, so } = await callRoute({ headers: new Map(Object.entries(h)) });
    assert.equal(res.status, 403, JSON.stringify(h));
    assert.equal(res.body.error_code, 'BAD_ORIGIN');
    assert.deepEqual(so.signOut, [], `${JSON.stringify(h)}: signOut ran`);
    assert.deepEqual(so.deleted, [], `${JSON.stringify(h)}: a cookie was cleared`);
  }
});

// ── 2. The component ─────────────────────────────────────────────────────────

// #801: account state beyond edits/link/history — the library's Recent order (lib/library.ts
// LAST_OPENED_KEY) and custom part names, one key per job (lib/play/part-names.ts
// PART_NAMES_KEY_PREFIX). Bystanders: near-miss names that are NOT those keys must survive.
const ACCOUNT_KEYS_801 = [
  ['sl-last-opened', '{"11111111-1111-1111-1111-111111111111":1}'],
  ['sl.play.partNames.v1:job-a', '{"0":"Verse"}'],
  ['sl.play.partNames.v1:job-b', '{"12000":"Solo"}'],
  ['sl.play.partNames.v1:job-c', '{"0":"Intro"}'],
  // Where each song was left (lib/play/resume.ts), names of sections included.
  ['sl.play.resume.v1', '{"job-a":{"at":47,"name":"Verse","saved":1}}'],
  // #889: per-song speed/transpose, link in-flight marks and the claim token.
  ['sl.play.speed.v1.job-a', '0.75'],
  ['sl.play.speed.v1.job-b', '0.9'],
  ['sl.play.transpose.v1.job-a', '2'],
  ['sl.play.transpose.v1.job-b', '-1'],
  ['sl.linkStart:https://www.youtube.com/watch?v=aaaaaaaaaaa', '1700000000000'],
  ['sl.linkStart:https://www.youtube.com/watch?v=bbbbbbbbbbb', '1700000000001'],
  ['sl.pendingLink.claim', 'tok@1700000000000'],
];
const BYSTANDERS_801 = [
  ['sl.theme', 'dark'],
  ['sl-last-opened-x', '1'],
  ['sl.play.partNames.v1', '1'],
  ['x:sl.play.partNames.v1:job-a', '1'],
  // RETRO861 N1: keys match case-sensitively; a case-variant of either key is not ours.
  ['SL.PLAY.PARTNAMES.V1:job-a', '1'],
  ['SL-LAST-OPENED', '1'],
  // #889: near-misses of the new prefixes (no trailing separator, wrong version, case, other prefix).
  ['sl.play.speed.v1', '1'],
  ['sl.play.speed.v2.job-a', '1'],
  ['SL.PLAY.SPEED.V1.job-a', '1'],
  ['sl.play.transpose.v1', '1'],
  ['x.sl.play.transpose.v1.job-a', '1'],
  ['sl.play.resume.v2', '1'],
  ['SL.LINKSTART:https://www.youtube.com/watch?v=aaaaaaaaaaa', '1'],
  ['x:sl.linkStart:u', '1'],
  ['sl.pendingLink.claim2', '1'],
  ['sl.pendingLinkX', '1'],
];

async function renderActions() {
  const [url] = compile(['components/AccountActions.tsx']);
  const mod = await import(`${url}?${Math.random()}`);
  return { mod, html: await toMarkup(React.createElement(mod.default)) };
}

test('AccountActions: Send feedback is a mailto with the beta subject; Sign out POSTs to the route', async () => {
  const { html } = await renderActions();
  const a = [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [m[1].replace(/&amp;/g, '&'), m[2]]);
  assert.deepEqual(a, [[FEEDBACK, 'Send feedback']]);
  const form = html.match(/<form\b[^>]*>/)?.[0] ?? '';
  assert.match(form, /method="post"/);
  assert.match(form, /action="\/api\/auth\/signout"/);
  assert.match(html, /<button type="submit"[^>]*>Sign out<\/button>/);
});

test('AccountActions (phone): the row wraps and every control is a >= 44px target', async () => {
  const { html } = await renderActions();
  const sectionStyle = html.match(/<section\b[^>]*data-testid="account-actions"[^>]*>/)?.[0] ?? html.match(/<section\b[^>]*>/)[0];
  assert.match(sectionStyle, /display:flex/);
  assert.match(sectionStyle, /flex-wrap:wrap/, 'without wrap the two controls can overflow a 320px screen');
  const link = html.match(/<a\b[^>]*>/)[0];
  const button = html.match(/<button\b[^>]*>/)[0];
  for (const [name, el] of [['link', link], ['button', button]]) {
    assert.match(el, /min-height:var\(--h-control\)/, `${name} height`);
    assert.match(el, /min-width:var\(--h-control\)/, `${name} width`);
    assert.doesNotMatch(el, /white-space:nowrap|width:100%/, `${name} cannot shrink or forces a full row`);
  }
  const tokens = readFileSync(join(WEB, 'src/styles/design-tokens.css'), 'utf8');
  assert.match(tokens, /--h-control:\s*44px/);
});

test('AccountActions: submitting clears this browser\'s buffered edits, pending link (audit §3 M3) and song history (#486), never cancelling the submit', async () => {
  const { mod } = await renderActions();
  // A real-shaped localStorage: two buffered-edit keys (the current per-user form and the legacy
  // single key, lib name in src/chord/edit-collector.ts), the pending link, and a bystander.
  const store = new Map([
    ['stem-loops-chord-edit-buffer', '[]'],
    ['stem-loops-chord-edit-buffer:u1', '[{"x":1}]'],
    ['sl.pendingLink', '{}'],
    ['stem-loops-history', '[{"id":"x","at":1}]'],
    ...ACCOUNT_KEYS_801,
    ...BYSTANDERS_801,
  ]);
  const localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const prev = globalThis.window;
  globalThis.window = { localStorage };
  try {
    assert.equal(mod.forgetLocalUserState(), undefined, 'a return value could read as preventDefault');
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
  assert.deepEqual([...store.keys()], BYSTANDERS_801.map(([k]) => k), 'buffered edits, the pending link, the browser history (#486), last-opened or part names (#801) survived sign-out, or a bystander was removed');
});

test('AccountActions (#801): one blocked step does not skip the next — part names are cleared when last-opened cannot be', async () => {
  const { mod } = await renderActions();
  const store = new Map([...ACCOUNT_KEYS_801, ...BYSTANDERS_801]);
  const localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => {
      if (k === 'sl-last-opened') throw new Error('blocked');
      store.delete(k);
    },
  };
  const prev = globalThis.window;
  globalThis.window = { localStorage };
  try {
    assert.doesNotThrow(() => mod.forgetLocalUserState());
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
  assert.deepEqual([...store.keys()], ['sl-last-opened', ...BYSTANDERS_801.map(([k]) => k)]);
});

test('AccountActions (#801): one blocked step does not skip the next — last-opened is cleared when the part-names scan cannot run', async () => {
  const { mod } = await renderActions();
  const store = new Map([...ACCOUNT_KEYS_801, ...BYSTANDERS_801]);
  // key() throws (the scan fails) but removeItem works: the last-opened step must still run,
  // whatever order the two steps run in.
  const localStorage = {
    get length() { return store.size; },
    key: () => { throw new Error('blocked'); },
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const prev = globalThis.window;
  globalThis.window = { localStorage };
  try {
    assert.doesNotThrow(() => mod.forgetLocalUserState());
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
  assert.equal(store.has('sl-last-opened'), false, 'a failed part-names scan skipped the last-opened clear');
  assert.equal(store.has('sl.play.resume.v1'), false, 'and where each song was left goes too');
  assert.deepEqual([...store.keys()], [...ACCOUNT_KEYS_801.slice(1), ...BYSTANDERS_801].map(([k]) => k).filter((k) => k !== 'sl.play.resume.v1'), 'part names cannot be found without key(); bystanders stay');
});

test('AccountActions (#889): the claim token cannot be removed - speed/transpose keys still clear and bystanders stay (step independence)', async () => {
  const { mod } = await renderActions();
  const store = new Map([...ACCOUNT_KEYS_801, ...BYSTANDERS_801]);
  const localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => {
      if (k === 'sl.pendingLink.claim') throw new Error('blocked');
      store.delete(k);
    },
  };
  const prev = globalThis.window;
  globalThis.window = { localStorage };
  try {
    assert.doesNotThrow(() => mod.forgetLocalUserState());
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
  const left = [...store.keys()];
  assert.equal(left.some((k) => k.startsWith('sl.play.speed.v1.') || k.startsWith('sl.play.transpose.v1.')), false, 'a blocked claim-token removal skipped the per-song step');
  for (const [k] of BYSTANDERS_801) assert.ok(left.includes(k), `bystander ${k} was removed`);
});

test('AccountActions (#801): a part-name key that is LAST in storage is cleared (browsers do not promise key order)', async () => {
  const { mod } = await renderActions();
  const cases = [
    // part-name keys only: the last index is a part-name key
    [ACCOUNT_KEYS_801.slice(1), []],
    // a part-name key appended after the bystanders
    [[...ACCOUNT_KEYS_801, ...BYSTANDERS_801, ['sl.play.partNames.v1:job-z', '{"0":"Outro"}']], BYSTANDERS_801.map(([k]) => k)],
    // #889: an in-flight mark, then a per-song key, as the LAST key
    [[...ACCOUNT_KEYS_801, ...BYSTANDERS_801, ['sl.linkStart:https://www.youtube.com/watch?v=ccccccccccc', '1']], BYSTANDERS_801.map(([k]) => k)],
    [[...ACCOUNT_KEYS_801, ...BYSTANDERS_801, ['sl.play.speed.v1.job-z', '0.5']], BYSTANDERS_801.map(([k]) => k)],
    [[...ACCOUNT_KEYS_801, ...BYSTANDERS_801, ['sl.play.transpose.v1.job-z', '3']], BYSTANDERS_801.map(([k]) => k)],
    // #889: a new-prefix key as the FIRST key (a scan that starts at index 1 would skip it), and the claim token alone
    [[['sl.play.transpose.v1.job-z', '3'], ['sl.theme', 'dark']], ['sl.theme']],
    [[['sl.play.speed.v1.job-z', '0.5'], ['sl.theme', 'dark']], ['sl.theme']],
    [[['sl.linkStart:https://www.youtube.com/watch?v=ddddddddddd', '1'], ['sl.theme', 'dark']], ['sl.theme']],
    [[['sl.pendingLink.claim', 'tok@1']], []],
    // each new-prefix key as the ONLY key in storage (first and last at once)
    [[['sl.play.speed.v1.job-z', '0.5']], []],
    [[['sl.play.transpose.v1.job-z', '3']], []],
    [[['sl.linkStart:https://www.youtube.com/watch?v=ddddddddddd', '1']], []],
    // an unbroken run of matching keys at the very start and at the very end (an index-shift or off-by-one skips one)
    [[...ACCOUNT_KEYS_801.slice(4), ...BYSTANDERS_801], BYSTANDERS_801.map(([k]) => k)],
    [[...BYSTANDERS_801, ...ACCOUNT_KEYS_801.slice(4)], BYSTANDERS_801.map(([k]) => k)],
  ];
  for (const [entries, expected] of cases) {
    const store = new Map(entries);
    const localStorage = {
      get length() { return store.size; },
      key: (i) => [...store.keys()][i] ?? null,
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const prev = globalThis.window;
    globalThis.window = { localStorage };
    try {
      mod.forgetLocalUserState();
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
    assert.deepEqual([...store.keys()], expected, 'the last part-name key in storage survived sign-out');
  }
});

test('AccountActions (#889): a key() that returns null for a listed index does not stop the scans (later keys still clear)', async () => {
  const { mod } = await renderActions();
  const keys = ['sl.theme', null, 'sl.linkStart:https://www.youtube.com/watch?v=ddddddddddd', null, 'sl.play.speed.v1.job-z', 'sl.play.transpose.v1.job-z', 'sl.pendingLink.claim', 'sl.keep'];
  const live = new Set(keys.filter((k) => k !== null));
  const localStorage = {
    get length() { return keys.length; },
    key: (i) => keys[i] ?? null,
    getItem: (k) => (live.has(k) ? '1' : null),
    setItem: () => {},
    removeItem: (k) => { live.delete(k); const i = keys.indexOf(k); if (i >= 0) keys[i] = null; },
  };
  const prev = globalThis.window;
  globalThis.window = { localStorage };
  try {
    mod.forgetLocalUserState();
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
  assert.deepEqual([...live].sort(), ['sl.keep', 'sl.theme']);
});

test('AccountActions (#801): storage that throws on every access is non-fatal', async () => {
  const { mod } = await renderActions();
  const boom = () => { throw new Error('blocked'); };
  const prev = globalThis.window;
  globalThis.window = { get localStorage() { throw new Error('SecurityError'); } };
  try {
    assert.doesNotThrow(() => mod.forgetLocalUserState());
    globalThis.window = { localStorage: { get length() { return boom(); }, key: boom, getItem: boom, setItem: boom, removeItem: boom } };
    assert.doesNotThrow(() => mod.forgetLocalUserState());
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
});

test('AccountActions: the Sign out form runs forgetLocalUserState on submit (the M3 clear is wired)', async () => {
  const { mod } = await renderActions();
  // Walk the element the REAL component returns (no DOM needed) and find the one form.
  const forms = [];
  (function walk(n) {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!React.isValidElement(n)) return;
    if (n.type === 'form') forms.push(n);
    walk(n.props?.children);
  })(mod.default());
  assert.equal(forms.length, 1);
  assert.equal(forms[0].props.action, '/api/auth/signout');
  assert.equal(forms[0].props.onSubmit, mod.forgetLocalUserState, 'the sign-out form no longer clears local state');
});

// ── 3. Placement ─────────────────────────────────────────────────────────────

test('/account renders AccountActions, and only for a signed-in user (the page redirects first)', () => {
  const src = readFileSync(join(WEB, 'src/app/account/page.tsx'), 'utf8').replace(/\{\/\*[\s\S]*?\*\/\}|\/\/[^\n]*/g, '');
  assert.match(src, /^import AccountActions from '@\/components\/AccountActions';$/m);
  const redirectAt = src.indexOf("if (!user) redirect('/login?return_to=/account')");
  const renderAt = src.indexOf('<AccountActions />');
  assert.ok(redirectAt > 0 && renderAt > redirectAt, 'AccountActions must render after the signed-in check');
});

test('the top bar is unchanged: no Sign out or feedback item, signed in or out (A4 phone bar holds)', async () => {
  for (const user of [null, { user_id: 'u', email: 'a@b.c' }]) {
    const [url] = compile(['components/chrome/SignedInChrome.tsx'], {
      'next/navigation': navigationStub('/account'),
      '@/lib/auth/supabase': authStub(user),
    });
    const mod = await import(`${url}?${Math.random()}`);
    const html = await toMarkup(await mod.default());
    assert.doesNotMatch(html, /Sign out|Send feedback|mailto:|\/api\/auth\/signout/);
  }
});

test('/help carries the Send feedback mailto (rendered)', async () => {
  const { html } = await renderPage('app/(landing)/help/page.tsx');
  const hrefs = [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>Send feedback<\/a>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  assert.deepEqual(hrefs, [FEEDBACK]);
  assert.match(html, /<h2>Feedback<\/h2>/);
});

// ── 4. Account deletion forgets this browser's state too (#659) ─────────────────────────────
//
// The REAL DeleteAccountForm is mounted in a DOM and the REAL forgetLocalUserState runs against
// a real-shaped localStorage (nothing from src/ is stubbed except the Supabase browser client,
// which would need a session). Only the network is faked: fetch answers `status` (or throws).

const DEL_EMAIL = 'jon@example.com';
const DEL_KEYS = [
  ['stem-loops-chord-edit-buffer:u1', '[{"x":1}]'],
  ['sl.pendingLink', '{}'],
  ['stem-loops-history', '[{"id":"x","at":1}]'],
  ...ACCOUNT_KEYS_801,
];

/** Mount the form, type the email, submit. Resolves with what the page did. */
async function deleteViaForm({ status = 204, body = { error: 'Nope' }, fetchThrows = false, removeItemThrows = false, signInFirst = false, signOutThrows = false, again = false } = {}) {
  const [url] = compile(['components/DeleteAccountForm.tsx'], {
    '@/lib/auth/supabase':
      'export const createBrowserClient = () => ({ auth: { signOut: async (o) => { globalThis.__del.signOut.push(o); if (globalThis.__del.signOutThrows) throw new Error("down"); } } });\n',
  });
  const { default: Form } = await import(`${url}?${Math.random()}`);
  const out = { fetches: [], signOut: [], assigned: [], alert: null, signOutThrows };
  globalThis.__del = out;
  await withDom(async (dom) => {
    const realFetch = globalThis.fetch;
    try {
      const store = dom.window.localStorage;
      for (const [k, v] of [...DEL_KEYS, ...BYSTANDERS_801]) store.setItem(k, v);
      if (removeItemThrows) store.removeItem = () => { throw new Error('blocked'); };
      dom.window.location.assign = (to) => out.assigned.push(to);
      globalThis.fetch = async (u, init) => {
        out.fetches.push([u, init.method, init.body]);
        if (fetchThrows) throw new TypeError('offline');
        return { status, json: async () => (status === 204 ? {} : body) };
      };
      await dom.mount(React.createElement(Form, { email: DEL_EMAIL, signInFirst }));
      if (!signInFirst) {
        await dom.act(() => setNativeValue(dom.find('input[type="email"]'), DEL_EMAIL));
        await dom.act(async () => {
          dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        });
      }
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      const againBtn = dom.document.querySelector('[data-testid="delete-sign-in-again"] button');
      out.form = !!dom.document.querySelector('form');
      out.again = againBtn?.textContent ?? null;
      out.againFocused = !!againBtn && dom.document.activeElement === againBtn;
      out.note = dom.document.querySelector('#delete-sign-in-note')?.textContent ?? null;
      if (again) await dom.act(async () => { againBtn.click(); });
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      out.alert = dom.document.querySelector('[role="alert"]')?.textContent ?? null;
      out.remaining = [...Array(store.length).keys()].map((i) => store.key(i)).sort();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  return out;
}

test('DeleteAccountForm (#659, #801): a 204 clears buffered edits, the pending link, the song history, last-opened and part names, keeps bystanders, then goes home', async () => {
  const r = await deleteViaForm();
  assert.deepEqual(r.fetches, [['/api/users/me', 'DELETE', JSON.stringify({ confirm_email: DEL_EMAIL })]]);
  assert.deepEqual(r.remaining, BYSTANDERS_801.map(([k]) => k).sort(), 'history (#659), buffered edits, the pending link, last-opened or part names (#801) survived deletion, or a bystander was removed');
  assert.deepEqual(r.signOut, [{ scope: 'local' }]);
  assert.deepEqual(r.assigned, ['/?flash=account_deleted']);
  assert.equal(r.alert, null);
});

test('DeleteAccountForm (#659): a non-204 answer clears NOTHING and shows the server message; no sign-out, no redirect', async () => {
  for (const status of [400, 409, 500, 502]) {
    const r = await deleteViaForm({ status });
    assert.deepEqual(r.remaining, [...BYSTANDERS_801, ...DEL_KEYS].map(([k]) => k).sort(), `${status}: local state was cleared for an account that still exists`);
    assert.equal(r.alert, 'Nope', String(status));
    assert.deepEqual(r.signOut, [], String(status));
    assert.deepEqual(r.assigned, [], String(status));
  }
});

test('DeleteAccountForm (#659): a network failure clears nothing and offers a retry', async () => {
  const r = await deleteViaForm({ fetchThrows: true });
  assert.deepEqual(r.remaining, [...BYSTANDERS_801, ...DEL_KEYS].map(([k]) => k).sort());
  assert.match(r.alert, /couldn't delete your account/);
  assert.deepEqual(r.assigned, []);
});

test('DeleteAccountForm (#659): blocked storage is non-fatal — the sign-out and redirect still happen', async () => {
  const r = await deleteViaForm({ removeItemThrows: true });
  assert.deepEqual(r.signOut, [{ scope: 'local' }]);
  assert.deepEqual(r.assigned, ['/?flash=account_deleted']);
  assert.equal(r.alert, null);
});

test('DeleteAccountForm (#659): it uses the shared forgetLocalUserState, the one sign-out uses (no partial copy)', () => {
  const form = readFileSync(join(WEB, 'src/components/DeleteAccountForm.tsx'), 'utf8');
  const actions = readFileSync(join(WEB, 'src/components/AccountActions.tsx'), 'utf8');
  const lib = "from '@/lib/forget-local-state'";
  assert.ok(form.includes(lib) && actions.includes(lib), 'both must import the same module');
  assert.match(form, /\bforgetLocalUserState\(\)/);
  assert.doesNotMatch(form, /clearBufferedEdits|clearPendingLink/, 'a partial clear crept back into the delete form');
});

const SIGN_IN_NOTE = 'You signed in a while ago. For your security, sign in again before you delete your account. You will come back to this page.';

test('DeleteAccountForm: with an old sign-in the page offers "Sign in again" instead of the form, and nothing is sent', async () => {
  const r = await deleteViaForm({ signInFirst: true });
  assert.deepEqual([r.form, r.again, r.note, r.fetches], [false, 'Sign in again', SIGN_IN_NOTE, []]);
  assert.equal(r.againFocused, false, 'no focus move on load');
});

test('DeleteAccountForm: refused as an old sign-in, the button takes the form\'s place and the focus; nothing is forgotten', async () => {
  const r = await deleteViaForm({ status: 403, body: { code: 'RECENT_SIGN_IN_REQUIRED', error: 'x' } });
  assert.deepEqual([r.form, r.again, r.alert, r.againFocused], [false, 'Sign in again', SIGN_IN_NOTE, true]);
  assert.deepEqual(r.assigned, []);
  assert.deepEqual(r.remaining, [...BYSTANDERS_801, ...DEL_KEYS].map(([k]) => k).sort());
});

test('DeleteAccountForm: "Sign in again" ends this browser\'s session first, then goes to sign-in and back here', async () => {
  for (const signOutThrows of [false, true]) {
    const r = await deleteViaForm({ signInFirst: true, again: true, signOutThrows });
    assert.deepEqual(r.signOut, [{ scope: 'local' }]);
    assert.deepEqual(r.assigned, ['/login?return_to=/account/delete']);
  }
});

// #889: forget-local-state duplicates the per-song key prefixes (it must not import the audio
// engine); pin them to the originals so a rename there cannot silently leave keys behind.
test('forget-local-state (#889): the duplicated per-job prefixes equal the originals', () => {
  const read = (f) => readFileSync(join(WEB, f), 'utf8');
  const speed = read('src/lib/play/stretch.ts').match(/export const SPEED_KEY_PREFIX = '([^']+)'/)?.[1];
  const transpose = read('src/lib/play/transpose.ts').match(/export const TRANSPOSE_KEY_PREFIX = '([^']+)'/)?.[1];
  const inFlight = read('src/lib/pending-link.ts').match(/export const IN_FLIGHT_PREFIX = '([^']+)'/)?.[1];
  const claim = read('src/lib/pending-link.ts').match(/export const CLAIM_KEY = `\$\{PENDING_LINK_KEY\}(\.claim)`/)?.[1];
  const dup = read('src/lib/forget-local-state.ts').match(/PER_JOB_PLAY_KEY_PREFIXES = \[([^\]]*)\]/)?.[1];
  assert.ok(speed && transpose && inFlight && claim && dup, 'a constant moved: update this pin');
  assert.deepEqual([...dup.matchAll(/'([^']+)'/g)].map((m) => m[1]), [speed, transpose]);
  assert.equal(inFlight, 'sl.linkStart:');
  assert.equal(claim, '.claim');
  assert.ok(ACCOUNT_KEYS_801.some(([k]) => k.startsWith(speed)) && ACCOUNT_KEYS_801.some(([k]) => k.startsWith(transpose)));
});

// #934: the per-song mixer memory (components/play/Mixer.tsx mixerMemoryKey) lives in
// sessionStorage; sign-out and account delete clear it with the rest. Bystanders are near-misses.
const MIXER_KEYS_934 = [
  ['sl.play.mixer.v1.job-a', '{"drums":{"gain":0.5,"muted":false,"soloed":false}}'],
  ['sl.play.mixer.v1.job-b', '{}'],
  ['sl.play.mixer.v0.job-old', '{}'], // an older version's key goes too: the prefix stops at the version
];
const MIXER_BYSTANDERS_934 = [
  ['sl.play.mixer', '1'],
  ['sl.play.mixerX.v1.job-a', '1'],
  ['SL.PLAY.MIXER.V1.job-a', '1'],
  ['x.sl.play.mixer.v1.job-a', '1'],
  ['sl.theme', 'dark'],
];
const mapStorage = (entries, overrides = {}) => {
  const store = new Map(entries);
  return {
    store,
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    ...overrides,
  };
};
async function runForget(win) {
  const { mod } = await renderActions();
  const prev = globalThis.window;
  globalThis.window = win;
  try {
    assert.equal(mod.forgetLocalUserState(), undefined, 'a return value could read as preventDefault');
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
}

test('forgetLocalUserState (#934): clears every per-song mixer memory in sessionStorage, first and last keys included, and leaves bystanders', async () => {
  for (const entries of [
    [...MIXER_KEYS_934, ...MIXER_BYSTANDERS_934],
    [...MIXER_BYSTANDERS_934, ...MIXER_KEYS_934],
    [MIXER_KEYS_934[0]],
  ]) {
    const sessionStorage = mapStorage(entries);
    const localStorage = mapStorage([...ACCOUNT_KEYS_801, ...BYSTANDERS_801]);
    await runForget({ localStorage, sessionStorage });
    assert.deepEqual([...sessionStorage.store.keys()], entries.filter(([k]) => MIXER_BYSTANDERS_934.some(([b]) => b === k)).map(([k]) => k), 'mixer memory survived sign-out, or a bystander was removed');
    assert.deepEqual([...localStorage.store.keys()], BYSTANDERS_801.map(([k]) => k), 'the localStorage clear changed');
  }
});

test('forgetLocalUserState (#934): the mixer clear reads sessionStorage, not localStorage', async () => {
  // A mixer-shaped key in localStorage is not ours to touch (the Mixer never writes there).
  const sessionStorage = mapStorage(MIXER_KEYS_934);
  const localStorage = mapStorage([['sl.play.mixer.v1.job-a', '1']]);
  await runForget({ localStorage, sessionStorage });
  assert.equal(sessionStorage.store.size, 0, 'sessionStorage mixer memory survived');
  assert.deepEqual([...localStorage.store.keys()], ['sl.play.mixer.v1.job-a'], 'a mixer-shaped localStorage key was removed');
});

test('forgetLocalUserState (#934): steps stay independent of the sessionStorage one', async () => {
  // Blocked sessionStorage (getter throws): every localStorage step still runs and nothing throws.
  const localStorage = mapStorage([...ACCOUNT_KEYS_801, ...BYSTANDERS_801]);
  await runForget({ localStorage, get sessionStorage() { throw new Error('SecurityError'); } });
  assert.deepEqual([...localStorage.store.keys()], BYSTANDERS_801.map(([k]) => k));
  // Blocked localStorage: the mixer memory still clears.
  const sessionStorage = mapStorage(MIXER_KEYS_934);
  await runForget({ get localStorage() { throw new Error('SecurityError'); }, sessionStorage });
  assert.equal(sessionStorage.store.size, 0, 'blocked localStorage skipped the mixer clear');
  // A sessionStorage whose removeItem throws is non-fatal.
  await runForget({ localStorage: mapStorage([]), sessionStorage: mapStorage(MIXER_KEYS_934, { removeItem: () => { throw new Error('blocked'); } }) });
});

// #934: the mixer prefix is duplicated (forget-local-state must not import the player); pin it.
test('forget-local-state (#934): the duplicated mixer-memory prefix equals Mixer.tsx mixerMemoryKey up to the version', () => {
  const read = (f) => readFileSync(join(WEB, f), 'utf8');
  const mixer = read('src/components/play/Mixer.tsx').match(/export const mixerMemoryKey = \(jobId: string\) => `([^`$]+)\$\{MIXER_MEMORY_VERSION\}\.\$\{jobId\}`/)?.[1];
  // #945: the prefix moved to lib/auth/sign-out-tabs.ts (the other-tab listener needs it without the
  // forget-local-state imports); forget-local-state re-exports it.
  const dup = read('src/lib/auth/sign-out-tabs.ts').match(/export const MIXER_MEMORY_KEY_PREFIX = '([^']+)'/)?.[1];
  assert.match(read('src/lib/forget-local-state.ts'), /^export \{ MIXER_MEMORY_KEY_PREFIX, clearMixerMemory \} from '@\/lib\/auth\/sign-out-tabs';$/m);
  assert.ok(mixer && dup, 'a constant moved: update this pin');
  assert.equal(dup, mixer);
  assert.equal(dup, 'sl.play.mixer.');
});

// ── 5. #945: two sign-out paths, and the other open tabs ─────────────────────────────────────
//
// Jon (2026-12-14): an INVOLUNTARY sign-out (supabase-js SIGNED_OUT from a dead session, on /login)
// keeps device-only data (custom part names, unsent buffered chord edits in every bucket) and still
// clears the account-linked state. The Sign out button (and account delete) keeps the full clear.
// Both tell the other open tabs to clear their `sl.play.mixer.*` sessionStorage
// (lib/auth/sign-out-tabs.ts). Every key below is built from the constant in its source file.

const src945 = (f) => readFileSync(join(WEB, 'src', f), 'utf8');
const constOf = (f, name) => {
  const v = src945(f).match(new RegExp(`(?:^|\\n)(?:export )?const ${name} = '([^']+)'`))?.[1];
  assert.ok(v, `${name} moved out of ${f}: update this test`);
  return v;
};
const PENDING_LINK_945 = constOf('lib/pending-link.ts', 'PENDING_LINK_KEY');
const IN_FLIGHT_945 = constOf('lib/pending-link.ts', 'IN_FLIGHT_PREFIX');
assert.match(src945('lib/pending-link.ts'), /export const CLAIM_KEY = `\$\{PENDING_LINK_KEY\}\.claim`;/);
const CLAIM_945 = `${PENDING_LINK_945}.claim`;
const [SPEED_945, TRANSPOSE_945] = [...(src945('lib/forget-local-state.ts').match(/PER_JOB_PLAY_KEY_PREFIXES = \[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
const HISTORY_945 = constOf('lib/history.ts', 'HISTORY_KEY');
const LAST_OPENED_945 = constOf('lib/library.ts', 'LAST_OPENED_KEY');
const BUFFER_945 = constOf('chord/edit-collector.ts', 'BUFFER_KEY_PREFIX');
const ANON_945 = constOf('chord/edit-collector.ts', 'ANON_USER_ID');
const PART_NAMES_945 = constOf('lib/play/part-names.ts', 'PART_NAMES_KEY_PREFIX');
const MIXER_945 = constOf('lib/auth/sign-out-tabs.ts', 'MIXER_MEMORY_KEY_PREFIX');
const CHANNEL_945 = constOf('lib/auth/sign-out-tabs.ts', 'SIGN_OUT_CHANNEL');
const PING_KEY_945 = constOf('lib/auth/sign-out-tabs.ts', 'SIGN_OUT_STORAGE_KEY');
const MESSAGE_945 = constOf('lib/auth/sign-out-tabs.ts', 'CLEAR_MIXER_MEMORY_MESSAGE');

/** Cleared by every sign-out (localStorage). */
const ACCOUNT_LINKED_945 = [
  [PENDING_LINK_945, '{}'],
  [`${IN_FLIGHT_945}https://www.youtube.com/watch?v=aaaaaaaaaaa`, '1700000000000'],
  [CLAIM_945, 'tok@1700000000000'],
  [`${SPEED_945}job-a`, '0.75'],
  [`${TRANSPOSE_945}job-a`, '2'],
  [HISTORY_945, '[{"id":"x","at":1}]'],
  [LAST_OPENED_945, '{"job-a":1}'],
];
/** Device-only (localStorage): cleared by the Sign out button, kept by an involuntary sign-out. */
const DEVICE_ONLY_945 = [
  [BUFFER_945, '[{"legacy":1}]'], // the pre-M3 single-key bucket
  [`${BUFFER_945}:u1`, '[{"x":1}]'],
  [`${BUFFER_945}:${ANON_945}`, '[{"y":1}]'],
  [`${PART_NAMES_945}job-a`, '{"0":"Verse"}'],
  [`${PART_NAMES_945}job-b`, '{"12000":"Solo"}'],
];
/** sessionStorage: this tab's mixer memory goes on every sign-out. */
const MIXER_945_KEYS = [[`${MIXER_945}v1.job-a`, '{}'], [`${MIXER_945}v0.job-b`, '{}']];
const SESSION_BYSTANDERS_945 = MIXER_BYSTANDERS_934;

function fakeChannels({ ctorThrows = false, postThrows = false } = {}) {
  const log = { created: [], posts: [] };
  class FakeChannel {
    constructor(name) {
      if (ctorThrows) throw new Error('no channel');
      this.name = name;
      this.onmessage = null;
      this.closed = false;
      log.created.push(this);
    }
    postMessage(m) {
      if (postThrows) throw new Error('post failed');
      log.posts.push([this.name, m, this.closed]);
    }
    close() { this.closed = true; }
  }
  return { log, FakeChannel };
}

/** A storage map that records setItem/removeItem in order (the storage-event fallback). */
const recordingStorage = (entries, overrides = {}) => {
  const st = mapStorage(entries, overrides);
  st.calls = [];
  const set = st.setItem;
  const remove = st.removeItem;
  st.setItem = (k, v) => { st.calls.push(['set', k, v]); return set(k, v); };
  st.removeItem = (k) => { st.calls.push(['remove', k]); return remove(k); };
  return st;
};

let forgetMod945;
async function forgetModule() {
  forgetMod945 ??= await import(buildModuleGraph({ name: 'forget-945', entries: ['lib/forget-local-state.ts'] }).url('lib/forget-local-state.ts'));
  return forgetMod945;
}
let tabsMod945;
async function tabsModule() {
  tabsMod945 ??= await import(buildModuleGraph({ name: 'tabs-945', entries: ['lib/auth/sign-out-tabs.ts'] }).url('lib/auth/sign-out-tabs.ts'));
  return tabsMod945;
}

const PATHS_945 = [
  ['forgetLocalUserState', 'Sign out button / account delete', false],
  ['forgetAccountStateOnInvoluntarySignOut', 'involuntary SIGNED_OUT', true],
];

async function runPath945(fn, win) {
  const mod = await forgetModule();
  const prev = globalThis.window;
  globalThis.window = win;
  try {
    assert.equal(mod[fn](), undefined, 'a return value could read as preventDefault');
  } finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
  }
}

test('#945: the key lists are read from source and the two classes do not overlap', () => {
  assert.ok(SPEED_945 && TRANSPOSE_945, 'PER_JOB_PLAY_KEY_PREFIXES moved');
  const a = ACCOUNT_LINKED_945.map(([k]) => k);
  const d = DEVICE_ONLY_945.map(([k]) => k);
  assert.deepEqual(a.filter((k) => d.includes(k)), []);
  for (const [k] of [...ACCOUNT_LINKED_945, ...DEVICE_ONLY_945]) {
    assert.ok(!BYSTANDERS_801.some(([b]) => b === k), `${k} is also a bystander`);
  }
});

for (const [fn, label, keepsDeviceOnly] of PATHS_945) {
  test(`#945 ${fn} (${label}): key by key, what it clears and what it keeps; this tab's mixer memory goes; the other tabs are told`, async () => {
    for (const order of ['first', 'last']) {
      const ours = [...ACCOUNT_LINKED_945, ...DEVICE_ONLY_945];
      const localStorage = recordingStorage(order === 'first' ? [...ours, ...BYSTANDERS_801] : [...BYSTANDERS_801, ...ours]);
      const sessionStorage = mapStorage(order === 'first' ? [...MIXER_945_KEYS, ...SESSION_BYSTANDERS_945] : [...SESSION_BYSTANDERS_945, ...MIXER_945_KEYS]);
      const { log, FakeChannel } = fakeChannels();
      await runPath945(fn, { localStorage, sessionStorage, BroadcastChannel: FakeChannel });
      for (const [k] of ACCOUNT_LINKED_945) assert.equal(localStorage.store.has(k), false, `${fn}: account-linked ${k} survived`);
      for (const [k, v] of DEVICE_ONLY_945) {
        assert.equal(localStorage.store.get(k), keepsDeviceOnly ? v : undefined, `${fn}: device-only ${k} ${keepsDeviceOnly ? 'was lost' : 'survived'}`);
      }
      for (const [k, v] of BYSTANDERS_801) assert.equal(localStorage.store.get(k), v, `${fn}: bystander ${k} was touched`);
      assert.deepEqual([...localStorage.store.keys()].sort(), [...(keepsDeviceOnly ? DEVICE_ONLY_945 : []), ...BYSTANDERS_801].map(([k]) => k).sort(), `${fn}: exact localStorage after`);
      assert.deepEqual([...sessionStorage.store.keys()].sort(), SESSION_BYSTANDERS_945.map(([k]) => k).sort(), `${fn}: exact sessionStorage after`);
      assert.deepEqual(log.posts, [[CHANNEL_945, MESSAGE_945, false]], `${fn}: one broadcast, on the sign-out channel`);
      assert.equal(log.created.length, 1);
      assert.equal(log.created[0].closed, true, `${fn}: the sending channel was left open`);
      assert.deepEqual(localStorage.calls.filter(([, k]) => k === PING_KEY_945), [], `${fn}: the storage ping is the fallback only, not sent beside a working channel`);
    }
  });

  test(`#945 ${fn}: with no BroadcastChannel the other tabs are told through a localStorage storage event (set, then removed)`, async () => {
    const failingPost = fakeChannels({ postThrows: true });
    for (const BroadcastChannel of [undefined, fakeChannels({ ctorThrows: true }).FakeChannel, failingPost.FakeChannel]) {
      const localStorage = recordingStorage([...BYSTANDERS_801]);
      const sessionStorage = mapStorage(MIXER_945_KEYS);
      await runPath945(fn, { localStorage, sessionStorage, ...(BroadcastChannel ? { BroadcastChannel } : {}) });
      const ping = localStorage.calls.filter(([, k]) => k === PING_KEY_945);
      assert.equal(ping.length, 2, `${fn}: the storage ping was not written and removed`);
      assert.equal(ping[0][0], 'set');
      assert.match(ping[0][2], /^\d+:0\.\d+|^\d+:\d/, 'the ping value must change every time (a same-value set fires no event)');
      assert.deepEqual(ping[1], ['remove', PING_KEY_945]);
      assert.equal(localStorage.store.has(PING_KEY_945), false, 'the ping key lingered');
      assert.equal(sessionStorage.store.size, 0);
    }
    assert.deepEqual(failingPost.log.created.map((c) => c.closed), [true], `${fn}: a channel whose post threw must still be closed`);
  });

  test(`#945 ${fn}: one throwing key does not stop the other steps; blocked storage is non-fatal and the broadcast still goes`, async () => {
    // removeItem throws for the history key only: every other account-linked key still clears.
    const localStorage = mapStorage([...ACCOUNT_LINKED_945, ...DEVICE_ONLY_945, ...BYSTANDERS_801]);
    const remove = localStorage.removeItem;
    localStorage.removeItem = (k) => { if (k === HISTORY_945) throw new Error('blocked'); return remove(k); };
    const sessionStorage = mapStorage([...MIXER_945_KEYS, ...SESSION_BYSTANDERS_945]);
    const { log, FakeChannel } = fakeChannels();
    await runPath945(fn, { localStorage, sessionStorage, BroadcastChannel: FakeChannel });
    for (const [k] of ACCOUNT_LINKED_945) assert.equal(localStorage.store.has(k), k === HISTORY_945, `${fn}: ${k}`);
    for (const [k] of DEVICE_ONLY_945) assert.equal(localStorage.store.has(k), keepsDeviceOnly, `${fn}: ${k}`);
    assert.deepEqual([...sessionStorage.store.keys()].sort(), SESSION_BYSTANDERS_945.map(([k]) => k).sort());
    assert.equal(log.posts.length, 1);
    // Both storages blocked: nothing throws, and the channel still carries the message.
    const blocked = fakeChannels();
    await runPath945(fn, {
      get localStorage() { throw new Error('SecurityError'); },
      get sessionStorage() { throw new Error('SecurityError'); },
      BroadcastChannel: blocked.FakeChannel,
    });
    assert.equal(blocked.log.posts.length, 1);
  });
}

test('#945: the receiving tab clears only its sl.play.mixer.* sessionStorage, on the sign-out message only', async () => {
  const tabs = await tabsModule();
  const localStorage = recordingStorage([[`${MIXER_945}v1.job-a`, '1'], ...ACCOUNT_LINKED_945, ...DEVICE_ONLY_945]);
  const localBefore = [...localStorage.store.entries()];
  const sessionStorage = mapStorage([...SESSION_BYSTANDERS_945, ...MIXER_945_KEYS]);
  const { log, FakeChannel } = fakeChannels();
  const listeners = [];
  const removed = [];
  const stop = tabs.clearMixerMemoryWhenAnotherTabSignsOut({
    localStorage, sessionStorage, BroadcastChannel: FakeChannel,
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: (type, fn) => removed.push([type, fn]),
  });
  assert.equal(log.created.length, 1);
  const ch = log.created[0];
  assert.equal(ch.name, CHANNEL_945);
  // Another message on the channel: nothing changes.
  for (const data of ['other', null, { type: MESSAGE_945 }]) ch.onmessage({ data });
  assert.equal(sessionStorage.store.size, SESSION_BYSTANDERS_945.length + MIXER_945_KEYS.length);
  ch.onmessage({ data: MESSAGE_945 });
  assert.deepEqual([...sessionStorage.store.keys()], SESSION_BYSTANDERS_945.map(([k]) => k), 'only the mixer keys go, every one');
  assert.deepEqual([...localStorage.store.entries()], localBefore, 'localStorage must not be touched by the receiver');
  assert.deepEqual(localStorage.calls, [], 'the receiver must not write localStorage at all (a set-then-remove ping leaves no entry behind)');
  assert.deepEqual(log.posts, [], 'a receiver never re-broadcasts');
  assert.equal(log.created.length, 1, 'the receiver opened a second channel');
  // Unsubscribe closes the channel and removes the very storage listener it added.
  assert.deepEqual(listeners.map(([t]) => t), ['storage']);
  stop();
  assert.equal(ch.closed, true);
  assert.deepEqual(removed, listeners);
  // A channel whose close() throws must not stop the storage listener from being removed.
  const throwing = fakeChannels();
  throwing.FakeChannel.prototype.close = () => { throw new Error('close failed'); };
  const gone = [];
  const stop2 = tabs.clearMixerMemoryWhenAnotherTabSignsOut({
    localStorage: mapStorage([]), sessionStorage: mapStorage([]), BroadcastChannel: throwing.FakeChannel,
    addEventListener: () => {}, removeEventListener: (type) => gone.push(type),
  });
  assert.doesNotThrow(stop2);
  assert.deepEqual(gone, ['storage']);
});

test('#945: the storage-event fallback clears the mixer memory only for the ping key being set', async () => {
  const tabs = await tabsModule();
  for (const made of [null, fakeChannels({ ctorThrows: true }), fakeChannels()]) {
    const BroadcastChannel = made?.FakeChannel;
    const sessionStorage = mapStorage([...MIXER_945_KEYS, ...SESSION_BYSTANDERS_945]);
    const localStorage = recordingStorage([[`${MIXER_945}v1.job-a`, '1'], ...ACCOUNT_LINKED_945, ...DEVICE_ONLY_945]);
    const localBefore = [...localStorage.store.entries()];
    let onStorage = null;
    tabs.clearMixerMemoryWhenAnotherTabSignsOut({
      localStorage, sessionStorage, ...(BroadcastChannel ? { BroadcastChannel } : {}),
      addEventListener: (type, fn) => { if (type === 'storage') onStorage = fn; },
      removeEventListener: () => {},
    });
    assert.ok(onStorage, 'no storage listener');
    const full = SESSION_BYSTANDERS_945.length + MIXER_945_KEYS.length;
    onStorage({ key: PING_KEY_945, newValue: null }); // the removal half of the ping
    onStorage({ key: 'sl.theme', newValue: 'x' });
    onStorage({ key: null, newValue: null }); // localStorage.clear() elsewhere
    assert.equal(sessionStorage.store.size, full, 'cleared on an event that is not the ping');
    onStorage({ key: PING_KEY_945, newValue: '1:0.5' });
    assert.deepEqual([...sessionStorage.store.keys()], SESSION_BYSTANDERS_945.map(([k]) => k));
    assert.deepEqual(localStorage.calls, [], 'the storage receiver must not write localStorage: a re-ping would bounce between two tabs for ever');
    assert.deepEqual([...localStorage.store.entries()], localBefore, 'localStorage must not be touched by the storage receiver');
    if (made) assert.deepEqual(made.log.posts, [], 'the storage receiver never re-broadcasts');
    if (made) assert.ok(made.log.created.length <= 1, 'the storage receiver opened another channel');
  }
});

test('#945: a mixer key whose removal throws does not stop the others; blocked sessionStorage is non-fatal', async () => {
  const tabs = await tabsModule();
  for (const bad of [0, 1]) {
    const sessionStorage = mapStorage([...MIXER_945_KEYS, ...SESSION_BYSTANDERS_945]);
    const remove = sessionStorage.removeItem;
    sessionStorage.removeItem = (k) => { if (k === MIXER_945_KEYS[bad][0]) throw new Error('blocked'); return remove(k); };
    assert.doesNotThrow(() => tabs.clearMixerMemory(sessionStorage));
    assert.deepEqual([...sessionStorage.store.keys()].sort(), [MIXER_945_KEYS[bad][0], ...SESSION_BYSTANDERS_945.map(([k]) => k)].sort());
  }
  const { log, FakeChannel } = fakeChannels();
  tabs.clearMixerMemoryWhenAnotherTabSignsOut({
    localStorage: mapStorage([]), get sessionStorage() { throw new Error('SecurityError'); }, BroadcastChannel: FakeChannel,
    addEventListener: () => {}, removeEventListener: () => {},
  });
  assert.doesNotThrow(() => log.created[0].onmessage({ data: MESSAGE_945 }));
  // No window at all (server render): neither function throws.
  const prev = globalThis.window;
  delete globalThis.window;
  try {
    assert.doesNotThrow(() => tabs.announceSignOutToOtherTabs());
    assert.doesNotThrow(() => tabs.clearMixerMemoryWhenAnotherTabSignsOut()());
  } finally {
    if (prev !== undefined) globalThis.window = prev;
  }
});

test('#945: two tabs over a REAL BroadcastChannel: each sign-out path clears the other tab\'s mixer memory', { timeout: 5000 }, async () => {
  const tabs = await tabsModule();
  assert.equal(typeof globalThis.BroadcastChannel, 'function', 'node has BroadcastChannel');
  for (const [fn] of PATHS_945) {
    const otherSession = mapStorage([...MIXER_945_KEYS, ...SESSION_BYSTANDERS_945]);
    const stop = tabs.clearMixerMemoryWhenAnotherTabSignsOut({
      localStorage: mapStorage([]), sessionStorage: otherSession, BroadcastChannel: globalThis.BroadcastChannel,
      addEventListener: () => {}, removeEventListener: () => {},
    });
    try {
      await runPath945(fn, { localStorage: mapStorage([]), sessionStorage: mapStorage([]), BroadcastChannel: globalThis.BroadcastChannel });
      for (let i = 0; i < 50 && otherSession.store.size !== SESSION_BYSTANDERS_945.length; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual([...otherSession.store.keys()], SESSION_BYSTANDERS_945.map(([k]) => k), `${fn}: the other tab kept its mixer memory`);
    } finally {
      stop();
    }
  }
});

test('#945: SignOutTabSync (mounted in the root layout) listens while mounted and stops on unmount', async () => {
  const [url] = compile(['components/SignOutTabSync.tsx']);
  const { default: SignOutTabSync } = await import(`${url}?${Math.random()}`);
  await withDom(async (dom) => {
    const seed = () => { for (const [k, v] of [...MIXER_945_KEYS, ...SESSION_BYSTANDERS_945]) dom.window.sessionStorage.setItem(k, v); };
    const keys = () => Array.from({ length: dom.window.sessionStorage.length }, (_, i) => dom.window.sessionStorage.key(i)).sort();
    const ping = () => dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: PING_KEY_945, newValue: '1:0.5' }));
    seed();
    const html = dom.document.body.innerHTML;
    await dom.mount(React.createElement(SignOutTabSync));
    assert.equal(dom.document.body.innerHTML.replace(/<div[^>]*><\/div>/g, ''), html.replace(/<div[^>]*><\/div>/g, ''), 'renders nothing');
    await dom.act(() => ping());
    assert.deepEqual(keys(), SESSION_BYSTANDERS_945.map(([k]) => k).sort(), 'the mounted listener did not clear the mixer memory');
    await dom.unmountAll();
    seed();
    await dom.act(() => ping());
    assert.equal(keys().length, MIXER_945_KEYS.length + SESSION_BYSTANDERS_945.length, 'the listener outlived the unmount');
  });
});

test('#945: every sign-out path wires the right routine (button and delete: full; /login SIGNED_OUT: involuntary)', () => {
  const code = (f) => src945(f).replace(/\/\/.*$/gm, '');
  assert.match(code('components/AccountActions.tsx'), /onSubmit=\{forgetLocalUserState\}/);
  assert.match(code('components/DeleteAccountForm.tsx'), /\bforgetLocalUserState\(\);/);
  const login = code('components/LoginForm.tsx');
  assert.match(login, /if \(event === 'SIGNED_OUT'\) forgetAccountStateOnInvoluntarySignOut\(\);/);
  assert.doesNotMatch(login, /forgetLocalUserState/, '/login must not run the full clear');
  assert.match(code('app/layout.tsx'), /<SignOutTabSync \/>/);
});
