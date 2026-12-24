/**
 * Loop-pack ZIP failure handling (issue #676).
 *
 * - lib/zipLoops.ts throws on a non-ok loop fetch, so an error body is never zipped as a .wav,
 *   and sanitises the title used for the download filename.
 * - LoopResults.onZip shows a role=alert message when the zip fails, clears it on the next
 *   click, and re-enables the button.
 * The last test uses NO injected deps: the default seam (real downloadLoopPack) runs.
 */
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import JSZip from 'jszip';
import { withDom } from './helpers/dom.mjs';
import { downloadLoopPack, loopZipFilename, safeZipName, MAX_ZIP_NAME_BYTES } from '../src/lib/zipLoops.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Stub fetch / URL.createObjectURL / document.createElement('a'); returns what happened. */
function stubBrowser(responder) {
  const seen = { fetched: [], blobs: [], clicks: [], downloads: [] };
  const saved = {
    fetch: globalThis.fetch,
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
    doc: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  };
  globalThis.fetch = async (url) => {
    seen.fetched.push(url);
    return responder(url);
  };
  URL.createObjectURL = (b) => {
    seen.blobs.push(b);
    return 'blob:x';
  };
  URL.revokeObjectURL = () => {};
  if (!globalThis.document) {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement: () => {
          const a = {
            click() {
              seen.clicks.push(1);
              seen.downloads.push(a.download);
            },
            remove() {},
          };
          return a;
        },
        body: { appendChild() {} },
      },
    });
    seen.ownDoc = true;
  }
  seen.restore = () => {
    globalThis.fetch = saved.fetch;
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
    if (seen.ownDoc) delete globalThis.document;
  };
  return seen;
}

// jszip under node cannot read a node Blob (it can in a browser), so the fake body is bytes.
const okResp = (body) => ({ ok: true, status: 200, blob: async () => new TextEncoder().encode(body) });
const loops = [
  { signed_url: 'https://s/a', filename: 'a.wav' },
  { signed_url: 'https://s/b', filename: 'b.wav' },
  { signed_url: null, filename: 'skipped.wav' },
];

test('ok path: every signed loop is zipped under its filename and the download fires', async () => {
  const seen = stubBrowser((u) => okResp(`wav:${u}`));
  try {
    await downloadLoopPack(loops, 'My Song');
    assert.deepEqual(seen.fetched.sort(), ['https://s/a', 'https://s/b']);
    assert.equal(seen.clicks.length, 1);
    assert.deepEqual(seen.downloads, ['My Song-loops.zip']);
    const z = await JSZip.loadAsync(await seen.blobs[0].arrayBuffer());
    assert.deepEqual(Object.keys(z.files).sort(), ['a.wav', 'b.wav']);
    assert.equal(await z.file('a.wav').async('string'), 'wav:https://s/a');
  } finally {
    seen.restore();
  }
});

for (const status of [403, 404, 500]) {
  test(`non-ok fetch (${status}) rejects and nothing is zipped or downloaded`, async () => {
    const seen = stubBrowser((u) =>
      u.endsWith('/b') ? new Response('<Error>Expired</Error>', { status }) : okResp('wav'),
    );
    try {
      await assert.rejects(downloadLoopPack(loops, 'S'), new RegExp(`loop fetch failed: ${status}`));
      assert.equal(seen.blobs.length, 0, 'no zip blob was built');
      assert.equal(seen.clicks.length, 0, 'no download was triggered');
    } finally {
      seen.restore();
    }
  });
}

test('a rejected fetch (offline) rejects and nothing is downloaded', async () => {
  const seen = stubBrowser(() => {
    throw new TypeError('network');
  });
  try {
    await assert.rejects(downloadLoopPack(loops, 'S'), /network/);
    assert.equal(seen.clicks.length, 0);
  } finally {
    seen.restore();
  }
});

test('safeZipName strips path, reserved and control characters', () => {
  assert.equal(safeZipName('AC/DC'), 'ACDC');
  assert.equal(safeZipName('a\\b'), 'ab');
  assert.equal(safeZipName('a:b*c?d"e<f>g|h'), 'abcdefgh');
  assert.equal(safeZipName('a\u0000b\u001fc\u007fd\ne'), 'abcde');
  assert.equal(safeZipName('  Hello World  '), 'Hello World');
  assert.equal(safeZipName('Plain'), 'Plain');
  assert.equal(safeZipName('é 歌'), 'é 歌');
});

test('safeZipName falls back to "loops" when nothing is left', () => {
  assert.equal(safeZipName(''), 'loops');
  assert.equal(safeZipName('///'), 'loops');
  assert.equal(safeZipName('  '), 'loops');
  assert.equal(safeZipName(undefined), 'loops');
  assert.equal(safeZipName(null), 'loops');
});

