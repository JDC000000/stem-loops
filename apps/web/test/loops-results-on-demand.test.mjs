/**
 * LoopResults under on-demand cutting (migration 033) — mounted and CLICKED.
 *
 * `renderToStaticMarkup` renders the initial state and never runs a handler, so
 * a gate built on it would be satisfied forever by the idle view and would stay
 * green on a component that fired a cut request on mount. These tests mount the
 * REAL component in happy-dom, replace only its three outside-world calls with
 * counters, and read those counters BEFORE the click as well as after. "Nothing
 * is requested until the button is pressed" is the whole product rule here, and
 * it is only provable from the before-reading.
 *
 * What this harness cannot see (helpers/dom.mjs header): layout and paint. No
 * assertion here is about geometry.
 */

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The real LoopResults, with LoopCard and zipLoops replaced at the import seam.
 *
 * Compiled to a real file under node_modules/.cache rather than imported as a
 * `data:` URL, and that is not a style choice: a `data:` module has no base URL,
 * so `react` and `react/jsx-runtime` -- which the JSX transform emits -- cannot
 * be resolved from one at all. (lib/stem-keys.ts's header records the same trap
 * from the other direction.) This is the repo's established route for getting a
 * .tsx into node; see test/helpers/render-chrome.mjs.
 */
async function loadLoopResults({ pollMs } = {}) {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const outDir = mkdtempSync(join(cache, 'loops-results-'));

  const stub = (name, src) => {
    const f = join(outDir, `${name}.mjs`);
    writeFileSync(f, src);
    return pathToFileURL(f).href;
  };
  const cardUrl = stub(
    'loop-card',
    `import { jsx } from 'react/jsx-runtime';
     export const LoopCard = ({ loop, title }) => jsx('div', {
       'data-testid': 'loop-card',
       'data-stem': loop.stem,
       'data-signed': String(Boolean(loop.signed_url)),
       'data-title': title ?? '',
     });
     export const loopTitles = (rows) => rows.map((r, i) => r.section_label + '#' + i);`,
  );
  const zipUrl = stub('zip-loops', `export const downloadLoopPack = async () => {};`);

  // `pollMs` shortens the real 2.5 s wait between polls for tests that need many of them.
  const real = readFileSync(join(WEB, 'src/components/LoopResults.tsx'), 'utf8');
  const source = pollMs ? real.replace('CUT_POLL_MS = 2500;', `CUT_POLL_MS = ${pollMs};`) : real;
  if (pollMs) assert.notEqual(source, real, 'the poll interval moved: update loadLoopResults');
  const js = ts
    .transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    })
    .outputText.replace(/from ['"]@\/components\/LoopCard['"]/g, `from '${cardUrl}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${pathToFileURL(join(WEB, 'src/lib/play/notation.ts')).href}'`)
    .replace(/from ['"]@\/lib\/zipLoops['"]/g, `from '${zipUrl}'`)
    .replace(/from ['"]@\/lib\/job-poll['"]/g, `from '${pathToFileURL(join(WEB, 'src/lib/job-poll.ts')).href}'`)
    // The 24-hour window (lib/loops/availability.ts) is the REAL module: it is
    // erasable TS with only a relative .ts import, so node's type stripping loads it.
    .replace(
      /from ['"]@\/lib\/loops\/availability['"]/g,
      `from '${pathToFileURL(join(WEB, 'src/lib/loops/availability.ts')).href}'`,
    );

  const out = join(outDir, 'LoopResults.mjs');
  writeFileSync(out, js);
  return await import(pathToFileURL(out).href);
}

const loop = (id, stem, cut) => ({
  id,
  stem,
  section_label: 'verse',
  energy_class: 'mid',
  start_sec: 0,
  end_sec: 8,
  start_bar: 0,
  bar_count: 4,
  r2_key: `job/${stem}/4bar_verse_0000.wav`,
  filename: `${id}.wav`,
  created_at: 'now',
  cut_at: cut ? '2026-11-11T00:00:00.000Z' : null,
  signed_url: cut ? `https://signed/${id}` : null,
});

const job = (loops) => ({
  id: '33333333-3333-4333-8333-333333333333',
  status: 'done',
  bpm: 120,
  musical_key: 'C major',
  title: 'A Song',
  created_at: 'now',
  updated_at: 'now',
  expires_at: 'later',
  loops,
});

/** Counters in place of the component's three outside-world calls. */
function counters() {
  const calls = { requestCut: [], refresh: 0, zip: 0 };
  return {
    calls,
    deps: {
      requestCut: async (jobId) => {
        calls.requestCut.push(jobId);
      },
      refresh: async () => {
        calls.refresh += 1;
      },
      zip: async () => {
        calls.zip += 1;
      },
    },
  };
}

// 29C loops redesign: BPM and key moved to the song head on /loops (LoopsView, spelled with
// spellKey there); this component carries the parts, the one action and the loops only.
test('29C: the song facts are not repeated inside the loops block', async () => {
  const { LoopResults } = await loadLoopResults();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: { ...job([loop('a', 'drums', false)]), musical_key: 'D# major' }, deps: counters().deps }));
    assert.doesNotMatch(dom.find('[data-testid="loop-results"]').textContent, /BPM|major/);
    await dom.unmountAll();
  });
});

test('nothing is requested on mount, and the cut happens only on the click', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [loop('a', 'drums', false), loop('b', 'bass', false), loop('c', 'keys', false)];

  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));

    // BEFORE the click. This is the reading that proves the product rule.
    assert.deepEqual(calls.requestCut, [], 'a cut was requested without anyone asking');
    assert.equal(calls.zip, 0);
    assert.equal(dom.findAll('[data-testid="loop-card"]').length, 0, 'uncut loops must not render as downloads');
    assert.ok(!dom.find('[data-testid="zip-loops"]'), 'nothing to download yet');

    const button = dom.find('[data-testid="cut-loops"]');
    assert.ok(button, 'there is no way to ask for the cut');
    assert.match(button.textContent, /^Download all 3 loops$/, 'one press for one intent (round 2): the primary says Download even before the loops are made');
    assert.equal(button.disabled, false);

    // THE CLICK.
    await dom.act(() => button.click());

    assert.deepEqual(
      calls.requestCut,
      ['33333333-3333-4333-8333-333333333333'],
      'the click must POST exactly one cut request, for THIS job',
    );
    await dom.unmountAll();
  });
});

test('mid-flight the button is busy, disabled and says so', async () => {
  const { LoopResults } = await loadLoopResults();
  const loops = [loop('a', 'drums', false), loop('b', 'bass', false)];
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  const calls = [];
  const deps = {
    requestCut: async (id) => {
      calls.push(id);
      await held; // hold the request open so the busy state is observable
    },
    refresh: async () => {},
    zip: async () => {},
  };

  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    const button = dom.find('[data-testid="cut-loops"]');
    await dom.act(() => button.click());

    const busy = dom.find('[data-testid="cut-loops"]');
    assert.match(busy.textContent, /^Making loops… 0 of 2$/);
    assert.equal(busy.getAttribute('aria-busy'), 'true');
    assert.equal(busy.getAttribute('aria-disabled'), 'true');
    assert.ok(busy.classList.contains('lp-busy') && !busy.classList.contains('jp-primary'), 'making is NEUTRAL, never the lime primary');
    assert.ok(busy.querySelector('.lp-busy-fill'), 'the progress fill is inside the button');
    assert.match(dom.find('[data-testid="cut-explainer"]').textContent, /about a minute/);
    // aria-disabled keeps the button focusable; the handler's own guard stops a second request.
    await dom.act(() => busy.click());
    // Exactly ONE request is in flight — a mutant that dropped the `disabled`
    // and re-fired on re-render would show two here.
    assert.equal(calls.length, 1);

    release();
    await dom.act(async () => {});
    await dom.unmountAll();
  });
});

test('a failed request surfaces an alert and leaves the button pressable again', async () => {
  const { LoopResults } = await loadLoopResults();
  const deps = {
    requestCut: async () => {
      throw new Error('503');
    },
    refresh: async () => {},
    zip: async () => {},
  };
  await withDom(async (dom) => {
    await dom.mount(
      React.createElement(LoopResults, { job: job([loop('a', 'drums', false)]), deps }),
    );
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click());

    const alert = dom.find('[data-testid="cut-error"]');
    assert.ok(alert, 'a failed cut must say so');
    assert.equal(alert.getAttribute('role'), 'alert');
    const button = dom.find('[data-testid="cut-loops"]');
    assert.equal(button.disabled, false, 'a failure must not leave the button dead');
    assert.match(button.textContent, /^Download 1 drum loop$/);
    await dom.unmountAll();
  });
});

