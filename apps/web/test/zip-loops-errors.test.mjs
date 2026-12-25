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
import { downloadLoopPack, loopZipFilename, safeZipName, FETCHES_AT_ONCE, MAX_ZIP_NAME_BYTES, SAVE_URL_MS } from '../src/lib/zipLoops.ts';
import { zipFile } from '../src/lib/zip-store.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Stub fetch / URL.createObjectURL / document.createElement('a'); returns what happened. */
function stubBrowser(responder) {
  const seen = { fetched: [], blobs: [], clicks: [], downloads: [], revoked: [], later: [] };
  const saved = {
    fetch: globalThis.fetch,
    timeout: globalThis.setTimeout,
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
  URL.revokeObjectURL = (u) => seen.revoked.push(u);
  // The minute the file's address stays good is recorded, not waited for.
  globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 10_000 ? seen.later.push([fn, ms]) : saved.timeout(fn, ms, ...rest));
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
    globalThis.setTimeout = saved.timeout;
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
    if (seen.ownDoc) delete globalThis.document;
  };
  return seen;
}

const okResp = (body) => ({ ok: true, status: 200, blob: async () => new Blob([body]) });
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

test('the ZIP is a real one: another reader finds every byte, checksum and non-ASCII name', async () => {
  const bytes = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
  const files = { 'Sigur Rós_drums_1.wav': bytes(70_001, 3), 'ダンス_bass_2.wav': bytes(1, 9), 'empty.wav': bytes(0, 0) };
  const names = Object.keys(files);
  const seen = stubBrowser((u) => ({ ok: true, status: 200, blob: async () => new Blob([files[names[Number(u.slice(-1))]]]) }));
  try {
    await downloadLoopPack(names.map((filename, i) => ({ filename, signed_url: `https://s/${i}` })), 'S');
    const z = await JSZip.loadAsync(await seen.blobs[0].arrayBuffer(), { checkCRC32: true });
    assert.deepEqual(Object.keys(z.files), names, 'in the order of the loops');
    for (const n of names) assert.deepEqual(await z.file(n).async('uint8array'), files[n], n);
    assert.equal(seen.blobs[0].type, 'application/zip');
    const raw = new DataView(await seen.blobs[0].arrayBuffer());
    const cd = raw.getUint32(raw.byteLength - 6, true);
    assert.equal(raw.getUint16(6, true) & 0x0800, 0x0800, 'local header: names are UTF-8 (bit 11)');
    assert.equal(raw.getUint16(cd + 8, true) & 0x0800, 0x0800, 'directory: names are UTF-8 (bit 11)');
  } finally {
    seen.restore();
  }
});

test('files carry the local date and time they were zipped', async () => {
  const z = zipFile([{ name: new Uint8Array([97]), crc: 0, body: new Blob([]) }], new Date(2026, 11, 24, 13, 45, 30));
  const raw = new DataView(await z.arrayBuffer());
  const [time, date] = [raw.getUint16(10, true), raw.getUint16(12, true)];
  assert.deepEqual([(date >> 9) + 1980, (date >> 5) & 15, date & 31], [2026, 12, 24]);
  assert.deepEqual([time >> 11, (time >> 5) & 63, (time & 31) * 2], [13, 45, 30]);
});

test('past a limit of the ZIP format it throws; at the limit it does not', () => {
  // Stand-in sizes: Blob counts what it is given, so the claimed size is set on the entry only.
  const entry = (size, nameLength = 1) => ({ name: new Uint8Array(nameLength), crc: 0, body: Object.defineProperty(new Blob([]), 'size', { value: size }) });
  const tooBig = /too big for a ZIP/;
  assert.throws(() => zipFile([entry(2 ** 32)]), tooBig, 'one file');
  assert.doesNotThrow(() => zipFile([entry(2 ** 32 - 1 - 31)]), 'the directory starts at the last 32-bit offset');
  assert.throws(() => zipFile([entry(2 ** 32 - 31)]), tooBig, 'the directory starts past it');
  assert.throws(() => zipFile([entry(3e9), entry(3e9)]), tooBig, 'all files together');
  assert.doesNotThrow(() => zipFile([entry(0, 0xffff)]));
  assert.throws(() => zipFile([entry(0, 0x10000)]), tooBig, 'a name');
  const one = entry(0);
  assert.doesNotThrow(() => zipFile(new Array(0xffff).fill(one)));
  assert.throws(() => zipFile(new Array(0x10000).fill(one)), tooBig, 'the number of files');
});

test('a few loops at a time: never more than FETCHES_AT_ONCE fetches are open, and a failure starts no more', async () => {
  assert.equal(FETCHES_AT_ONCE, 4);
  const many = Array.from({ length: 20 }, (_, i) => ({ filename: `${i}.wav`, signed_url: `https://s/${i}` }));
  let open = 0;
  let most = 0;
  const seen = stubBrowser(async (u) => {
    most = Math.max(most, ++open);
    await new Promise((r) => setImmediate(r));
    open -= 1;
    return u === 'https://s/5' && seen.failing ? new Response('', { status: 403 }) : okResp('w');
  });
  try {
    await downloadLoopPack(many, 'S');
    assert.equal(seen.fetched.length, 20);
    assert.equal(most, 4);
    seen.failing = true;
    seen.fetched.length = 0;
    await assert.rejects(downloadLoopPack(many, 'S'), /403/);
    for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
    assert.ok(seen.fetched.length <= 12, `stopped early, asked for ${seen.fetched.length} of 20`);
  } finally {
    seen.restore();
  }
});

