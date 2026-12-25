// 29B, migration 052: turning the lifecycle emails off ("Song emails").
//
//   1. The stop link: both lifecycle emails (REAL templates) carry a plain link to
//      /account#emails, in HTML and plain text, with the "you may need to sign in" copy, and the
//      receipt/billing templates' shared shell is unchanged when no stopUrl is passed.
//   2. The route PATCH /api/users/me/lifecycle-emails, loaded with the REAL same-origin guard
//      and the REAL lifecycle-optout SQL: 403 cross-site and 401 signed out touch no database;
//      only a boolean `on` is accepted; the UPDATE is keyed on the signed-in user only; 42703
//      (052 not applied) is 503; the file exports only route fields (next build rule).
//   3. The recipient SQL skips opted-out users (text here; behaviour on real Postgres in
//      emails-unsubscribe-pg.test.mjs), and a missing column sends nothing (fails closed).
//   4. The toggle (REAL component, happy-dom): initial states, a tap PATCHes and moves only on a
//      200, errors are shown; the Account page mounts it under id="emails".
//   5. LIFECYCLE_EMAILS_LIVE is still false; the migration files are exactly one column.

import { test, beforeEach } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import ts from 'typescript';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';
import { compile } from './helpers/render-chrome.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(WEB, '..', '..');
const read = (rel) => readFileSync(join(WEB, rel), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

// ── 1. The stop link in both emails ─────────────────────────────────────

const retentionUrl = dataUrl(toJs(read('src/lib/retention.ts')));
const playTypesUrl = dataUrl(toJs(read('src/lib/play/types.ts')));
const chordsClaimUrl = dataUrl(toJs(read('src/lib/chords-claim.ts')));
const sharedUrl = dataUrl(
  toJs(read('src/lib/emails/templates/shared.ts')).replace(/from ['"]@\/lib\/billing\/types['"]/g, `from '${dataUrl('export {};')}'`),
);
const wire = (js) =>
  js
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionUrl}'`)
    .replace(/from ['"]@\/lib\/play\/types['"]/g, `from '${playTypesUrl}'`)
    .replace(/from ['"]@\/lib\/chords-claim['"]/g, `from '${chordsClaimUrl}'`)
    .replace(/from ['"]\.\/shared['"]/g, `from '${sharedUrl}'`);
const { renderSongReady } = await import(dataUrl(wire(toJs(read('src/lib/emails/templates/song-ready.ts')))));
const { renderWelcomeFree } = await import(dataUrl(wire(toJs(read('src/lib/emails/templates/welcome-free.ts')))));
const shared = await import(sharedUrl);

const JOB = '11111111-2222-4333-8444-555555555555';
const STOP_TEXT = 'Don’t want these emails? Turn them off on your Account page. You may need to sign in first.';

for (const [name, render] of [
  ['song-ready', (o) => renderSongReady({ job_id: JOB, title: 'Song', retained_until: '2026-12-23T15:04:00Z', ...o })],
  ['welcome-free', (o) => renderWelcomeFree({ free_quota: 5, ...o })],
]) {
  test(`${name}: carries the plain stop link to /account#emails in HTML and text`, () => {
    const e = render({});
    assert.ok(e.text.includes(`${STOP_TEXT}\nhttps://stem-loops.com/account#emails\n`), e.text);
    assert.match(
      e.html,
      /Don’t want these emails\? <a href="https:\/\/stem-loops\.com\/account#emails" [^>]*>Turn them off on your Account page<\/a>\. You may need to sign in first\./,
    );
    // Exactly one stop link, after the "why" line; no token, no query string.
    assert.equal(e.html.split('/account#emails').length - 1, 1);
    assert.doesNotMatch(e.html + e.text, /account#emails\?|token=|unsubscribe/i);
    // Follows the site base (preview deploys).
    const p = render({ siteBase: 'https://preview.example.com/' });
    assert.ok(p.text.includes('https://preview.example.com/account#emails'));
    assert.match(p.html, /href="https:\/\/preview\.example\.com\/account#emails"/);
  });
}

test('shared: no stopUrl, no stop line (receipts and billing emails are unchanged)', () => {
  const base = { subject: 's', preheader: 'p', bodyHtml: '<p>b</p>', cta: { label: 'Go', url: 'https://stem-loops.com/' }, footer: ['f'] };
  assert.doesNotMatch(shared.shell(base), /Account page/);
  assert.doesNotMatch(shared.plainText({ paragraphs: ['b'], cta: base.cta, footer: ['f'] }), /Account page/);
  assert.equal(shared.LIFECYCLE_EMAILS_SETTING_PATH, '/account#emails');
  assert.equal(shared.lifecycleStopUrl(), 'https://stem-loops.com/account#emails');
  // A poisoned stop URL can never become a javascript: href.
  assert.match(shared.shell({ ...base, stopUrl: 'javascript:alert(1)' }), /href="#"/);
});

// ── 2. The route ────────────────────────────────────────────────────────

const ROUTE = read('src/app/api/users/me/lifecycle-emails/route.ts');
const OPTOUT_SRC = read('src/lib/emails/lifecycle-optout.ts');

async function loadRoute({ user, dbError = null, rows = [{ off: false }] }) {
  const auth = dataUrl(`export const getUser = async () => (${JSON.stringify(user)});`);
  globalThis.__luCalls = [];
  const dbs = dataUrl(`
    const err = ${JSON.stringify(dbError)};
    export const db = { query: async (text, params) => {
      globalThis.__luCalls.push({ text, params });
      if (err) { const e = new Error(err.message); e.code = err.code; throw e; }
      return { rows: ${JSON.stringify(rows)}, rowCount: ${rows.length} };
    } };`);
  const optout = dataUrl(toJs(OPTOUT_SRC).replace(/from ['"]@\/lib\/db['"]/g, `from '${dbs}'`));
  const next = dataUrl(`
    export class NextResponse {
      constructor(body, init = {}) { this.status = init.status ?? 200; this.body = body; }
      static json(body, init = {}) { return { status: init.status ?? 200, body }; }
    }`);
  const js = toJs(ROUTE)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${auth}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbs}'`)
    .replace(/from ['"]@\/lib\/emails\/lifecycle-optout['"]/g, `from '${optout}'`)
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${next}'`);
  return await import(dataUrl(js) + '#' + Math.random());
}
const USER = { user_id: '11111111-1111-1111-1111-111111111111', email: 'a@b.co' };
const req = (body, headers = sameOriginHeaders()) => ({
  headers,
  json: async () => {
    if (body === undefined) throw new SyntaxError('bad json');
    return body;
  },
});

test('route: cross-site 403 (missing, null, other origin) and signed-out 401 touch no database', async () => {
  for (const headers of [
    new Map([['origin', 'https://evil.com'], ['host', 'stem-loops.com']]),
    new Map([['origin', 'null'], ['host', 'stem-loops.com']]),
    new Map([['host', 'stem-loops.com']]),
  ]) {
    const mod = await loadRoute({ user: USER });
    const res = await mod.PATCH(req({ on: false }, headers));
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'BAD_ORIGIN');
    assert.equal(globalThis.__luCalls.length, 0);
  }
  const anon = await loadRoute({ user: null });
  const r2 = await anon.PATCH(req({ on: false }));
  assert.equal(r2.status, 401);
  assert.equal(globalThis.__luCalls.length, 0);
});

test('route: only a boolean `on` is accepted', async () => {
  for (const body of [undefined, null, [], 'off', {}, { on: 'false' }, { on: 0 }, { on: null }]) {
    const mod = await loadRoute({ user: USER });
    const res = await mod.PATCH(req(body));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(globalThis.__luCalls.length, 0);
  }
});

test('route: turns off/on the SIGNED-IN user\'s row only; a user id in the body is ignored', async () => {
  const off = await loadRoute({ user: USER, rows: [{ off: true }] });
  const r = await off.PATCH(req({ on: false, user_id: '22222222-2222-2222-2222-222222222222' }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { on: false });
  assert.equal(globalThis.__luCalls.length, 1);
  assert.deepEqual(globalThis.__luCalls[0].params, [USER.user_id, false]);
  assert.match(globalThis.__luCalls[0].text, /WHERE id = \$1 AND deleted_at IS NULL/);
  const on = await loadRoute({ user: USER, rows: [{ off: false }] });
  const r2 = await on.PATCH(req({ on: true }));
  assert.deepEqual([r2.status, r2.body], [200, { on: true }]);
  assert.deepEqual(globalThis.__luCalls[0].params, [USER.user_id, true]);
});

test('route: no row is 404; 052 not applied (42703) is 503; any other DB error is 500', async () => {
  const none = await loadRoute({ user: USER, rows: [] });
  assert.equal((await none.PATCH(req({ on: false }))).status, 404);
  const missing = await loadRoute({ user: USER, dbError: { code: '42703', message: 'column does not exist' } });
  const r = await missing.PATCH(req({ on: false }));
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'LIFECYCLE_EMAILS_UNAVAILABLE');
  const broken = await loadRoute({ user: USER, dbError: { code: '08006', message: 'down' } });
  const origErr = console.error;
  console.error = () => {};
  try {
    assert.equal((await broken.PATCH(req({ on: false }))).status, 500);
  } finally {
    console.error = origErr;
  }
});

test('route file exports only route fields (next build rule)', () => {
  const exported = [...ROUTE.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(exported.sort(), ['PATCH', 'dynamic', 'runtime']);
  assert.doesNotMatch(ROUTE, /^export\s*\{|^export\s+default/m);
});

test('lifecycle-optout: the Account section id and the email path agree', async () => {
  const dbs = dataUrl('export const db = { query: async () => { const e = new Error("x"); e.code = "42703"; throw e; } };');
  const mod = await import(dataUrl(toJs(OPTOUT_SRC).replace(/from ['"]@\/lib\/db['"]/g, `from '${dbs}'`)));
  assert.equal(`/account#${mod.LIFECYCLE_EMAILS_SECTION_ID}`, shared.LIFECYCLE_EMAILS_SETTING_PATH);
  assert.equal(await mod.readLifecycleEmailsSetting(USER.user_id), 'unavailable', '42703 reads as unavailable');
  // Turning OFF twice keeps the first stamp.
  assert.match(mod.LIFECYCLE_EMAILS_SET_SQL, /COALESCE\(lifecycle_emails_off_at, now\(\)\)/);
});

// ── 3. Recipient SQL and fail-closed sends ──────────────────────────────

const dbStub = dataUrl(`
  export const db = { query: async (text) => {
    globalThis.__lc.queries.push(text);
    if (/monthly_job_quota/.test(text)) return { rows: [{ monthly_job_quota: 5 }], rowCount: 1 };
    const e = new Error('column u.lifecycle_emails_off_at does not exist'); e.code = '42703'; throw e;
  } };`);
const resendStub = dataUrl(`export const sendEmail = async (i) => { globalThis.__lc.sent.push(i); return { ok: true }; };`);
const tpl = (n) => dataUrl(`export const ${n} = () => ({ subject: 's', html: 'h', text: 't' });`);
const lc = await import(
  dataUrl(
    toJs(read('src/lib/emails/lifecycle.ts'))
      .replace(/from ['"]next\/server['"]/g, `from '${dataUrl('export const after = () => {};')}'`)
      .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
      .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionUrl}'`)
      .replace(/from ['"]\.\/resend['"]/g, `from '${resendStub}'`)
      .replace(/from ['"]\.\/templates\/song-ready['"]/g, `from '${tpl('renderSongReady')}'`)
      .replace(/from ['"]\.\/templates\/welcome-free['"]/g, `from '${tpl('renderWelcomeFree')}'`),
  )
);

beforeEach(() => {
  globalThis.__lc = { queries: [], sent: [] };
});

test('both recipient statements skip opted-out users inside the statement', () => {
  assert.match(lc.SONG_READY_DUE_SQL, /AND u\.lifecycle_emails_off_at IS NULL/);
  assert.match(lc.WELCOME_FREE_CLAIM_SQL, /AND lifecycle_emails_off_at IS NULL/);
});

test('052 not applied (42703): nothing is sent, nothing throws, no welcome release runs', async () => {
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    assert.equal(await lc.sendSongReadyIfDue(JOB), false);
    assert.equal(await lc.sendFreeWelcomeIfDue(USER.user_id), false);
  } finally {
    console.warn = warn;
  }
  assert.equal(globalThis.__lc.sent.length, 0);
  assert.equal(globalThis.__lc.queries.some((q) => /welcomed_at = NULL/.test(q)), false);
  assert.ok(warned.every((w) => /migration 052/.test(w)), warned.join('\n'));
});

test('LIFECYCLE_EMAILS_LIVE is still false', () => {
  assert.equal(lc.LIFECYCLE_EMAILS_LIVE, false);
  assert.match(read('src/lib/emails/lifecycle.ts'), /export const LIFECYCLE_EMAILS_LIVE = false;/);
});

// ── 4. The toggle and its mount ─────────────────────────────────────────

async function withToggle(initial, respond, body, props = {}) {
  const [url] = compile(['components/LifecycleEmailsToggle.tsx']);
  const { default: Toggle } = await import(`${url}?${Math.random()}`);
  const fetches = [];
  await withDom(async (dom) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (u, init) => {
      fetches.push({ url: u, method: init.method, body: JSON.parse(init.body) });
      return respond(JSON.parse(init.body));
    };
    try {
      await dom.mount(React.createElement(Toggle, { initial, ...props }));
      const sw = () => dom.find('[role="switch"]');
      const state = () => dom.find('[data-testid="lifecycle-emails-state"]').textContent;
      const alert = () => dom.find('[role="alert"]')?.textContent ?? null;
      const click = async () => {
        await dom.act(async () => sw().click());
        await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      };
      const root = () => dom.find('[data-testid="lifecycle-emails"]');
      await body({ sw, state, alert, click, root });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  return fetches;
}
const ok = (on) => ({ status: 200, json: async () => ({ on }) });

test('toggle: on -> tap -> PATCH {on:false} -> Off; tap again -> On', async () => {
  const fetches = await withToggle('on', (b) => ok(b.on), async ({ sw, state, click }) => {
    assert.equal(state(), 'On');
    assert.equal(sw().getAttribute('aria-checked'), 'true');
    assert.equal(sw().textContent, 'Turn off');
    await click();
    assert.equal(state(), 'Off');
    assert.equal(sw().getAttribute('aria-checked'), 'false');
    await click();
    assert.equal(state(), 'On');
  });
  assert.deepEqual(fetches, [
    { url: '/api/users/me/lifecycle-emails', method: 'PATCH', body: { on: false } },
    { url: '/api/users/me/lifecycle-emails', method: 'PATCH', body: { on: true } },
  ]);
});

// QA round 3 F6 (29C): the switch's accessible name holds its visible text, so "click Turn off" (voice
// control) finds it (WCAG 2.5.3 label in name). The name is built from aria-labelledby's ids, in order.
test('F6: the switch is named by the label AND its own visible text, in every state', async () => {
  const nameOf = (el) => (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? '').join(' ').replace(/\s+/g, ' ').trim();
  await withToggle('on', (b) => ok(b.on), async ({ sw, click }) => {
    assert.equal(nameOf(sw()), 'Song emails: On Turn off');
    assert.ok(nameOf(sw()).includes(sw().textContent), 'the visible text is not in the name');
    await click();
    assert.equal(nameOf(sw()), 'Song emails: Off Turn on');
  });
  await withToggle('unavailable', () => ok(true), async ({ sw }) => {
    assert.ok(nameOf(sw()).endsWith(sw().textContent), `name "${nameOf(sw())}" misses "${sw().textContent}"`);
  });
});

test('toggle: a refused save does not move the switch and says why', async () => {
  await withToggle('off', () => ({ status: 401, json: async () => ({ error: 'Sign in first.' }) }), async ({ state, alert, click }) => {
    assert.equal(state(), 'Off');
    await click();
    assert.equal(state(), 'Off');
    assert.equal(alert(), 'Sign in again to change this.');
  });
  // 29B round 2 B-Q7: "Sign in again" is a link to sign-in that returns to this switch.
  await withToggle('on', () => ({ status: 401, json: async () => ({ error: 'Sign in first.' }) }), async ({ click, root }) => {
    assert.equal(root().querySelector('[data-testid="lifecycle-emails-sign-in"]'), null, 'no link before a 401');
    await click();
    const link = root().querySelector('[role="alert"] a[data-testid="lifecycle-emails-sign-in"]');
    assert.ok(link, 'the sign-in message carries a link');
    assert.equal(link.textContent, 'Sign in again');
    assert.equal(link.getAttribute('href'), `/login?return_to=${encodeURIComponent(shared.LIFECYCLE_EMAILS_SETTING_PATH)}`);
    assert.equal(root().querySelectorAll('[role="alert"]').length, 1, 'one message');
  });
  // Any other answer after a 401 drops the sign-in line.
  let n = 0;
  await withToggle('on', () => (n++ === 0 ? { status: 401, json: async () => ({}) } : ok(false)), async ({ click, root, alert, state }) => {
    await click();
    assert.ok(root().querySelector('[data-testid="lifecycle-emails-sign-in"]'));
    await click();
    assert.equal(state(), 'Off');
    assert.equal(alert(), null);
  });
  await withToggle('on', () => ({ status: 503, json: async () => ({ error: 'This setting is not available yet.' }) }), async ({ state, alert, click }) => {
    await click();
    assert.equal(state(), 'On');
    assert.equal(alert(), 'This setting is not available yet.');
  });
});

test('toggle: unavailable shows a disabled switch and sends nothing', async () => {
  const fetches = await withToggle('unavailable', () => ok(true), async ({ sw, state, click }) => {
    assert.equal(state(), 'not available yet');
    assert.equal(sw().disabled, true);
    await click();
  });
  assert.equal(fetches.length, 0);
});

test('toggle: the switch is disabled while saving and a second tap sends nothing', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const fetches = await withToggle('on', async () => { await gate; return ok(false); }, async ({ sw, state, click }) => {
    await click();
    assert.equal(sw().disabled, true);
    await click();
    release(); await new Promise((r) => setTimeout(r, 20));
    assert.equal(state(), 'Off'); assert.equal(sw().disabled, false);
  });
  assert.equal(fetches.length, 1);
});

test('toggle: shows the state the server stored, not the one it asked for', async () => {
  // A tap from On asks for {on:false}; the server answers on:true -> the switch stays On.
  const fetches = await withToggle('on', () => ok(true), async ({ state, click }) => {
    await click();
    assert.equal(state(), 'On');
  });
  assert.deepEqual(fetches.map((f) => f.body), [{ on: false }]);
});

test('toggle: while the emails are not live it says they are not being sent yet', async () => {
  // R3 (Jon 2026-12-24): the switch is one short line, so the note is "Not sent yet." beside it.
  const NOTE = 'Not sent yet.';
  for (const [props, shown] of [[{}, true], [{ live: false }, true], [{ live: true }, false]]) {
    for (const initial of ['on', 'off', 'unavailable']) {
      await withToggle(initial, () => ok(true), async ({ root }) => {
        const text = root().textContent;
        assert.equal(text.includes(NOTE), shown, `${JSON.stringify(props)} ${initial}`);
      }, props);
    }
  }
});

test('Account page mounts the toggle under id="emails" with the server-read setting', () => {
  const page = read('src/app/account/page.tsx');
  assert.match(page, /<section id=\{LIFECYCLE_EMAILS_SECTION_ID\}[^>]*aria-label="Emails">/);
  assert.match(page, /<LifecycleEmailsToggle initial=\{emailsSetting\} live=\{LIFECYCLE_EMAILS_LIVE\} \/>/);
  assert.match(page, /import \{ LIFECYCLE_EMAILS_LIVE \} from '@\/lib\/emails\/lifecycle';/);
  assert.match(page, /readLifecycleEmailsSetting\(user\.user_id\)/);
  // Signed-in only: the page still redirects signed-out visitors before reading anything.
  assert.ok(page.indexOf("redirect('/login?return_to=/account')") < page.indexOf('readLifecycleEmailsSetting(user.user_id)'));
});

// ── 5. Migration files ──────────────────────────────────────────────────

test('migration 052 adds exactly one nullable column; the down file removes it and its ledger row', () => {
  const strip = (s) => s.replace(/--.*$/gm, '').trim();
  const up = strip(readFileSync(join(REPO, 'apps/worker/migrations/052_v3_users_lifecycle_emails_off.sql'), 'utf8'));
  assert.equal(up, 'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS lifecycle_emails_off_at timestamptz;');
  const down = strip(readFileSync(join(REPO, 'apps/worker/migrations/down/052_v3_users_lifecycle_emails_off_down.sql'), 'utf8'));
  assert.equal(
    down,
    "ALTER TABLE public.users DROP COLUMN IF EXISTS lifecycle_emails_off_at;\nDELETE FROM public._migrations WHERE filename = '052_v3_users_lifecycle_emails_off.sql';",
  );
});