test('once every loop is cut the download view returns, unchanged', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [
    loop('a', 'drums', true),
    loop('b', 'bass', true),
    loop('c', 'keys', true),
  ];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));

    assert.ok(!dom.find('[data-testid="cut-loops"]'), 'nothing left to cut');
    assert.match(dom.find('[data-testid="zip-loops"]').textContent, /^Download all 3 loops$/);
    const cards = dom.findAll('[data-testid="loop-card"]');
    assert.equal(cards.length, 3);
    // Every rendered card has a usable URL — the point of gating on cut_at.
    assert.deepEqual(
      cards.map((c) => c.getAttribute('data-signed')),
      ['true', 'true', 'true'],
    );

    const zip = dom.find('[data-testid="zip-loops"]');
    assert.ok(zip);
    await dom.act(() => zip.click());
    assert.equal(calls.zip, 1);
    assert.deepEqual(calls.requestCut, []);
    await dom.unmountAll();
  });
});

test('a partially cut job offers the rest AND the cards it already has', async () => {
  const { LoopResults } = await loadLoopResults();
  const { deps } = counters();
  const loops = [
    loop('a', 'drums', true),
    loop('b', 'bass', false),
    loop('c', 'keys', false),
    loop('d', 'vocals', true),
  ];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));

    const cards = dom.findAll('.loop-grid [data-testid="loop-card"]');
    assert.equal(cards.length, 2, 'only the CUT loops may render as downloads');
    assert.deepEqual(
      cards.map((c) => c.getAttribute('data-stem')).sort(),
      ['drums', 'vocals'],
    );
    assert.deepEqual(cards.map((c) => c.getAttribute('data-signed')), ['true', 'true']);

    // 29C: one heading per part that has cut loops; the parts still to make have none yet.
    assert.deepEqual(dom.findAll('[data-testid="lp-group"]').map((g) => g.getAttribute('data-stem')), ['drums', 'vocals']);

    assert.match(dom.find('[data-testid="cut-loops"]').textContent, /^Download all 4 loops$/, 'the count is the chosen loops, made or not');
    await dom.unmountAll();
  });
});

test('isCut treats a missing cut_at the same as an explicit null', async () => {
  // The API returns null; a client-side object built without the field would be
  // undefined. Both must mean "not cut" — the opposite default would present a
  // 404 URL as a download.
  const { isCut } = await loadLoopResults();
  assert.equal(isCut({ cut_at: null }), false);
  assert.equal(isCut({}), false);
  assert.equal(isCut({ cut_at: undefined }), false);
  assert.equal(isCut({ cut_at: '2026-11-11T00:00:00.000Z' }), true);
});

// ═══ W4 overnight browser journey j1 (2026-11-12): the cut's progress poll ════
// The default `refresh` was `window.location.reload()`, every CUT_POLL_MS while a
// cut ran. A reload resets `cutting` to false, so when it landed mid-cut (the worker
// had written 13 of 24 rows) the page came back showing "Loops ready · 13 loops"
// next to "✂ Cut 11 loops", stopped polling, and never showed the other 11, although
// the worker finished them 3 s later. It also re-fetched all six stems every 2.5 s.
// The component now takes the refreshed rows from `refresh(jobId)` and keeps polling
// until nothing is pending, with no reload.

test('cut progress: refreshed rows arrive in place, the cut stays busy until all are cut, then the download view', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false), loop('b', 'bass', false)];
  const partial = [loop('a', 'drums', true), loop('b', 'bass', false)];
  const done = [loop('a', 'drums', true), loop('b', 'bass', true)];
  const replies = [partial, done];
  const asked = [];
  const deps = {
    requestCut: async () => {},
    refresh: async (jobId) => {
      asked.push(jobId);
      return replies.shift() ?? done;
    },
    zip: async () => {},
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click());

    await dom.advance(2600);
    assert.equal(asked[0], '33333333-3333-4333-8333-333333333333', 'refresh must be asked for THIS job');
    assert.equal(dom.findAll('[data-testid="loop-card"]').length, 1, 'the first cut row must appear without a reload');
    const busy = dom.find('[data-testid="cut-loops"]');
    assert.ok(busy, 'one loop is still pending');
    assert.match(busy.textContent, /^Making loops… 1 of 2$/, 'a half-finished cut must still read as making, not offer "Make 1 loop"');

    await dom.advance(2600);
    assert.equal(dom.findAll('[data-testid="loop-card"]').length, 2);
    assert.ok(!dom.find('[data-testid="cut-loops"]'));
    assert.ok(dom.find('[data-testid="lp-downloaded"]'), 'all cut after a press: the ZIP downloads by itself');
    await dom.unmountAll();
  });
});

test('cut progress: a refresh that returns the same rows keeps polling (no stall on an unchanged count)', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let n = 0;
  const deps = {
    requestCut: async () => {},
    refresh: async () => {
      n += 1;
      return n < 3 ? before : [loop('a', 'drums', true)];
    },
    zip: async () => {},
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click());
    for (let i = 0; i < 4; i++) await dom.advance(2600);
    assert.ok(n >= 3, `refresh was asked ${n} times; an unchanged reply must not end the poll`);
    assert.equal(dom.findAll('[data-testid="loop-card"]').length, 1);
    await dom.unmountAll();
  });
});

test('the default refresh reads GET /api/jobs/:id and never reloads the page', () => {
  const src = readFileSync(join(WEB, 'src/components/LoopResults.tsx'), 'utf8');
  const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(code, /location\.(reload|assign|replace)\s*\(|location\.href\s*=/, 'a reload or navigation resets the cut state mid-cut');
  assert.match(code, /fetch\(\s*`\/api\/jobs\/\$\{jobId\}`/);
});

// ═══ From the independent M-9 review of #247 (Fable): RV1–RV7 pin the default refresh, the deadline, error retries, cadence and unmount cleanup. ═══
const ID = '33333333-3333-4333-8333-333333333333';
const cutBtn = (dom) => dom.find('[data-testid="cut-loops"]');

test('RV1 a rejected refresh is retried and the cut still completes', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let n = 0;
  const deps = { requestCut: async () => {}, zip: async () => {},
    refresh: async () => { n += 1; if (n === 1) throw new Error('network'); return [loop('a', 'drums', true)]; } };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    await dom.advance(2600);
    assert.equal(n, 1);
    assert.match(cutBtn(dom).textContent, /Making loops…/, 'still making after a failed read');
    assert.ok(!dom.find('[data-testid="cut-error"]'));
    await dom.advance(2600);
    assert.equal(n, 2, 'a rejected read must be retried');
    assert.ok(!cutBtn(dom));
    assert.ok(dom.find('[data-testid="lp-downloaded"]'));
    await dom.unmountAll();
  });
});

test('RV2 an unreadable (null) reply is retried and the cut still completes', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let n = 0;
  const deps = { requestCut: async () => {}, zip: async () => {},
    refresh: async () => { n += 1; return n === 1 ? null : [loop('a', 'drums', true)]; } };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    await dom.advance(2600);
    await dom.advance(2600);
    assert.equal(n, 2, 'a null reply must be retried');
    assert.ok(dom.find('[data-testid="lp-downloaded"]'));
    await dom.unmountAll();
  });
});

test('RV3 the deadline: polling stops, says so, and the button is pressable again; a second click polls again', async () => {
  const { LoopResults, CUT_POLL_MAX_MS } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let n = 0;
  const deps = { requestCut: async () => {}, zip: async () => {}, refresh: async () => { n += 1; return before; } };
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
      await dom.act(() => cutBtn(dom).click());
      await dom.advance(2600);
      assert.equal(n, 1);
      assert.ok(!dom.find('[data-testid="cut-error"]'), 'no deadline message before the deadline');
      skew = CUT_POLL_MAX_MS + 1000;
      await dom.advance(2600); // the tick that was already scheduled runs, then the deadline is seen
      const at = n;
      await dom.advance(2600);
      await dom.advance(2600);
      assert.equal(n, at, `polling must stop at the deadline (went ${at} -> ${n})`);
      const alert = dom.find('[data-testid="cut-error"]');
      assert.ok(alert, 'the deadline must say so');
      assert.match(alert.textContent, /longer than usual/);
      assert.equal(cutBtn(dom).getAttribute('aria-disabled'), null, 'not stuck on Making loops…');
      assert.match(cutBtn(dom).textContent, /^Download 1 drum loop$/);
      // second attempt restarts the clock
      await dom.act(() => cutBtn(dom).click());
      assert.ok(!dom.find('[data-testid="cut-error"]'));
      await dom.advance(2600);
      assert.equal(n, at + 1, 'a second click polls again');
      assert.match(cutBtn(dom).textContent, /Making loops…/);
      await dom.unmountAll();
    });
  } finally {
    Date.now = realNow;
  }
});

