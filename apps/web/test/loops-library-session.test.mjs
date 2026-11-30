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
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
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
  const js = ts
    .transpileModule(readFileSync(join(WEB, 'src/app/loops/LoopsView.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    .outputText.replace(/from ['"]@\/components\/LoopResults['"]/g, `from '${resultsUrl}'`)
    .replace(/from ['"]@\/lib\/history['"]/g, `from '${historyUrl}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${real('src/lib/retention.ts')}'`)
    .replace(/from ['"]@\/lib\/chords-claim['"]/g, `from '${real('src/lib/chords-claim.ts')}'`)
    .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${real('src/lib/job-label.ts')}'`)
    .replace(/from ['"]@\/lib\/loops\/availability['"]/g, `from '${real('src/lib/loops/availability.ts')}'`);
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
  for (const yes of [SESSION, 'a=1; sb-abcd-auth-token.0=x', 'a=1;sb-x-y-auth-token=1'])
    assert.equal(M.mayHaveSession(() => yes), true, yes);
  for (const no of ['', 'sl-history=abc', 'sb-abcd-auth-token=', 'sb-abcd-auth-token-code-verifier=x', 'xsb-a-auth-token=1', 'a=sb-x-auth-token=1'])
    assert.equal(M.mayHaveSession(() => no), false, no);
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
      const w = await watch(() => [401, {}], async () => {
        await dom.mount(React.createElement(M.default, { deps: deps() }));
        await settle(dom);
        const rows = dom.findAll('[data-testid="lp-song"]');
        assert.equal(rows.length, 1, "this browser's song is listed signed out");
        assert.match(rows[0].textContent, /aaaaaaaa/);
        assert.doesNotMatch(dom.find('.lp-foot').textContent, /stay in your song library/, 'signed-out footer');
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
        assert.match(dom.find('.lp-foot').textContent, /stay in your song library/, 'signed-in footer');
        await dom.unmountAll();
      });
      assert.deepEqual(w.calls.map((c) => c.url), ['/api/library']);
    });
  } finally {
    globalThis.__lsBrowserSongs = [];
  }
});
