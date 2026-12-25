// QA track B, B-02: the image optimizer must be off, and there must be one Next config file.
//
// The app renders no next/image, but /_next/image answered 200 on production and Next 14.2.x
// carries image-optimizer advisories with no 14.2 fix. `images.unoptimized` turns the
// endpoint off. Next loads next.config.js BEFORE next.config.mjs, so the .mjs that used to sit
// beside it was dead code: an edit there would look applied and change nothing.
//
// This loads the REAL config (through withSentryConfig) rather than grepping it, so a config
// that is wrapped, re-exported or overwritten later in the file is judged by what Next sees.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

async function loadConfig() {
  const mod = require(join(WEB, 'next.config.js'));
  return typeof mod === 'function' ? await mod('phase-production-build', { defaultConfig: {} }) : mod;
}

test('next.config.js turns the image optimizer off', async () => {
  const cfg = await loadConfig();
  assert.equal(cfg.images?.unoptimized, true, `images = ${JSON.stringify(cfg.images)}`);
});

test('next.config.js keeps the settings the deleted next.config.mjs had', async () => {
  const cfg = await loadConfig();
  assert.deepEqual(cfg.transpilePackages, ['@stem-loops/types']);
});

test('the webpack disk cache is off in a Vercel build only (docs/ops/vercel-builds.md)', () => {
  // Read from the file itself: withSentryConfig wraps `webpack` and needs a full build context.
  const src = readFileSync(join(WEB, 'next.config.js'), 'utf8');
  const body = src.match(/webpack: \((config, \{ dev \})\) => \{([\s\S]*?)\n  \},/);
  assert.ok(body, 'the webpack option is gone from next.config.js');
  const removed = [];
  const run = (vercel, dev) => {
    const config = { cache: { type: 'filesystem' } };
    const fn = new Function('config', '{ dev }', 'process', 'rmSync', 'join', '__dirname', body[2]);
    return fn(config, { dev }, { env: vercel ? { VERCEL: '1' } : {} }, (p) => removed.push(p), join, '/w').cache;
  };
  assert.deepEqual(run(false, false), { type: 'filesystem' });
  assert.deepEqual(run(true, true), { type: 'filesystem' });
  assert.deepEqual(removed, []);
  assert.equal(run(true, false), false);
  assert.deepEqual(removed, [join('/w', '.next/cache/webpack')]);
});

test('the Vercel branch removes a restored cache with the real rmSync, and does not throw when there is none', () => {
  const src = readFileSync(join(WEB, 'next.config.js'), 'utf8');
  assert.equal(src.match(/^\s*webpack\s*:/gm).length, 1, 'more than one webpack key: the last one wins');
  const body = src.match(/webpack: \((config, \{ dev \})\) => \{([\s\S]*?)\n  \},/);
  const fn = new Function('config', '{ dev }', 'process', 'rmSync', 'join', '__dirname', body[2]);
  const dir = mkdtempSync(join(tmpdir(), 'nc-'));
  const env = { env: { VERCEL: '1' } };
  assert.doesNotThrow(() => fn({}, { dev: false }, env, rmSync, join, dir));
  const cache = join(dir, '.next/cache/webpack');
  mkdirSync(join(cache, 'client-production'), { recursive: true });
  writeFileSync(join(cache, 'client-production/0.pack'), 'x');
  writeFileSync(join(dir, '.next/cache/keep'), 'x');
  fn({}, { dev: false }, env, rmSync, join, dir);
  assert.equal(existsSync(cache), false);
  assert.equal(existsSync(join(dir, '.next/cache/keep')), true);
  rmSync(dir, { recursive: true, force: true });
});

test('exactly one Next config file exists (no dead next.config.mjs / .ts beside the live .js)', () => {
  for (const f of ['next.config.mjs', 'next.config.ts', 'next.config.cjs']) {
    assert.equal(existsSync(join(WEB, f)), false, `${f} exists beside next.config.js; Next ignores it`);
  }
});

test('the app does not import next/image (so unoptimized changes no rendered page)', () => {
  const { execFileSync } = require('node:child_process');
  let hits = '';
  try {
    hits = execFileSync('grep', ['-rlE', "from ['\"]next/(legacy/)?image['\"]", join(WEB, 'src')], {
      encoding: 'utf8',
    });
  } catch (e) {
    if (e.status !== 1) throw e; // 1 = no match
  }
  assert.equal(hits.trim(), '', `next/image is imported in:\n${hits}`);
  assert.ok(readFileSync(join(WEB, 'src/components/library/LibraryList.tsx'), 'utf8').includes('<img'));
});