test('RV4 unmount mid-cut: no refresh is asked afterwards', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let n = 0;
  const deps = { requestCut: async () => {}, zip: async () => {}, refresh: async () => { n += 1; return before; } };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    await dom.advance(2600);
    assert.equal(n, 1);
    await dom.unmountAll();
    await new Promise((r) => setTimeout(r, 5400));
    assert.equal(n, 1, `refresh was asked ${n - 1} more time(s) after unmount`);
  });
});

test('RV5 poll cadence: one refresh per CUT_POLL_MS, not a tight loop and not doubled', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let n = 0;
  const deps = { requestCut: async () => {}, zip: async () => {}, refresh: async () => { n += 1; return before; } };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    await dom.advance(2000);
    assert.equal(n, 0, 'no refresh before CUT_POLL_MS');
    // one advance per act(): state set inside act() is flushed only when it ends
    for (let i = 0; i < 3; i++) await dom.advance(2600);
    assert.equal(n, 3, 'exactly one refresh per poll period');
    await dom.unmountAll();
  });
});

async function withDefaultDeps(responder, body) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return responder(String(url), init, calls); };
  try { await body(calls); } finally { globalThis.fetch = realFetch; }
}
const json = (status, obj) => ({ ok: status >= 200 && status < 300, status, json: async () => obj });

test('RV6 DEFAULT deps: the cut completes in place from GET /api/jobs/:id, no navigation of any kind', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false), loop('b', 'bass', false)];
  const partial = [loop('a', 'drums', true), loop('b', 'bass', false)];
  const done = [loop('a', 'drums', true), loop('b', 'bass', true)];
  let gets = 0;
  await withDefaultDeps((url, init) => {
    // round 2: the default deps also read GET /api/jobs/:id/loops once on open (resume)
    if (url.endsWith('/loops') && init?.method !== 'POST') return json(200, { request: null });
    if (init?.method === 'POST') return json(202, {});
    gets += 1;
    return json(200, { id: ID, status: 'done', loops: gets === 1 ? partial : done });
  }, async (allCalls) => {
    const calls = new Proxy([], { get: (_, k) => allCalls.filter((c) => !(c.url.endsWith('/loops') && c.init?.method !== 'POST'))[k] });
    await withDom(async (dom) => {
      let nav = 0;
      const loc = dom.window.location;
      const saved = {};
      for (const k of ['reload', 'assign', 'replace']) {
        saved[k] = Object.getOwnPropertyDescriptor(loc, k);
        Object.defineProperty(loc, k, { value: () => { nav += 1; }, configurable: true, writable: true });
      }
      try {
        await dom.mount(React.createElement(LoopResults, { job: job(before) }));
        await dom.act(() => cutBtn(dom).click());
        assert.equal(calls[0].url, `/api/jobs/${ID}/loops`);
        assert.equal(calls[0].init.method, 'POST');
        await dom.advance(2600);
        assert.equal(calls[1].url, `/api/jobs/${ID}`);
        assert.equal(calls[1].init?.cache, 'no-store', 'the poll read must not be served from cache');
        assert.equal(dom.findAll('[data-testid="loop-card"]').length, 1, 'default refresh must deliver the rows');
        assert.match(cutBtn(dom).textContent, /Making loops…/);
        await dom.advance(2600);
        assert.equal(dom.findAll('[data-testid="loop-card"]').length, 2);
        await dom.act(async () => {});
        assert.ok(dom.find('[data-testid="lp-downloaded"]'));
        assert.equal(nav, 0, 'the page must not reload/navigate during a cut');
        await dom.unmountAll();
      } finally {
        for (const k of ['reload', 'assign', 'replace']) {
          if (saved[k]) Object.defineProperty(loc, k, saved[k]); else delete loc[k];
        }
      }
    });
  });
});

test('RV7 DEFAULT deps: a 500, then a non-JSON body, then a 200 — keeps polling and finishes', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', false)];
  let gets = 0;
  await withDefaultDeps((url, init) => {
    // round 2: the default deps also read GET /api/jobs/:id/loops once on open (resume)
    if (url.endsWith('/loops') && init?.method !== 'POST') return json(200, { request: null });
    if (init?.method === 'POST') return json(202, {});
    gets += 1;
    if (gets === 1) return json(500, { error_code: 'INTERNAL_ERROR' });
    if (gets === 2) return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } };
    return json(200, { loops: [loop('a', 'drums', true)] });
  }, async () => {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopResults, { job: job(before) }));
      await dom.act(() => cutBtn(dom).click());
      await dom.advance(2600);
      assert.match(cutBtn(dom).textContent, /Making loops…/);
      assert.equal(dom.findAll('[data-testid="loop-card"]').length, 0);
      await dom.advance(2600);
      assert.match(cutBtn(dom).textContent, /Making loops…/);
      await dom.advance(2600);
      assert.equal(gets, 3);
      await dom.act(async () => {});
      assert.ok(dom.find('[data-testid="lp-downloaded"]'));
      assert.ok(!dom.find('[data-testid="cut-error"]'));
      await dom.unmountAll();
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════
// THE 24-HOUR WINDOW (Jon, 2026-11-14): loops can be requested only within 24
// hours of the job; after that the control is DISABLED with a plain
// explanation. Every expiry below is a literal ISO time against a literal
// clock, never recomputed with the module's own helpers.
// ═════════════════════════════════════════════════════════════════════════

const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const atNow = () => NOW;

// 29C: a closed song offers its one way forward ("Make this song again", a link home) in the
// primary's place, never a dead lime button (inventory PA-5, A-6), with the short reason under it.
test('24h: a job past expires_at offers "Add this song again" in place of Download, says why, and requests nothing', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [loop('a', 'drums', false), loop('b', 'bass', false)];
  const expired = { ...job(loops), expires_at: '2026-11-14T11:59:00.000Z' }; // one minute ago

  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: expired, deps, now: atNow }));
    assert.ok(!dom.find('[data-testid="cut-loops"]'), 'an expired job offered Make');
    const again = dom.find('[data-testid="remake-song"]');
    assert.equal(again.tagName, 'A');
    assert.equal(again.getAttribute('href'), '/');
    assert.match(again.textContent, /Add this song again/);
    const why = dom.find('[data-testid="cut-closed"]');
    assert.ok(why, 'no explanation beside the action');
    assert.equal(why.getAttribute('data-reason'), 'expired');
    assert.match(why.textContent, /deleted/);
    assert.ok(why.id && again.getAttribute('aria-describedby') === why.id, 'the reason line describes the action (round 4 design minor)');
    assert.ok(!dom.find('[data-testid="cut-explainer"]'));
    assert.deepEqual(calls.requestCut, []);
  });
});

test('24h: one minute BEFORE expires_at the Cut control is live and the click requests the cut', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [loop('a', 'drums', false)];
  const live = { ...job(loops), expires_at: '2026-11-14T12:01:00.000Z' };

  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: live, deps, now: atNow }));
    const btn = dom.find('[data-testid="cut-loops"]');
    assert.equal(btn.disabled, false);
    assert.ok(!dom.find('#cut-closed'));
    await dom.act(() => btn.click());
    assert.deepEqual(calls.requestCut, [live.id]);
  });
});

test('24h: an expired job whose loops were all cut cannot zip dead links, and says why', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [loop('a', 'drums', true)];
  const expired = { ...job(loops), expires_at: '2026-11-13T12:00:00.000Z' };

  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: expired, deps, now: atNow }));
    assert.ok(!dom.find('[data-testid="zip-loops"]'), 'a ZIP of dead links was offered');
    assert.ok(dom.find('[data-testid="remake-song"]'));
    assert.equal(dom.find('[data-testid="cut-closed"]')?.getAttribute('data-reason'), 'expired');
    assert.equal(calls.zip, 0);
  });
});

test('Story 6.7: closed="no_stems" turns Download into "Add this song again" with its own reason, inside the window', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [loop('a', 'drums', false), loop('b', 'bass', true)];
  const live = { ...job(loops), expires_at: '2026-11-15T00:00:00.000Z' };

  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: live, deps, now: atNow, closed: 'no_stems' }));
    assert.ok(!dom.find('[data-testid="cut-loops"]'));
    assert.ok(dom.find('[data-testid="remake-song"]'));
    assert.equal(dom.find('[data-testid="cut-closed"]')?.getAttribute('data-reason'), 'no_stems');
    // The loop that WAS cut is still offered: a graceful fallback, not a blank.
    assert.equal(dom.findAll('[data-testid="loop-card"]').length, 1);
    assert.deepEqual(calls.requestCut, []);
  });
});