test('the saved file keeps its address for a minute (Safari reads it after the click has returned)', async () => {
  const seen = stubBrowser(() => okResp('w'));
  try {
    await downloadLoopPack(loops, 'S');
    assert.equal(seen.clicks.length, 1);
    assert.deepEqual(seen.revoked, [], 'not released with the click');
    assert.deepEqual(seen.later.map(([, ms]) => ms), [SAVE_URL_MS]);
    assert.equal(SAVE_URL_MS, 60_000);
    seen.later[0][0]();
    assert.deepEqual(seen.revoked, ['blob:x'], 'then released');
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
     export const loopTitles = (rows) => rows.map((r) => r.section_label || 'Loop');`,
  );
  const zipFile = join(outDir, 'zipLoops.mjs');
  writeFileSync(join(outDir, 'zip-store.mjs'), compile(readFileSync(join(WEB, 'src/lib/zip-store.ts'), 'utf8')));
  writeFileSync(zipFile, compile(readFileSync(join(WEB, 'src/lib/zipLoops.ts'), 'utf8')).replace("'./zip-store.ts'", "'./zip-store.mjs'"));
  const js = compile(readFileSync(join(WEB, 'src/components/LoopResults.tsx'), 'utf8'))
    .replace(/from ['"]@\/components\/LoopCard['"]/g, `from '${pathToFileURL(cardFile).href}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${pathToFileURL(join(WEB, 'src/lib/play/notation.ts')).href}'`)
    .replace(/from ['"]@\/lib\/zipLoops['"]/g, `from '${pathToFileURL(zipFile).href}'`)
    .replace(/from ['"]@\/lib\/job-poll['"]/g, `from '${pathToFileURL(join(WEB, 'src/lib/job-poll.ts')).href}'`)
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

test('phone: the ZIP waits for a tap on "Save ZIP", in the same button; "Download again" needs no second build', async () => {
  const { mod, cleanup } = await loadLoopResults();
  const seen = stubBrowser(() => okResp('wav'));
  try {
    await withDom(async (dom) => {
      dom.window.matchMedia = (q) => ({ matches: q === '(hover: none) and (pointer: coarse)', addEventListener() {}, removeEventListener() {} });
      const names = [];
      dom.window.HTMLAnchorElement.prototype.click = function click() { names.push(this.download); };
      const two = { ...job, loops: [cutLoop('a'), { ...cutLoop('b'), stem: 'bass' }] };
      await dom.mount(React.createElement(mod.LoopResults, { job: two }));
      const btn = dom.find('[data-testid="zip-loops"]');
      const until = async (t) => {
        for (let i = 0; i < 100 && btn.textContent !== t; i += 1) await dom.act(() => new Promise((r) => setTimeout(r, 5)));
        assert.equal(btn.textContent, t);
      };
      btn.focus();
      await dom.act(() => btn.click());
      await until('Save ZIP of 2 loops');
      assert.equal(seen.blobs.length, 0, 'nothing is saved without a tap');
      assert.match(btn.className, /jp-primary/, 'it is the one thing to do');
      assert.equal(btn.getAttribute('aria-disabled'), null);
      assert.equal(dom.find('[data-testid="lp-results-announce"]').textContent, 'Your ZIP of 2 loops is ready to save.');
      await dom.act(() => btn.click());
      assert.equal(seen.blobs.length, 1, 'saved inside the tap');
      assert.deepEqual(names, ['A Song-loops.zip']);
      assert.equal(btn.textContent, 'Download again');
      const asked = seen.fetched.length;
      await dom.act(() => btn.click());
      assert.deepEqual([seen.blobs.length, seen.fetched.length], [2, asked], 'the ZIP is still here');
      assert.equal(dom.find('[data-testid="zip-loops"]'), btn, 'one button through every state: focus is kept');

      // Another choice lets the waiting ZIP go.
      const chip = dom.findAll('[data-testid="lp-chip"]')[0];
      await dom.act(() => chip.click());
      assert.equal(btn.textContent, 'Download 1 bass loop');
      await dom.act(() => btn.click());
      await until('Save ZIP of 1 bass loop');
      await dom.act(() => chip.click());
      assert.equal(btn.textContent, 'Download again', 'the first choice, saved before');
      await dom.act(() => btn.click());
      await until('Save ZIP of 2 loops');
      delete dom.window.HTMLAnchorElement.prototype.click;
      await dom.unmountAll();
    });
  } finally {
    seen.restore();
    cleanup();
  }
});

test('Try again after a failed ZIP asks for fresh links first, and uses them', async () => {
  const { mod, cleanup } = await loadLoopResults();
  try {
    await withDom(async (dom) => {
      const zipped = [];
      let reads = 0;
      const deps = {
        requestCut: async () => {},
        refresh: async () => {
          reads += 1;
          if (reads === 1) throw new Error('offline');
          return [{ ...cutLoop('a'), signed_url: 'https://signed/new' }];
        },
        zip: async (rows) => {
          zipped.push(rows.map((r) => r.signed_url));
          if (rows[0].signed_url !== 'https://signed/new') throw new Error('loop fetch failed: 403');
        },
      };
      await dom.mount(React.createElement(mod.LoopResults, { job, deps }));
      const press = () => dom.act(() => dom.find('[data-testid="zip-loops"]').click());
      await press();
      assert.equal(reads, 0, 'the first press uses the links it has');
      assert.ok(dom.find('[data-testid="zip-error"]'));
      await press();
      assert.deepEqual(zipped, [['https://signed/a'], ['https://signed/a']], 'links could not be read: the old ones are tried');
      assert.ok(dom.find('[data-testid="zip-error"]'));
      await press();
      assert.deepEqual(zipped[2], ['https://signed/new']);
      assert.equal(dom.find('[data-testid="zip-error"]'), null);
      await press();
      assert.equal(reads, 2, 'links that worked are not read again');
      await dom.unmountAll();
    });
  } finally {
    cleanup();
  }
});
