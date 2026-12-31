/**
 * #594 (same class as QA-04, #555): /loops must not call GET /api/library when this browser holds
 * no Supabase session cookie. That read can only answer 401, and the browser logs every 401 as a
 * console error. Signed in (a session cookie), the library is read exactly as before: Jon's rule
 * is that users never lose their songs.
 *
 * What is real: LoopsView and its PRODUCTION deps (`productionDeps.listLibrary`, `mayHaveSession`
 * reading the real happy-dom `document.cookie`). What is replaced: `fetch` (a recorder),
 * `console.error` (a recorder), lib/history (a stub returning this test's browser songs) and
 * <LoopResults> (never reached here). Nothing is injected into the session hint in the mounted
 * tests: they exercise its production default.
 */
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { mapSongRemoval } from './helpers/song-removal-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const real = (p) => pathToFileURL(join(WEB, p)).href;

globalThis.__lsBrowserSongs = [];
async function loadModule() {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const outDir = mkdtempSync(join(cache, 'loops-session-'));
  const stub = (name, src) => {
    const f = join(outDir, `${name}.mjs`);
    writeFileSync(f, src);
    return pathToFileURL(f).href;
  };
  const resultsUrl = stub('loop-results', `export function LoopResults() { return null; }`);
  const historyUrl = stub('history', `export const getStoredHistoryEntries = () => globalThis.__lsBrowserSongs;`);
  // 29C loops redesign: the loop-pack picture is markup only; stubbed so the loader stays TS-only.
  const previewUrl = stub('loop-pack-preview', `import { jsx } from 'react/jsx-runtime';
    export default function LoopPackPreview() { return jsx('figure', { 'data-testid': 'lp-preview' }); }`);
  const js = mapSongRemoval(ts
    .transpileModule(readFileSync(join(WEB, 'src/app/loops/LoopsView.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    .outputText.replace(/from ['"]@\/components\/LoopResults['"]/g, `from '${resultsUrl}'`)
    .replace(/from ['"]@\/lib\/history['"]/g, `from '${historyUrl}'`)
    .replace(/from ['"]@\/components\/loops\/LoopPackPreview['"]/g, `from '${previewUrl}'`)
    .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${real('src/lib/error-copy.ts')}'`)
    .replace(/from ['"]@\/lib\/job-retry-info['"]/g, `from '${real('src/lib/job-retry-info.ts')}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${real('src/lib/play/notation.ts')}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${real('src/lib/retention.ts')}'`)
    .replace(/from ['"]@\/lib\/chords-claim['"]/g, `from '${real('src/lib/chords-claim.ts')}'`)
    .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${real('src/lib/job-label.ts')}'`)
    .replace(/from ['"]@\/lib\/demo-catalog['"]/g, `from '${real('src/lib/demo-catalog.ts')}'`)
    .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${real('src/lib/song-title.ts')}'`)
    .replace(/from ['"]@\/lib\/song-state['"]/g, `from '${real('src/lib/song-state.ts')}'`)
    .replace(/from ['"]@\/lib\/loops\/availability['"]/g, `from '${real('src/lib/loops/availability.ts')}'`));
  const unknown = [...js.matchAll(/from ['"](@\/[^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(unknown, [], `LoopsView imports ${unknown.join(', ')}, which this loader does not map`);
  const out = join(outDir, 'LoopsView.mjs');
  writeFileSync(out, js);
  return import(pathToFileURL(out).href);
}
const M = await loadModule();

const SESSION = 'sb-abcd-auth-token=base64-eyJ';
const NOW = Date.now();
const HOUR = 3600_000;
const LOCAL_ID = 'aaaaaaaa-1111-4111-8111-111111111111'; // this browser's song, 2 h old
const LIB_ID = 'cccccccc-3333-4333-8333-333333333333'; // a subscriber's song, 10 days old, kept 40 more

/** Stub fetch and console.error for one body; returns what was requested and logged. */
async function watch(handler, body) {
  const realFetch = globalThis.fetch;
  const realError = console.error;
  const calls = [];
  const errors = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    const [status, json] = handler(String(url));
    return { ok: status >= 200 && status < 300, status, json: async () => json };
  };
  console.error = (...a) => errors.push(a.map(String).join(' '));
  try {
    await body();
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
  return { calls, errors };
}
const settle = async (dom) => {
  for (let i = 0; i < 5; i += 1) await dom.act(() => new Promise((r) => setTimeout(r, 0)));
};
/** productionDeps with only the job reads replaced (never reached: no song is picked). */
const deps = () => ({ ...M.productionDeps, fetchJob: async () => ({ kind: 'error' }), fetchStemsState: async () => null, setUrl() {} });
const LIBRARY = [
  200,
  {
    songs: [
      {
        id: LIB_ID,
        title: 'My Library Song',
        created_at: new Date(NOW - 10 * 24 * HOUR).toISOString(),
        expires_at: new Date(NOW + 40 * 24 * HOUR).toISOString(),
      },
    ],
    entries: [],
  },
];

test('#594 mayHaveSession: a Supabase auth cookie with a value (plain or chunked), nothing else; unreadable = ask the server', () => {
  const YES = [
    SESSION,
    'a=1; sb-abcd-auth-token.0=x',
    'a=1;sb-x-y-auth-token=1',
    'sb-abcd-auth-token.10=x', // an 11th chunk, alone (two-digit suffix)
    'a=1; sb-abcd-auth-token.12=x; b=2',
  ];
  const NO = [
    '',
    'sl-history=abc',
    'sb-abcd-auth-token=', // emptied, at the end
    'sb-abcd-auth-token=; sl-history=abc', // emptied, followed by another cookie
    'sb-abcd-auth-token.0=; a=1',
    'sb-abcd-auth-token-code-verifier=x', // half-finished sign-in (PKCE)
    'sb-abcd-auth-token-code-verifier=x; sl-remember=me@x; _ga=GA1.1', // a jar with only non-session cookies
    'xsb-a-auth-token=1', // not at a cookie boundary
    'a=sb-x-auth-token=1', // inside another cookie's value
    'x-auth-token=1', // no sb- prefix
    'sb-xauth-token=1', // no dash before auth-token
    'sb--auth-token=1', // empty project ref
    'sb-a=1; b-auth-token=v', // a "ref" spanning two cookies
    'sb-a=b-auth-token=v', // a "ref" containing =
    'sb-a; b-auth-token=v', // a "ref" crossing a ; (a valueless cookie, then another)
    'SB-abcd-AUTH-TOKEN=v', // cookie names are case-sensitive
    'sb-abcd-auth-token.=v', // a dot with no chunk number
    'sb-abcd-auth-token.foo=v', // a non-numeric suffix
    'sb-abcd-auth-token.0a=v',
    'sb-abcd-auth-token.0.1=v', // two chunk suffixes
    'sb-abcd-auth-token-1=v', // a chunk number without the dot
    'sb-abcd-auth-tokenx10=v',
  ];
  for (const yes of YES) assert.equal(M.mayHaveSession(() => yes), true, yes);
  for (const no of NO) assert.equal(M.mayHaveSession(() => no), false, no);
  assert.equal(M.mayHaveSession(() => { throw new Error('SecurityError'); }), true, 'a throwing cookie getter falls back to the server');
  // Production default with no document at all (node): the read throws, so: ask the server.
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(M.mayHaveSession(), true);
});

test('#594 mayHaveSession() with no argument reads the real document.cookie', async () => {
  await withDom(async (dom) => {
    assert.equal(M.mayHaveSession(), false, 'no cookie yet');
    dom.window.document.cookie = SESSION;
    assert.equal(M.mayHaveSession(), true, 'the session cookie is seen');
  });
});

test('#594 productionDeps.listLibrary: no cookie = signed_out with NO request; a cookie = GET /api/library', async () => {
  await withDom(async (dom) => {
    let w = await watch(() => [401, {}], async () => {
      assert.deepEqual(await M.productionDeps.listLibrary(), { kind: 'signed_out' });
    });
    assert.deepEqual(w.calls, []);
    // Non-session cookies only (incl. an emptied auth cookie followed by another): still no request.
    dom.window.document.cookie = 'sb-abcd-auth-token-code-verifier=v';
    dom.window.document.cookie = 'sl-remember=me';
    w = await watch(() => [401, {}], async () => {
      assert.deepEqual(await M.productionDeps.listLibrary(), { kind: 'signed_out' });
    });
    assert.deepEqual(w.calls, []);
    dom.window.document.cookie = SESSION;
    w = await watch(() => LIBRARY, async () => {
      const r = await M.productionDeps.listLibrary();
      assert.equal(r.kind, 'ok');
      assert.deepEqual(r.songs.map((s) => s.id), [LIB_ID]);
    });
    assert.deepEqual(w.calls, [{ url: '/api/library', method: 'GET' }]);
    // A stale cookie: the server's 401 still decides, as before this hint.
    w = await watch(() => [401, {}], async () => {
      assert.deepEqual(await M.productionDeps.listLibrary(), { kind: 'signed_out' });
    });
    assert.equal(w.calls.length, 1);
  });
});

test('#594 /loops signed out: no GET /api/library, no console error; this browser\'s songs are still listed', async () => {
  globalThis.__lsBrowserSongs = [{ id: LOCAL_ID, at: NOW - 2 * HOUR }];
  try {
    await withDom(async (dom) => {
      // A signed-out jar is rarely empty: a PKCE verifier from an abandoned sign-in, a
      // remembered email, analytics. None of them is a session.
      dom.window.document.cookie = 'sb-abcd-auth-token-code-verifier=v';
      dom.window.document.cookie = 'sl-remember=me';
      assert.notEqual(dom.window.document.cookie, '', 'the jar holds non-session cookies');
      const w = await watch(() => [401, {}], async () => {
        await dom.mount(React.createElement(M.default, { deps: deps() }));
        await settle(dom);
        const rows = dom.findAll('[data-testid="lp-song"]');
        assert.equal(rows.length, 1, "this browser's song is listed signed out");
        // #613 (design audit #12): an unnamed song reads "Your song", never its id slice; the
        // one row listed is this browser's (the library was not read: no request below).
        assert.equal(rows[0].querySelector('.lp-song-id').textContent, 'Your song');
        assert.doesNotMatch(rows[0].textContent, /aaaaaaaa/);
        // #609 (#15): the footer is the rights line only, in every state; no library promise (#344).
        assert.equal(dom.find('.lp-foot').textContent.replace(/\s+/g, ' ').trim(), 'Splitting a song does not change who owns it; see the terms.', 'signed-out footer');
        await dom.unmountAll();
      });
      assert.deepEqual(w.calls, []);
      assert.deepEqual(w.errors, []);
    });
  } finally {
    globalThis.__lsBrowserSongs = [];
  }
});

test('#594 /loops signed in (session cookie): the library is read and its songs are listed with this browser\'s', async () => {
  globalThis.__lsBrowserSongs = [{ id: LOCAL_ID, at: NOW - 2 * HOUR }];
  try {
    await withDom(async (dom) => {
      dom.window.document.cookie = SESSION;
      const w = await watch(() => LIBRARY, async () => {
        await dom.mount(React.createElement(M.default, { deps: deps() }));
        await settle(dom);
        const rows = dom.findAll('[data-testid="lp-song"]');
        assert.equal(rows.length, 2, 'library + browser songs, merged');
        const lib = rows.find((r) => r.textContent.includes('My Library Song'));
        assert.ok(lib, "the signed-in user's library song is listed");
        assert.equal(lib.getAttribute('data-open'), 'true', 'by the server deadline');
        // #609 (#15): the library read is proven by the library row above; the footer makes no
        // library promise in any state.
        assert.equal(dom.find('.lp-foot').textContent.replace(/\s+/g, ' ').trim(), 'Splitting a song does not change who owns it; see the terms.', 'signed-in footer');
        await dom.unmountAll();
      });
      assert.deepEqual(w.calls.map((c) => c.url), ['/api/library']);
    });
  } finally {
    globalThis.__lsBrowserSongs = [];
  }
});

// ── The hint's one assumption: the Supabase auth cookie is readable by script ──────────────
// If it ever became httpOnly, document.cookie would show no session to a SIGNED-IN user and
// /loops would hide their library (silent data loss; "cannot read" is not "signed out"). JS
// cannot tell an httpOnly cookie from an absent one, so the assumption is pinned at its source:
// @supabase/ssr's default cookie options, and this app never overriding them.
const SRC = join(WEB, 'src');
const walk = (d) =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.(t|j)sx?$/.test(e.name) ? [join(d, e.name)] : []));
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('#594 the Supabase auth cookie stays readable by script: @supabase/ssr default httpOnly is false', async () => {
  const ssr = await import('@supabase/ssr');
  assert.equal(ssr.DEFAULT_COOKIE_OPTIONS.httpOnly, false);
  // The real chunker's names for a large session (the form a long Google session takes) are seen.
  const chunks = ssr.createChunks('sb-abcd-auth-token', 'x'.repeat(ssr.MAX_CHUNK_SIZE * 11 + 1));
  assert.ok(chunks.length >= 12 && chunks.some((c) => c.name.endsWith('.10')), 'expected 12+ chunks');
  assert.equal(M.mayHaveSession(() => chunks.map((c) => `${c.name}=${c.value}`).join('; ')), true);
  for (const c of chunks) assert.equal(M.mayHaveSession(() => `${c.name}=${c.value}`), true, c.name);
});

test('#594 this app never makes the Supabase auth cookie httpOnly (cookieOptions sets Secure only, options forwarded untouched)', () => {
  const files = walk(SRC);
  const users = files.filter((f) => /from ['"]@supabase\/ssr['"]/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(SRC.length + 1)).sort();
  assert.deepEqual(users, ['lib/auth/supabase.ts', 'middleware.ts'], 'a new @supabase/ssr client: check its cookie options, then add it here');
  for (const f of users) {
    const code = strip(readFileSync(join(SRC, f), 'utf8'));
    assert.doesNotMatch(code, /httpOnly/i, `${f} overrides the auth cookie options`);
    // The one override: Secure in production. Nothing else may be set here.
    const objects = [...code.matchAll(/\{[^{}]*\bsecure\s*:[^{}]*\}/g)].map((x) => x[0].replace(/\s+/g, ' '));
    assert.deepEqual(objects, [`{ secure: process.env.NODE_ENV === 'production' }`], `${f}: cookie options`);
    assert.doesNotMatch(code, /(sameSite|maxAge|expires|domain)\s*:/i, `${f} overrides the auth cookie options`);
  }
  assert.match(strip(readFileSync(join(SRC, 'lib/auth/supabase.ts'), 'utf8')), /cookieStore\.set\(name, value, options\)/);
  assert.match(strip(readFileSync(join(SRC, 'middleware.ts'), 'utf8')), /response\.cookies\.set\(name, value, options\)/);
  // The only httpOnly cookie this app writes is the anonymous history mirror.
  const httpOnly = files.filter((f) => /httpOnly\s*:/.test(strip(readFileSync(f, 'utf8')))).map((f) => f.slice(SRC.length + 1));
  assert.deepEqual(httpOnly, ['app/api/history/set-cookie/route.ts']);
});