test('Story 6.7: closed="no_stems" with only the cut part chosen still downloads it', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const loops = [loop('a', 'drums', false), loop('b', 'bass', true)];
  const live = { ...job(loops), expires_at: '2026-11-15T00:00:00.000Z' };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: live, deps, now: atNow, closed: 'no_stems' }));
    const drums = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'drums');
    await dom.act(() => drums.click());
    const zip = dom.find('[data-testid="zip-loops"]');
    assert.match(zip.textContent, /^Download 1 bass loop$/);
    await dom.act(() => zip.click());
    assert.equal(calls.zip, 1);
  });
});

test('part chips and loop groups follow the Story 2.1 order: drums, bass, guitar, keys, vocals, other', async () => {
  const { LoopResults } = await loadLoopResults();
  const { deps } = counters();
  const loops = ['other', 'vocals', 'keys', 'guitar', 'bass', 'drums'].map((s, i) => loop(`l${i}`, s, true));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    const chips = dom.findAll('[data-testid="lp-chip"]').map((b) => b.getAttribute('data-stem'));
    assert.deepEqual(chips, ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other']);
    assert.equal(dom.find('[data-testid="lp-parts"]').getAttribute('role'), 'group');
    assert.deepEqual(dom.findAll('[data-testid="lp-group"]').map((g) => g.getAttribute('data-stem')), chips);
  });
});

test('M6: a press on Make while it is already making sends no second request; an expired job has no Make at all', async () => {
  // Make is aria-disabled (still focusable) while it runs, so the handler's own guard is what
  // stops a second request. Exercised by calling React's onClick directly as well as clicking.
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  const live = { ...job([loop('a', 'drums', false)]), expires_at: '2026-11-15T11:00:00.000Z' };
  await withDom(async (dom) => {
    const host = await dom.mount(React.createElement(LoopResults, { job: live, deps, now: atNow }));
    const btn = host.querySelector('[data-testid="cut-loops"]');
    const key = Object.keys(btn).find((k) => k.startsWith('__reactProps$'));
    assert.ok(key, 'React props are not reachable on the node; this gate would be vacuous');
    await dom.act(async () => {
      await btn[key].onClick();
    });
    assert.deepEqual(calls.requestCut, [live.id]);
    const busy = host.querySelector('[data-testid="cut-loops"]');
    await dom.act(async () => {
      await busy[Object.keys(busy).find((k) => k.startsWith('__reactProps$'))].onClick();
    });
    assert.deepEqual(calls.requestCut, [live.id], 'a second press while making sent another request');
    const expired = { ...live, expires_at: '2026-11-14T11:00:00.000Z' };
    const host2 = await dom.mount(React.createElement(LoopResults, { job: expired, deps, now: atNow }));
    assert.equal(host2.querySelector('[data-testid="cut-loops"]'), null);
  });
});

// 29C: the chosen parts scope the count, the progress and the ZIP (inventory IA-4, IA-5, BP-3).
test('29C: choosing Bass only makes the ZIP say and contain the bass loops only', async () => {
  const { LoopResults } = await loadLoopResults();
  const zipped = [];
  const deps = { ...counters().deps, zip: async (rows, title) => { zipped.push({ rows, title }); } };
  const loops = ['drums', 'bass', 'bass', 'keys'].map((s, i) => loop(`l${i}`, s, true));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    assert.match(dom.find('[data-testid="zip-loops"]').textContent, /^Download all 4 loops$/);
    for (const s of ['drums', 'keys']) {
      const chip = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === s);
      await dom.act(() => chip.click());
      assert.equal(chip.getAttribute('aria-pressed'), 'false');
    }
    const zip = dom.find('[data-testid="zip-loops"]');
    assert.match(zip.textContent, /^Download 2 bass loops$/);
    await dom.act(() => zip.click());
    assert.deepEqual(zipped[0].rows.map((r) => r.stem), ['bass', 'bass']);
    assert.equal(zipped[0].title, 'A Song', 'the ZIP is named after the song');
    assert.deepEqual(dom.findAll('[data-testid="lp-group"]').map((g) => g.getAttribute('data-stem')), ['bass']);
  });
});

test('29C: no part chosen: the primary says so and does nothing', async () => {
  const { LoopResults } = await loadLoopResults();
  const { calls, deps } = counters();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job([loop('a', 'drums', false)]), deps }));
    const chip = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'drums');
    await dom.act(() => chip.click());
    const none = dom.find('[data-testid="no-parts"]');
    // round 3: aria-disabled, never `disabled` (a disabled button would drop focus: one stable button)
    assert.equal(none.getAttribute('aria-disabled'), 'true');
    assert.equal(none.disabled, false);
    assert.match(none.textContent, /Choose at least one part/);
    await dom.act(() => none.click());
    assert.deepEqual(calls.requestCut, []);
    assert.equal(calls.zip, 0);
  });
});

test('round 2: an older song shows only the parts it was made with, no disabled chips, and one way to all six', async () => {
  const { LoopResults } = await loadLoopResults();
  const { deps } = counters();
  const older = { ...job([loop('a', 'drums', true), loop('b', 'bass', true)]), requested_stems: ['drums', 'bass'] };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: older, deps }));
    const chips = dom.findAll('[data-testid="lp-chip"]');
    assert.deepEqual(chips.map((c) => c.getAttribute('data-stem')), ['drums', 'bass']);
    assert.equal(chips.filter((c) => c.disabled).length, 0, 'no dead chips');
    const note = dom.find('[data-testid="lp-not-made"]');
    assert.equal(note.textContent.replace(/\s+/g, ' ').trim(), 'This song has drums and bass only. Add it again to get all six parts (counts as a new song).');
    assert.equal(note.querySelector('a').getAttribute('href'), '/');
    assert.equal(note.querySelector('a').textContent, 'Add it again');
    assert.match(dom.find('[data-testid="zip-loops"]').textContent, /^Download all 2 loops$/);
  });
});

test('round 2: primaryState: one "get" state (ready or not), and whole-song progress while making', async () => {
  const { primaryState } = await loadLoopResults();
  const c = { cut_at: 'x' };
  const u = { cut_at: null };
  assert.deepEqual(primaryState([], [u], false), { kind: 'none' });
  assert.deepEqual(primaryState([u, u], [u, u, u], false), { kind: 'get', count: 2, ready: false });
  assert.deepEqual(primaryState([c, c], [c, c, u], false), { kind: 'get', count: 2, ready: true });
  assert.deepEqual(primaryState([u], [c, u, u, u], true), { kind: 'making', done: 1, total: 4 }, 'progress counts the whole song');
  assert.deepEqual(primaryState([c], [c, u, u, u], true), { kind: 'get', count: 1, ready: true }, 'round 4: the chosen loops are cut, so Download is offered while the rest is cut');
  assert.deepEqual(primaryState([c, c], [c, c], true), { kind: 'get', count: 2, ready: true });
});

test('round 2: the primary names what you get: one part by name, "all" for every part, else a count', async () => {
  const { chosenLoopsPhrase, partsList, partsSummary } = await loadLoopResults();
  const six = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
  assert.equal(chosenLoopsPhrase(['drums'], six, 8), '8 drum loops');
  assert.equal(chosenLoopsPhrase(['vocals'], six, 1), '1 vocal loop');
  assert.equal(chosenLoopsPhrase(['other'], six, 8), '8 loops from Other');
  assert.equal(chosenLoopsPhrase(six, six, 48), 'all 48 loops');
  assert.equal(chosenLoopsPhrase(['drums', 'bass'], six, 16), '16 loops');
  assert.equal(chosenLoopsPhrase(['drums'], ['drums'], 8), '8 drum loops', 'a one-part song uses the part name, not "all"');
  assert.equal(partsList(['drums', 'bass']), 'drums and bass');
  assert.equal(partsList(['drums', 'bass', 'keys']), 'drums, bass and keys');
  assert.equal(partsSummary(six, six), 'Parts: All');
  assert.equal(partsSummary(['drums'], six), 'Parts: Drums');
  assert.equal(partsSummary(['drums', 'bass', 'keys'], six), 'Parts: 3 of 6');
});

test('round 3: the stuck dock summary has no caret (it scrolls, it opens no menu)', () => {
  const src = readFileSync(join(WEB, 'src/components/LoopResults.tsx'), 'utf8');
  assert.doesNotMatch(src, /▾/);
});