test('the download filename uses the sanitised title', async () => {
  const seen = stubBrowser(() => okResp('w'));
  try {
    await downloadLoopPack(loops, 'a/b:c');
    assert.deepEqual(seen.downloads, ['abc-loops.zip']);
    seen.downloads.length = 0;
    await downloadLoopPack(loops, '//');
    assert.deepEqual(seen.downloads, ['loops.zip'], 'no doubled "loops-loops.zip" fallback (#812)');
    seen.downloads.length = 0;
    await downloadLoopPack(loops, 'nul.mp3');
    assert.deepEqual(seen.downloads, ['_nul-loops.zip'], 'an upload\'s file ending is not part of the name (29C phone test 2)');
    seen.downloads.length = 0;
    await downloadLoopPack(loops, 'Fast Car.mp3');
    assert.deepEqual(seen.downloads, ['Fast Car-loops.zip']);
    seen.downloads.length = 0;
    await downloadLoopPack(loops, 'Live Set.MOV');
    assert.deepEqual(seen.downloads, ['Live Set-loops.zip']);
    seen.downloads.length = 0;
    await downloadLoopPack(loops, 'Mr. Brightside');
    assert.deepEqual(seen.downloads, ['Mr. Brightside-loops.zip'], 'a dot that is not a file ending stays');
  } finally {
    seen.restore();
  }
});

// ---- #812: Windows-safe filenames (property-style tables) ----
const RESERVED = ['CON', 'PRN', 'AUX', 'NUL', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`COM${n}`, `LPT${n}`])];
const caseVariants = (w) => [w, w.toLowerCase(), w[0] + w.slice(1).toLowerCase()];
const utf8Len = (s) => new TextEncoder().encode(s).length;
// What Windows refuses as a file name (the part before the first dot, trailing spaces ignored).
const isWindowsReserved = (name) => /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\..*)?$/i.test(name);

test('#812 reserved device names, any case, bare or with an extension, get a "_" prefix', () => {
  for (const w of RESERVED) {
    for (const v of caseVariants(w)) {
      for (const [title, want] of [
        [v, `_${v}`],
        [`${v}.mp3`, `_${v}.mp3`],
        [`${v}.tar.gz`, `_${v}.tar.gz`],
        [`${v} .txt`, `_${v} .txt`],
        [`  ${v}...  `, `_${v}`],
      ]) {
        assert.equal(safeZipName(title), want, `safeZipName(${JSON.stringify(title)})`);
        assert.equal(loopZipFilename(title), `${want}-loops.zip`, `loopZipFilename(${JSON.stringify(title)})`);
        assert.ok(!isWindowsReserved(safeZipName(title)));
        assert.ok(!isWindowsReserved(loopZipFilename(title)));
      }
    }
  }
  for (const t of ['COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³', 'lpt³.wav', 'COM².mp3', 'lpt².x', 'COM0', 'LPT0.x', 'CONIN$', 'conout$.txt', 'Conin$ .x']) {
    assert.equal(safeZipName(t), `_${t}`, t);
    assert.equal(loopZipFilename(t), `_${t}-loops.zip`, t);
  }
  for (const t of ['COM⁴', 'LPT²²', 'CONIN', 'CONOUT$x', 'CON$']) assert.equal(safeZipName(t), t, t);
});

test('#812 near-misses of reserved names are left alone', () => {
  for (const t of ['CONSOLE', 'CON-1', 'NULL', 'AUXX.mp3', 'COM10', 'LPT', 'COM', 'xCON', 'Nul Points', 'PRN_', 'Aux Cord']) {
    assert.equal(safeZipName(t), t, t);
    assert.equal(loopZipFilename(t), `${t}-loops.zip`, t);
  }
});

test('#812 trailing dots and spaces are stripped, inner ones kept', () => {
  for (const [title, want] of [
    ['Song.', 'Song'],
    ['Song...', 'Song'],
    ['Song . . ', 'Song'],
    ['Song .', 'Song'],
    ['Mr. Brightside', 'Mr. Brightside'],
    ['v1.2 mix', 'v1.2 mix'],
    ['.hidden', '.hidden'],
    ['a/.', 'a'],
  ]) {
    assert.equal(safeZipName(title), want, JSON.stringify(title));
    assert.equal(loopZipFilename(title), `${want}-loops.zip`, JSON.stringify(title));
  }
});

test('#812 empty / all-unsafe titles give "loops.zip", never "loops-loops.zip"', () => {
  for (const t of ['', '   ', '///', '...', ' . . ', ':*?"<>|', '\u0000\u001f', '\\.', undefined, null]) {
    assert.equal(loopZipFilename(t), 'loops.zip', JSON.stringify(t));
    assert.equal(safeZipName(t), 'loops', JSON.stringify(t));
  }
  assert.equal(loopZipFilename('loops'), 'loops-loops.zip', 'a real title "loops" is still the title');
});