test('round 3: ONE press makes the loops, then the ZIP downloads by itself; the SAME button turns neutral "Download again" and keeps focus; "downloading", not "downloaded"', async () => {
  const { LoopResults } = await loadLoopResults();
  const zipped = [];
  const asked = [];
  const before = [loop('a', 'drums', false), loop('b', 'bass', false), loop('c', 'drums', false)];
  const done = before.map((l) => ({ ...l, cut_at: 'x', signed_url: `https://signed/${l.id}` }));
  const deps = {
    requestCut: async (id) => asked.push(id),
    refresh: async () => done,
    zip: async (rows) => zipped.push(rows.map((r) => r.id)),
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    const bass = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'bass');
    await dom.act(() => bass.click());
    const btn = dom.find('[data-testid="cut-loops"]');
    assert.equal(btn.textContent, 'Download 2 drum loops');
    assert.ok(btn.classList.contains('jp-primary'), 'lime while it can be pressed');
    assert.equal(dom.findAll('button').filter((b) => /^Make/.test(b.textContent)).length, 0, 'no separate Make button');
    btn.focus();
    await dom.act(() => btn.click());
    assert.deepEqual(asked, [ID], 'the press makes the loops (the existing POST)');
    assert.equal(dom.find('[data-testid="cut-loops"]'), btn, 'making: the same button element');
    assert.match(dom.find('[data-testid="cut-loops"]').textContent, /^Making loops… 0 of 3$/, 'whole-song progress');
    assert.equal(zipped.length, 0, 'nothing downloads before making finishes');
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [['a', 'c']], 'the chosen parts (drums) download by themselves');
    assert.equal(dom.find('[data-testid="lp-downloaded"]').textContent.trim(), '2 drum loops downloading');
    assert.equal(dom.find('[data-testid="lp-results-announce"]').textContent, '2 drum loops downloading.');
    assert.equal(dom.find('[data-testid="lp-results-announce"]').getAttribute('aria-live'), 'polite');
    const again = dom.find('[data-testid="zip-loops"]');
    assert.equal(again, btn, 'one stable button through every state (R2 Opus M1); zip-loops once made, as j1 presses it (round 4 B1)');
    assert.equal(again.ownerDocument.activeElement, again, 'keyboard focus stays on it at the moment of success');
    assert.equal(again.textContent, 'Download again');
    assert.ok(!again.classList.contains('jp-primary'), 'neutral, not lime');
    assert.ok(again.classList.contains('lp-again-primary'));
    await dom.act(() => again.click());
    await dom.act(async () => {});
    assert.equal(zipped.length, 2);
    assert.equal(dom.find('[data-testid="zip-loops"]'), btn, 'still the same button after downloading again');
    assert.equal(btn.ownerDocument.activeElement, btn);
    // a new choice is a new download: the lime primary returns
    const bass2 = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'bass');
    await dom.act(() => bass2.click());
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download all 3 loops');
    assert.equal(dom.find('[data-testid="lp-downloaded"]'), null);
    await dom.unmountAll();
  });
});

test('round 2: RESUME: a cut already running when the song opens shows "Making loops…" and polls, and downloads nothing by itself', async () => {
  const { LoopResults } = await loadLoopResults();
  const before = [loop('a', 'drums', true), loop('b', 'bass', false)];
  const done = before.map((l) => ({ ...l, cut_at: 'x', signed_url: 'https://s/x' }));
  let refreshed = 0;
  let zips = 0;
  const statusOf = [];
  const deps = {
    requestCut: async () => assert.fail('a resumed cut must not POST again'),
    refresh: async () => {
      refreshed += 1;
      return done;
    },
    zip: async () => {
      zips += 1;
    },
    readRequest: async (id) => {
      statusOf.push(id);
      return 'running';
    },
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(async () => {});
    assert.deepEqual(statusOf, [ID], 'GET /api/jobs/:id/loops is read once on open');
    const busy = dom.find('[data-testid="cut-loops"]');
    assert.match(busy.textContent, /^Making loops… 1 of 2$/);
    assert.equal(busy.getAttribute('aria-disabled'), 'true');
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.equal(refreshed, 1, 'it polls');
    assert.equal(zips, 0, 'no download the user did not press for in this visit');
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download all 2 loops');
    assert.match(dom.find('[data-testid="lp-results-announce"]').textContent, /ready/);
    await dom.unmountAll();
  });
  // a finished or absent request does not resume
  for (const s of ['done', 'failed', null]) {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopResults, { job: job(before), deps: { ...deps, readRequest: async () => s } }));
      await dom.act(async () => {});
      assert.equal(dom.find('[data-testid="cut-loops"]').textContent, 'Download all 2 loops', `request ${s}`);
      await dom.unmountAll();
    });
  }
});

test('round 2: the default readRequest reads request.status from GET /api/jobs/:id/loops', async () => {
  const { defaultDeps } = await loadLoopResults();
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ loops_pending: 3, request: { id: 'r', status: 'queued' } }) };
  };
  try {
    assert.equal(await defaultDeps.readRequest(ID), 'queued');
    assert.deepEqual(urls, [`/api/jobs/${ID}/loops`]);
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    assert.equal(await defaultDeps.readRequest(ID), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('round 2: "Clear" when every part is chosen, "Select all" otherwise; both scope the primary', async () => {
  const { LoopResults } = await loadLoopResults();
  const { deps } = counters();
  const loops = ['drums', 'bass', 'keys'].map((s, i) => loop(`l${i}`, s, true));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    const btn = () => dom.find('[data-testid="lp-allnone"]');
    assert.equal(btn().textContent, 'Clear');
    assert.equal(btn().tagName, 'BUTTON');
    assert.ok(!btn().classList.contains('jp-primary'), 'a quiet text button, not lime');
    assert.ok(dom.find('[data-testid="lp-parts"]').contains(btn()), 'inside the parts group');
    await dom.act(() => btn().click());
    assert.deepEqual(dom.findAll('[data-testid="lp-chip"]').map((c) => c.getAttribute('aria-pressed')), ['false', 'false', 'false']);
    assert.equal(btn().textContent, 'Select all');
    assert.ok(dom.find('[data-testid="no-parts"]'));
    const keys = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'keys');
    await dom.act(() => keys.click());
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download 1 keys loop', 'Clear then one tap: two taps for one part');
    assert.equal(btn().textContent, 'Select all');
    await dom.act(() => btn().click());
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download all 3 loops');
    assert.equal(btn().textContent, 'Clear');
  });
});

test('round 2: the last choice is remembered, and a remembered part the song lacks falls back to all', async () => {
  const { LoopResults, initialParts } = await loadLoopResults();
  assert.deepEqual(initialParts(['bass'], ['drums', 'bass']), ['bass']);
  assert.deepEqual(initialParts(['guitar'], ['drums', 'bass']), ['drums', 'bass']);
  assert.deepEqual(initialParts(['bass', 'guitar'], ['drums', 'bass']), ['drums', 'bass']);
  assert.deepEqual(initialParts([], ['drums', 'bass']), ['drums', 'bass']);
  assert.deepEqual(initialParts(null, ['drums']), ['drums']);
  let stored = null;
  const saved = [];
  const deps = { ...counters().deps, loadParts: () => stored, saveParts: (p) => { const v = p === 'all' ? p : [...p]; saved.push(v); stored = v; } };
  const loops = ['drums', 'bass', 'keys'].map((s, i) => loop(`l${i}`, s, true));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    await dom.act(() => dom.find('[data-testid="lp-allnone"]').click());
    assert.deepEqual(saved, [], 'an empty choice is not remembered');
    const bass = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'bass');
    await dom.act(() => bass.click());
    assert.deepEqual(saved.at(-1), ['bass']);
    await dom.unmountAll();
    // the next song opens on Bass only
    await dom.mount(React.createElement(LoopResults, { job: { ...job(loops), id: 'other-song' }, deps }));
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download 1 bass loop');
    await dom.unmountAll();
    // a song without bass falls back to all of its parts
    const noBass = ['drums', 'keys'].map((s, i) => loop(`n${i}`, s, true));
    await dom.mount(React.createElement(LoopResults, { job: { ...job(noBass), id: 'third' }, deps }));
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download all 2 loops');
    await dom.unmountAll();
  });
});

test('round 2: chip counts show only when they differ between parts', async () => {
  const { LoopResults } = await loadLoopResults();
  const { deps } = counters();
  await withDom(async (dom) => {
    const even = ['drums', 'bass'].map((s, i) => loop(`e${i}`, s, true));
    await dom.mount(React.createElement(LoopResults, { job: job(even), deps }));
    assert.equal(dom.findAll('.lp-chip-n').length, 0);
    await dom.unmountAll();
    const uneven = ['drums', 'drums', 'bass'].map((s, i) => loop(`u${i}`, s, true));
    await dom.mount(React.createElement(LoopResults, { job: job(uneven), deps }));
    assert.deepEqual(dom.findAll('.lp-chip-n').map((n) => n.textContent), ['2', '1']);
    await dom.unmountAll();
  });
});