test('#812 unicode titles are kept as-is', () => {
  for (const t of ['é 歌', 'Sigur Rós – Hoppípolla', 'Мой трек', 'ダンス 🎸', 'שיר', 'ü̈ber']) {
    assert.equal(safeZipName(t), t, t);
    assert.equal(loopZipFilename(t), `${t}-loops.zip`, t);
  }
});

test('#812 length cap: name within MAX_ZIP_NAME_BYTES UTF-8 bytes, whole code points, no trailing dot', () => {
  assert.equal(MAX_ZIP_NAME_BYTES, 200);
  const cases = [
    ['a'.repeat(200), 'a'.repeat(200)],
    ['a'.repeat(201), 'a'.repeat(200)],
    ['a'.repeat(199) + 'é', 'a'.repeat(199)],
    ['a'.repeat(198) + 'é', 'a'.repeat(198) + 'é'],
    ['a'.repeat(199) + '\u0080', 'a'.repeat(199)],
    ['a'.repeat(199) + '\u007e', 'a'.repeat(199) + '~'],
    // UTF-8 width boundaries at the 200-byte edge: U+07FF is 2 bytes, U+0800 3, U+FFFF 3, U+10000 4.
    ['a'.repeat(198) + '\u07ff', 'a'.repeat(198) + '\u07ff'],
    ['a'.repeat(198) + '\u0800', 'a'.repeat(198)],
    ['a'.repeat(197) + '\u0800', 'a'.repeat(197) + '\u0800'],
    ['a'.repeat(197) + '\uffff', 'a'.repeat(197) + '\uffff'],
    ['a'.repeat(197) + '\u{10000}', 'a'.repeat(197)],
    ['a'.repeat(196) + '\u{10000}', 'a'.repeat(196) + '\u{10000}'],
    // The "_" prefix re-cap cuts the last "x"; the space it exposes is stripped too.
    ['CON.' + 'x'.repeat(194) + ' x', '_CON.' + 'x'.repeat(194)],
    ['CON.' + 'x'.repeat(194) + '.x', '_CON.' + 'x'.repeat(194)],
    ['歌'.repeat(100), '歌'.repeat(66)],
    ['🎸'.repeat(60), '🎸'.repeat(50)],
    ['a'.repeat(199) + '.b', 'a'.repeat(199)],
    ['a'.repeat(150) + ' '.repeat(60) + 'z', 'a'.repeat(150)],
    ['CON' + ' '.repeat(197) + 'x', '_CON'],
    ['CON.' + 'x'.repeat(196), '_CON.' + 'x'.repeat(195)],
  ];
  for (const [title, want] of cases) {
    const got = safeZipName(title);
    assert.equal(got, want, `${title.length} chars`);
    assert.ok(utf8Len(got) <= MAX_ZIP_NAME_BYTES);
    assert.ok(!/[\uD800-\uDBFF]$/.test(got), 'no lone high surrogate');
    assert.ok(utf8Len(loopZipFilename(title)) <= 255);
  }
});

test('#812 property: for every generated title the filename is Windows-safe', () => {
  const parts = ['CON', 'nul', 'Com1', 'lpt9', '.', ' ', '..', 'a', 'é', '歌', '🎸', '/', ':', '\u0000', 'mp3', '.zip', '  '];
  let seed = 812;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
  for (let i = 0; i < 2000; i += 1) {
    let t = '';
    const len = rnd(8);
    for (let j = 0; j < len; j += 1) t += parts[rnd(parts.length)];
    if (rnd(10) === 0) t += 'x'.repeat(rnd(300));
    const name = loopZipFilename(t);
    assert.ok(name.endsWith('.zip'), name);
    assert.ok(!/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name), name);
    assert.ok(!isWindowsReserved(name), name);
    const base = name === 'loops.zip' ? '' : name.slice(0, -'-loops.zip'.length);
    assert.ok(!/[\s.]$/.test(base), `trailing dot/space: ${JSON.stringify(name)}`);
    assert.ok(!isWindowsReserved(base), `reserved base: ${JSON.stringify(name)}`);
    assert.ok(utf8Len(base) <= MAX_ZIP_NAME_BYTES);
    assert.notEqual(name, 'loops-loops.zip', JSON.stringify(t));
  }
});