test('round 3: the drag sentence shows only while a loop row is on screen (hidden on touch by CSS); an unmade song warns of the wait', async () => {
  const { LoopResults } = await loadLoopResults();
  const { deps } = counters();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job([loop('a', 'drums', false)]), deps }));
    assert.equal(dom.find('.lp-drag-hint'), null, 'unmade song: no loop rows, no drag sentence');
    assert.equal(dom.find('[data-testid="cut-explainer"]').textContent, '24-bit WAV, bar-length loops. Takes about a minute the first time.');
    assert.doesNotMatch(dom.find('[data-testid="loop-results"]').textContent, /will appear here/);
    await dom.unmountAll();
    await dom.mount(React.createElement(LoopResults, { job: job([loop('b', 'drums', true), loop('c', 'bass', true)]), deps }));
    assert.equal(dom.find('.lp-drag-hint').textContent.trim(), 'Drag any loop into your DAW.');
    assert.doesNotMatch(dom.find('[data-testid="cut-explainer"]').textContent, /about a minute/, 'a ready song has no wait');
    await dom.act(() => dom.find('[data-testid="lp-allnone"]').click());
    assert.equal(dom.findAll('[data-testid="loop-card"]').length, 0);
    assert.equal(dom.find('.lp-drag-hint'), null, 'parts cleared: no loop on screen, no drag sentence');
    await dom.unmountAll();
  });
  const css = readFileSync(join(WEB, 'src/styles/loops-page.css'), 'utf8');
  assert.match(css, /@media \(hover: none\), \(pointer: coarse\) \{\s*\.lp-drag-hint \{ display: none; \}/);
});

// ═══ Round 4 (code review): the "all" sentinel, unmount, double press, bad storage ═══

test('round 4 (Sonnet M4): every part is remembered as "all", so a two-part song never narrows a six-part one', async () => {
  const { LoopResults, initialParts, ALL_PARTS } = await loadLoopResults();
  assert.equal(ALL_PARTS, 'all');
  const six = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
  assert.deepEqual(initialParts('all', six), six);
  let stored = null;
  const saved = [];
  const deps = { ...counters().deps, loadParts: () => stored, saveParts: (p) => { saved.push(p); stored = p; } };
  const two = ['drums', 'bass'].map((s, i) => loop(`t${i}`, s, true));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(two), deps }));
    await dom.act(() => dom.find('[data-testid="lp-allnone"]').click()); // Clear
    await dom.act(() => dom.find('[data-testid="lp-allnone"]').click()); // Select all
    assert.equal(saved.at(-1), 'all', 'Select all saves the word, not ["drums","bass"]');
    const bass = dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === 'bass');
    await dom.act(() => bass.click());
    assert.deepEqual([...saved.at(-1)], ['drums']);
    await dom.act(() => bass.click());
    assert.equal(saved.at(-1), 'all', 'toggling back to every part saves "all" too');
    await dom.unmountAll();
    const all6 = six.map((s, i) => loop(`s${i}`, s, true));
    await dom.mount(React.createElement(LoopResults, { job: { ...job(all6), id: 'six' }, deps }));
    assert.equal(dom.find('[data-testid="zip-loops"]').textContent, 'Download all 6 loops');
  });
});

test('round 4 (M5): the default loadParts reads "all", a list, and survives bad JSON or a non-array', async () => {
  const { defaultDeps, PARTS_STORAGE_KEY } = await loadLoopResults();
  const store = new Map();
  const prev = globalThis.window;
  globalThis.window = { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) } };
  try {
    assert.equal(defaultDeps.loadParts(), null, 'nothing stored');
    store.set(PARTS_STORAGE_KEY, '{not json');
    assert.equal(defaultDeps.loadParts(), null, 'bad JSON is ignored, not thrown');
    store.set(PARTS_STORAGE_KEY, '{"a":1}');
    assert.equal(defaultDeps.loadParts(), null, 'a non-array is ignored');
    store.set(PARTS_STORAGE_KEY, '["drums",3,"bass"]');
    assert.deepEqual(defaultDeps.loadParts(), ['drums', 'bass'], 'non-strings dropped');
    defaultDeps.saveParts('all');
    assert.equal(store.get(PARTS_STORAGE_KEY), '"all"');
    assert.equal(defaultDeps.loadParts(), 'all');
  } finally {
    globalThis.window = prev;
  }
});

test('round 4 (M5): a second press while the ZIP is being prepared builds no second ZIP', async () => {
  const { LoopResults } = await loadLoopResults();
  let release;
  let zips = 0;
  const deps = { ...counters().deps, zip: () => { zips += 1; return new Promise((r) => { release = r; }); } };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job([loop('a', 'drums', true), loop('b', 'bass', true)]), deps }));
    const btn = dom.find('[data-testid="zip-loops"]');
    await dom.act(() => btn.click());
    assert.equal(btn.getAttribute('aria-disabled'), 'true', 'preparing: aria-disabled, not disabled');
    await dom.act(() => btn.click());
    await dom.act(() => btn.click());
    assert.equal(zips, 1, 'the guard is the only thing stopping a second ZIP (the button is not disabled)');
    await dom.act(async () => release());
    assert.equal(btn.textContent, 'Download again');
  });
});

test('round 4 (M3): leaving a song while its loops are being made reports making=false', async () => {
  const { LoopResults } = await loadLoopResults();
  const told = [];
  const deps = { ...counters().deps, refresh: async () => null };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job([loop('a', 'drums', false)]), deps, onMakingChange: (on) => told.push(on) }));
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click());
    assert.equal(told.at(-1), true);
    await dom.unmountAll();
    assert.equal(told.at(-1), false, 'unmount says the song is no longer making');
  });
});

test('round 4 (Sonnet M1): each card gets its title, in song order, counted over the whole part', async () => {
  const { LoopResults } = await loadLoopResults();
  const rows = [
    { ...loop('c', 'drums', true), start_sec: 16, section_label: 'verse' },
    { ...loop('a', 'drums', false), start_sec: 0, section_label: 'verse' },
    { ...loop('b', 'drums', true), start_sec: 8, section_label: 'chorus' },
  ];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(rows), deps: counters().deps }));
    // the stub's loopTitles tags each row with its index in the part's start order
    assert.deepEqual(dom.findAll('[data-testid="loop-card"]').map((c) => c.getAttribute('data-title')), ['chorus#1', 'verse#2']);
  });
});

test('round 4 (Sonnet M5): Download is offered, and the pressed ZIP starts, once the CHOSEN loops are cut, while the rest is still cut', async () => {
  const { LoopResults, primaryState } = await loadLoopResults();
  const c = (cut) => ({ cut_at: cut ? 'x' : null });
  assert.deepEqual(primaryState([c(true)], [c(true), c(false)], true), { kind: 'get', count: 1, ready: true });
  assert.equal(primaryState([c(false)], [c(true), c(false)], true).kind, 'making');
  const zipped = [];
  const before = [loop('a', 'drums', false), loop('b', 'bass', false)];
  let reply = [{ ...before[0], cut_at: 'x', signed_url: 'https://s/a' }, before[1]];
  const deps = { ...counters().deps, loadParts: () => ['drums'], refresh: async () => reply, zip: async (rows) => zipped.push(rows.map((r) => r.id)) };
  const told = [];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps, onMakingChange: (on) => told.push(on) }));
    const btn = dom.find('[data-testid="cut-loops"]');
    await dom.act(() => btn.click());
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [['a']], 'the drum loop downloads although bass is still being cut');
    assert.equal(dom.find('[data-testid="zip-loops"]'), btn, 'same button, now zip-loops');
    assert.equal(btn.textContent, 'Download again');
    assert.equal(told.at(-1), true, 'the song is still making (the row says so)');
    reply = reply.map((l) => ({ ...l, cut_at: 'x', signed_url: `https://s/${l.id}` }));
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.equal(told.at(-1), false, 'making ends when the whole song is cut');
    assert.deepEqual(zipped, [['a']], 'no second download by itself');
  });
});

// ═══ Round 5 (code review R2: Fable M1, Sonnet M2): a chip tap while making never starts or redirects the ZIP ═══

async function makeThree() {
  const { LoopResults } = await loadLoopResults();
  const zipped = [];
  const before = [loop('d', 'drums', false), loop('b', 'bass', false), loop('k', 'keys', false)];
  const cutRow = (l) => ({ ...l, cut_at: 'x', signed_url: `https://s/${l.id}` });
  const state = { reply: before };
  const deps = { ...counters().deps, refresh: async () => state.reply, zip: async (rows) => zipped.push(rows.map((r) => r.id).sort()) };
  return { LoopResults, zipped, before, cutRow, state, deps };
}
const chip = (dom, stem) => dom.findAll('[data-testid="lp-chip"]').find((c) => c.getAttribute('data-stem') === stem);