/** The real LoopResults. realZip=true keeps the REAL zipLoops import (the default seam). */
async function loadLoopResults() {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const outDir = mkdtempSync(join(cache, 'zip-errors-'));
  const compile = (src) =>
    ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
  const cardFile = join(outDir, 'card.mjs');
  writeFileSync(
    cardFile,
    `import { jsx } from 'react/jsx-runtime'; export const LoopCard = () => jsx('div', {});
     export const sectionTitles = (rows) => rows.map((r) => r.section_label || 'Loop');`,
  );
  const zipFile = join(outDir, 'zipLoops.mjs');
  writeFileSync(zipFile, compile(readFileSync(join(WEB, 'src/lib/zipLoops.ts'), 'utf8')));
  const js = compile(readFileSync(join(WEB, 'src/components/LoopResults.tsx'), 'utf8'))
    .replace(/from ['"]@\/components\/LoopCard['"]/g, `from '${pathToFileURL(cardFile).href}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${pathToFileURL(join(WEB, 'src/lib/play/notation.ts')).href}'`)
    .replace(/from ['"]@\/lib\/zipLoops['"]/g, `from '${pathToFileURL(zipFile).href}'`)
    .replace(
      /from ['"]@\/lib\/loops\/availability['"]/g,
      `from '${pathToFileURL(join(WEB, 'src/lib/loops/availability.ts')).href}'`,
    );
  const out = join(outDir, 'LoopResults.mjs');
  writeFileSync(out, js);
  const mod = await import(pathToFileURL(out).href);
  return { mod, cleanup: () => rmSync(outDir, { recursive: true, force: true }) };
}

const cutLoop = (id) => ({
  id, stem: 'drums', section_label: 'verse', energy_class: 'mid', start_sec: 0, end_sec: 8,
  start_bar: 0, bar_count: 4, r2_key: `k/${id}`, filename: `${id}.wav`, created_at: 'now',
  cut_at: '2026-11-11T00:00:00.000Z', signed_url: `https://signed/${id}`,
});
const job = {
  id: '33333333-3333-4333-8333-333333333333', status: 'done', bpm: 120, musical_key: 'C major',
  title: 'A Song', created_at: 'now', updated_at: 'now', expires_at: 'later', loops: [cutLoop('a')],
};

test('onZip failure shows the alert, re-enables the button, and clears on the next click', async () => {
  const { mod, cleanup } = await loadLoopResults();
  try {
    let fail = true;
    let calls = 0;
    const deps = {
      requestCut: async () => {},
      refresh: async () => {},
      zip: async () => {
        calls += 1;
        if (fail) throw new Error('boom');
      },
    };
    await withDom(async (dom) => {
      await dom.mount(React.createElement(mod.LoopResults, { job, deps }));
      assert.ok(!dom.find('[data-testid="zip-error"]'), 'no message before any click');
      await dom.act(() => dom.find('[data-testid="zip-loops"]').click());
      const err = dom.find('[data-testid="zip-error"]');
      assert.ok(err, 'message shown');
      assert.equal(err.getAttribute('role'), 'alert');
      assert.equal(err.textContent, 'We could not build the ZIP. Try again.');
      const btn = dom.find('[data-testid="zip-loops"]');
      assert.equal(btn.getAttribute('aria-disabled'), null, 'button re-enabled');
      // 29C: the label counts the chosen loops.
      assert.equal(btn.textContent, 'Download 1 drum loop');

      fail = false;
      await dom.act(() => btn.click());
      assert.equal(calls, 2);
      assert.ok(!dom.find('[data-testid="zip-error"]'), 'cleared by the next click');
      await dom.unmountAll();
    });
  } finally {
    cleanup();
  }
});

test('default seam (no deps injected): a 403 loop fetch surfaces the message and zips nothing', async () => {
  const { mod, cleanup } = await loadLoopResults();
  const seen = stubBrowser(() => new Response('<Error>AccessDenied</Error>', { status: 403 }));
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(mod.LoopResults, { job }));
      await dom.act(() => dom.find('[data-testid="zip-loops"]').click());
      assert.deepEqual(seen.fetched, ['https://signed/a']);
      assert.equal(dom.find('[data-testid="zip-error"]')?.textContent, 'We could not build the ZIP. Try again.');
      assert.equal(seen.blobs.length, 0);
      await dom.unmountAll();
    });
  } finally {
    seen.restore();
    cleanup();
  }
});

test('default seam (no deps injected): an ok fetch downloads a zip and shows no message', async () => {
  const { mod, cleanup } = await loadLoopResults();
  const seen = stubBrowser(() => okResp('wav'));
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(mod.LoopResults, { job }));
      await dom.act(() => dom.find('[data-testid="zip-loops"]').click());
      for (let i = 0; i < 100 && !seen.blobs.length; i += 1) {
        await dom.act(() => new Promise((r) => setTimeout(r, 10)));
      }
      assert.equal(seen.blobs.length, 1);
      assert.ok(!dom.find('[data-testid="zip-error"]'));
      await dom.unmountAll();
    });
  } finally {
    seen.restore();
    cleanup();
  }
});