test('round 5 (M1a): untick a part while making: no ZIP starts by itself; the pressed set still downloads at the end', async () => {
  const { LoopResults, zipped, before, cutRow, state, deps } = await makeThree();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    const btn = dom.find('[data-testid="cut-loops"]');
    assert.equal(btn.textContent, 'Download all 3 loops');
    await dom.act(() => btn.click());
    state.reply = [cutRow(before[0]), cutRow(before[1]), before[2]]; // drums and bass cut, keys still cutting
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [], 'nothing yet: the pressed set (all 3) is not all cut');
    await dom.act(() => chip(dom, 'keys').click()); // untick Keys
    await dom.act(async () => {});
    assert.deepEqual(zipped, [], 'a chip tap does not start a download');
    assert.equal(btn.textContent, 'Download 2 loops', 'the label follows the current choice, for the next press');
    state.reply = before.map(cutRow);
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [['b', 'd', 'k']], 'when the cut ends the pressed set downloads, once');
    assert.doesNotMatch(dom.find('[data-testid="lp-results-announce"]').textContent, /ready/);
  });
});

test('round 5 (M1b): Clear, re-pick, then re-tick while making: when the cut ends the ZIP of the PRESSED set downloads', async () => {
  const { LoopResults, zipped, before, cutRow, state, deps } = await makeThree();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click());
    state.reply = [cutRow(before[0]), before[1], before[2]]; // only drums cut
    await dom.advance(2600);
    await dom.act(async () => {});
    await dom.act(() => dom.find('[data-testid="lp-allnone"]').click()); // Clear
    await dom.act(() => chip(dom, 'drums').click()); // re-pick drums: all of THAT is cut
    await dom.act(async () => {});
    assert.deepEqual(zipped, [], 'picking an already-cut part does not start a download');
    await dom.act(() => chip(dom, 'bass').click());
    await dom.act(() => chip(dom, 'keys').click()); // re-tick: back to all 3
    state.reply = before.map(cutRow);
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [['b', 'd', 'k']], 'the 3 that were pressed for download by themselves');
    const btn = dom.find('[data-testid="zip-loops"]');
    assert.equal(btn.textContent, 'Download again');
    assert.match(dom.find('[data-testid="lp-results-announce"]').textContent, /^3 loops downloading\.$/);
  });
});

test('round 5 (M1): a choice narrowed to a set that is NOT all cut does not redirect the ZIP to it', async () => {
  const { LoopResults, zipped, before, cutRow, state, deps } = await makeThree();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps: { ...deps, loadParts: () => ['drums'] } }));
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click()); // pressed: drums only
    await dom.act(() => chip(dom, 'bass').click()); // now drums + bass
    state.reply = [cutRow(before[0]), before[1], before[2]];
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [['d']], 'the pressed drums download as soon as they are cut, whatever the chips say now');
    state.reply = before.map(cutRow);
    await dom.advance(2600);
    await dom.act(async () => {});
    assert.deepEqual(zipped, [['d']], 'and nothing else downloads by itself');
    assert.match(dom.find('[data-testid="lp-results-announce"]').textContent, /^1 drum loop downloading\.$/, 'no "ready" after "downloading" (m1)');
  });
});

test('round 4 (design minor): "48 loops downloading" becomes "ZIP of 48 loops started" after about 8 s, and a new ZIP starts the clock again', async () => {
  const mod = await loadLoopResults();
  const { LoopResults, DOWNLOAD_SETTLED_MS, startedLine } = mod;
  assert.equal(DOWNLOAD_SETTLED_MS, 8000);
  assert.equal(startedLine('all 48 loops'), 'ZIP of 48 loops started');
  assert.equal(startedLine('8 drum loops'), 'ZIP of 8 drum loops started');
  const zipped = [];
  const deps = { requestCut: async () => {}, refresh: async () => {}, zip: async (rows) => zipped.push(rows.length) };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job([loop('a', 'drums', true), loop('b', 'bass', true)]), deps }));
    const btn = dom.find('[data-testid="zip-loops"]');
    await dom.act(() => btn.click());
    await dom.act(async () => {});
    const line = () => dom.find('[data-testid="lp-downloaded"]').textContent.trim();
    assert.equal(line(), '2 loops downloading');
    await dom.advance(DOWNLOAD_SETTLED_MS - 100);
    assert.equal(line(), '2 loops downloading', 'not before the 8 s');
    await dom.advance(200);
    assert.equal(line(), 'ZIP of 2 loops started');
    assert.equal(dom.find('[data-testid="lp-results-announce"]').textContent, '2 loops downloading.', 'the live region is not re-announced');
    await dom.act(() => dom.find('[data-testid="zip-loops"]').click());
    await dom.act(async () => {});
    assert.equal(zipped.length, 2);
    assert.equal(line(), '2 loops downloading', '"Download again" starts the clock again');
    await dom.advance(DOWNLOAD_SETTLED_MS + 100);
    assert.equal(line(), 'ZIP of 2 loops started');
    await dom.unmountAll();
  });
});

test('round 4 (M3, real component): unmounting while making reports making=false, so the page row stops saying "Making loops…"', async () => {
  const { LoopResults } = await loadLoopResults();
  const said = [];
  const deps = { requestCut: async () => {}, refresh: async () => {}, zip: async () => {} };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job([loop('a', 'drums', false)]), deps, onMakingChange: (on) => said.push(on) }));
    await dom.act(() => dom.find('[data-testid="cut-loops"]').click());
    assert.equal(said.at(-1), true, 'making was reported');
    await dom.unmountAll();
    assert.equal(said.at(-1), false, 'leaving the song while it makes reports making=false');
  });
});

// A request can end with loops still uncut (missing song file, a loop too short, a failed cut). The
// button used to stay on "Making loops… 0 of N" until the ten-minute deadline.
const endingDeps = (rowsAt, statusAt) => {
  const calls = { refresh: 0, status: 0, zip: [], cut: 0 };
  return {
    calls,
    deps: {
      requestCut: async () => { calls.cut += 1; },
      refresh: async () => rowsAt(++calls.refresh),
      readRequest: async () => statusAt(++calls.status, calls),
      zip: async (rows) => { calls.zip.push(rows.map((r) => r.id)); },
    },
  };
};

for (const status of ['done', 'failed']) {
  test(`a request that is ${status} with no loop made stops within a few reads, says so, and can be pressed again`, async () => {
    const { LoopResults } = await loadLoopResults({ pollMs: 100 });
    const before = [loop('a', 'drums', false), loop('b', 'bass', false)];
    // null on open: nothing to resume
    const { calls, deps } = endingDeps(() => before, (n) => (n === 1 ? null : status));
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
      await dom.act(() => cutBtn(dom).click());
      await dom.advance(130);
      assert.match(cutBtn(dom).textContent, /Making loops…/, 'one more read follows before giving up');
      await dom.advance(130);
      assert.equal(dom.find('[data-testid="cut-error"]').textContent, 'We could not make these loops. Try again.');
      assert.equal(cutBtn(dom).textContent, 'Download all 2 loops');
      assert.deepEqual(calls.zip, [], 'no empty ZIP');
      const at = calls.refresh;
      await dom.advance(130);
      assert.equal(calls.refresh, at, 'polling stopped');
      await dom.act(() => cutBtn(dom).click());
      assert.equal(calls.cut, 2);
      assert.ok(!dom.find('[data-testid="cut-error"]'));
      await dom.unmountAll();
    });
  });
}

test('a request that ends with some loops missing downloads the ones that exist and counts the rest', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false), loop('b', 'bass', false), loop('c', 'keys', false)];
  const partly = [loop('a', 'drums', true), loop('b', 'bass', true), before[2]];
  const { calls, deps } = endingDeps(() => partly, (n) => (n === 1 ? null : 'done'));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    for (let i = 0; i < 3; i++) await dom.advance(130);
    assert.deepEqual(calls.zip, [['a', 'b']]);
    assert.equal(dom.find('[data-testid="cut-error"]').textContent, 'We could not make 1 of the 3 loops. Try again to get the rest.');
    await dom.unmountAll();
  });
});

test('the last loops landing between the two reads still finish as normal', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false)];
  const { calls, deps } = endingDeps((n) => (n === 1 ? before : [loop('a', 'drums', true)]), (n) => (n === 1 ? null : 'done'));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    await dom.advance(130);
    await dom.advance(130);
    assert.ok(!dom.find('[data-testid="cut-error"]'));
    assert.deepEqual(calls.zip, [['a']]);
    await dom.unmountAll();
  });
});

test('a slow request that is still running keeps making, and a failed status read does not end it', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false)];
  const { calls, deps } = endingDeps(() => before, (n) => {
    if (n === 1) return null;
    if (n === 3) throw new Error('network');
    return n % 2 ? 'queued' : 'running';
  });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    for (let i = 0; i < 5; i++) await dom.advance(130);
    assert.equal(calls.refresh, 5, 'the poll goes on after the failed read');
    assert.match(cutBtn(dom).textContent, /Making loops…/);
    assert.ok(!dom.find('[data-testid="cut-error"]'));
    await dom.unmountAll();
  });
});

test('the pressed part is downloaded early; missing loops of other parts raise no error', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false), loop('b', 'bass', false)];
  const { calls, deps } = endingDeps(() => [loop('a', 'drums', true), before[1]], (n) => (n === 1 ? null : 'done'));
  deps.loadParts = () => ['drums'];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    for (let i = 0; i < 4; i++) await dom.advance(130);
    assert.deepEqual(calls.zip, [['a']]);
    assert.ok(!dom.find('[data-testid="cut-error"]'));
    const at = calls.refresh;
    await dom.advance(130);
    assert.equal(calls.refresh, at, 'polling stopped');
    await dom.unmountAll();
  });
});

test('"Try again" on a slow connection is not ended by the status of the earlier request', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false)];
  let accept;
  let accepted = false;
  // The earlier request stays the latest one until the server has taken the new one.
  const { calls, deps } = endingDeps((n) => (n < 5 ? before : [loop('a', 'drums', true)]), () => (accepted ? 'running' : 'done'));
  deps.requestCut = () => new Promise((r) => { accept = () => { accepted = true; r(); }; });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    for (let i = 0; i < 3; i++) await dom.advance(130);
    assert.ok(!dom.find('[data-testid="cut-error"]'), 'the new request has not been taken yet');
    assert.match(cutBtn(dom).textContent, /Making loops…/);
    await dom.act(async () => accept());
    for (let i = 0; i < 2; i++) await dom.advance(130);
    assert.deepEqual(calls.zip, [['a']]);
    await dom.unmountAll();
  });
});

test('while loops are arriving the request status is not read', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const ids = ['a', 'b', 'c'];
  const before = ids.map((id) => loop(id, 'drums', false));
  const { calls, deps } = endingDeps((n) => ids.map((id, i) => loop(id, 'drums', i < n)), () => null);
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    for (let i = 0; i < 3; i++) await dom.advance(130);
    assert.equal(calls.status, 1, 'only the read on open');
    assert.deepEqual(calls.zip, [ids]);
    await dom.unmountAll();
  });
});

test('a loop that arrives after an ended status starts the count again', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false), loop('b', 'drums', false)];
  const one = [loop('a', 'drums', true), before[1]];
  const { deps } = endingDeps((n) => (n === 1 ? before : one), (n) => (n === 1 ? null : n === 2 ? 'done' : 'running'));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(() => cutBtn(dom).click());
    for (let i = 0; i < 4; i++) await dom.advance(130);
    assert.ok(!dom.find('[data-testid="cut-error"]'));
    assert.match(cutBtn(dom).textContent, /^Making loops… 1 of 2$/);
    await dom.unmountAll();
  });
});

test('after the ten-minute limit, the next press does not remember that the earlier request was over', async () => {
  const { LoopResults, CUT_POLL_MAX_MS } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', false)];
  const { calls, deps } = endingDeps(() => before, (n) => (n === 1 ? null : n === 2 ? 'done' : 'running'));
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
      await dom.act(() => cutBtn(dom).click());
      const read = deps.readRequest;
      // the deadline passes while the status is being read
      deps.readRequest = async (id) => { const s = await read(id); skew = CUT_POLL_MAX_MS + 1000; return s; };
      await dom.advance(130);
      assert.match(dom.find('[data-testid="cut-error"]').textContent, /longer than usual/);
      deps.readRequest = read;
      await dom.act(() => cutBtn(dom).click());
      await dom.advance(130);
      assert.match(cutBtn(dom).textContent, /Making loops…/);
      assert.equal(calls.status, 3, 'the new request is asked about');
      await dom.unmountAll();
    });
  } finally {
    Date.now = realNow;
  }
});

test('a resumed cut that ends unfinished says so and downloads nothing; choosing other parts clears the message', async () => {
  const { LoopResults } = await loadLoopResults({ pollMs: 100 });
  const before = [loop('a', 'drums', true), loop('b', 'bass', false)];
  const { calls, deps } = endingDeps(() => before, (n) => (n === 1 ? 'running' : 'failed'));
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopResults, { job: job(before), deps }));
    await dom.act(async () => {});
    for (let i = 0; i < 2; i++) await dom.advance(130);
    assert.equal(dom.find('[data-testid="cut-error"]').textContent, 'We could not make 1 of the 2 loops. Try again to get the rest.');
    assert.deepEqual(calls.zip, []);
    await dom.act(() => dom.find('button[aria-pressed]').click());
    assert.ok(!dom.find('[data-testid="cut-error"]'));
    await dom.unmountAll();
  });
});

// ── phone QA 12-24, P2 and P5 ────────────────────────────────────────────────

test('P2: signed out, Download offers Sign in instead of a "Try again" that cannot work; a missing song still says try again', async () => {
  const { LoopResults, defaultDeps, SIGNED_OUT_CUT } = await loadLoopResults();
  const loops = [loop('a', 'drums', false)];
  const real = globalThis.fetch;
  // [answer to the cut, answer to "who am I", offered Sign in?]
  for (const [cut, me, signIn] of [[404, 401, true], [404, 200, false], [404, 'fail', false], [404, 500, false], [500, 401, false]]) {
    const asked = [];
    await withDom(async (dom) => {
      globalThis.fetch = async (url, init) => {
        asked.push(`${init?.method ?? 'GET'} ${url}`);
        const status = url === '/api/auth/me' ? me : cut;
        if (status === 'fail') throw new TypeError('offline');
        return new Response('{}', { status });
      };
      try {
        const deps = { requestCut: defaultDeps.requestCut, refresh: async () => {}, zip: async () => {} };
        await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
        await dom.act(() => dom.find('[data-testid="cut-loops"]').click());
        await dom.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
        const error = dom.find('[data-testid="cut-error"]');
        const link = error.querySelector('a');
        const at = `cut ${cut}, session ${me}`;
        if (signIn) {
          assert.equal(error.textContent, `${SIGNED_OUT_CUT} Sign in`, at);
          assert.equal(link.getAttribute('href'), `/login?return_to=${encodeURIComponent(`/loops?job=${job(loops).id}`)}`, at);
        } else {
          assert.equal(error.textContent, 'We could not start making your loops. Try again.', at);
          assert.equal(link, null, at);
        }
        assert.equal(asked.filter((a) => a.endsWith('/api/auth/me')).length, cut === 404 ? 1 : 0, at);
      } finally {
        globalThis.fetch = real;
        await dom.unmountAll();
      }
    });
  }
});

test('P5: "ready to save" is not said any more once other parts are chosen', async () => {
  const { LoopResults } = await loadLoopResults();
  const loops = [loop('a', 'drums', true), loop('b', 'bass', true)];
  await withDom(async (dom) => {
    const deps = { requestCut: async () => {}, refresh: async () => {}, zip: async () => () => {} };
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    const said = () => dom.find('[data-testid="lp-results-announce"]').textContent;
    const press = async () => {
      await dom.act(() => dom.find('[data-testid="zip-loops"]').click());
      await dom.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    };
    await press();
    assert.match(said(), /ready to save/);
    await dom.act(() => dom.find('button[aria-pressed]').click());
    assert.equal(said(), '', 'other parts');
    await dom.unmountAll();
  });
});

test('P5: a ZIP that fails takes the line of the earlier download away', async () => {
  const { LoopResults } = await loadLoopResults();
  const loops = [loop('a', 'drums', true), loop('b', 'bass', true)];
  await withDom(async (dom) => {
    let fail = false;
    const deps = { requestCut: async () => {}, refresh: async () => {}, zip: async () => { if (fail) throw new Error('no signal'); } };
    await dom.mount(React.createElement(LoopResults, { job: job(loops), deps }));
    const said = () => dom.find('[data-testid="lp-results-announce"]').textContent;
    const press = async () => {
      await dom.act(() => dom.find('[data-testid="zip-loops"]').click());
      await dom.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    };
    await press();
    assert.notEqual(said(), '', 'the first download is said');
    fail = true;
    await press();
    assert.ok(dom.find('[data-testid="zip-error"]'));
    assert.equal(said(), '', 'nothing stale is said beside the error');
    await dom.unmountAll();
  });
});
