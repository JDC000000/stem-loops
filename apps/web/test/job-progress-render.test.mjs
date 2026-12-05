// The REAL JobProgress component, rendered, on the stage-gap fixtures of #765.
// Harness: transpile the real component (and the real lib/job-progress.ts) into
// node_modules/.cache, render with real React; effects do not run in a static render.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-progress-render-'));
after(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(join(dir, 'job-progress.mjs'), toJs(readFileSync(join(WEB, 'src/lib/job-progress.ts'), 'utf8')));
writeFileSync(
  join(dir, 'JobProgress.mjs'),
  toJs(readFileSync(join(WEB, 'src/components/JobProgress.tsx'), 'utf8')).replace(
    /from ['"]@\/lib\/job-progress['"]/g,
    `from './job-progress.mjs'`,
  ),
);
const { JobProgress } = await import(pathToFileURL(join(dir, 'JobProgress.mjs')).href);

const ev = (stage, phase, pct) => ({ stage, phase, pct });
function shown(status, events) {
  const html = renderToStaticMarkup(createElement(JobProgress, { job: { id: 'j', status, events } }));
  const now = html.match(/aria-valuenow="(\d+)"/);
  const text = html.match(/>(\d+)%</);
  assert.ok(now && text, html);
  assert.equal(now[1], text[1], 'bar and text agree');
  assert.ok(html.includes(`width:${now[1]}%`), 'fill width agrees');
  return Number(now[1]);
}

const dl = [ev('downloading', 'started', 0), ev('downloading', 'completed', 100)];
const sep = [...dl, ev('separating', 'started', 15), ev('separating', 'completed', 100)];
const ext = [...sep, ev('extracting', 'started', 70), ev('extracting', 'completed', 100)];

test('gap 1: downloading completed, then separating with only old events', () => {
  assert.equal(shown('downloading', dl), 15);
  assert.equal(shown('separating', dl), 15);
});
test('gap 2: separating completed, then extracting with only old events', () => {
  assert.equal(shown('separating', sep), 70);
  assert.equal(shown('extracting', sep), 70);
});
test('gap 3: extracting completed, then uploading with only old events', () => {
  assert.equal(shown('extracting', ext), 90);
  assert.equal(shown('uploading', ext), 90);
});
test('each stage started value', () => {
  assert.equal(shown('downloading', [ev('downloading', 'started', 0)]), 0);
  assert.equal(shown('separating', [ev('separating', 'started', 15)]), 15);
  assert.equal(shown('extracting', [ev('extracting', 'started', 70)]), 70);
  assert.equal(shown('uploading', [ev('uploading', 'started', 90)]), 90);
});
test('queued with stale events from a dead run shows 0%', () => {
  assert.equal(shown('queued', [ev('downloading', 'started', 0), ev('separating', 'started', 15)]), 0);
  assert.equal(shown('queued', ext), 0);
});
test('a rerun shows 0%, not the old 15%', () => {
  assert.equal(shown('downloading', [...dl, ev('separating', 'started', 15), ev('downloading', 'started', 0)]), 0);
});
test('failed 0%, done 100%, uploading completed 100%', () => {
  assert.equal(shown('failed', ext), 0);
  assert.equal(shown('done', []), 100);
  assert.equal(shown('done', ext), 100);
  assert.equal(shown('uploading', [...ext, ev('uploading', 'started', 90), ev('uploading', 'completed', 100)]), 100);
});
test('no events at all renders the band start', () => {
  const html = renderToStaticMarkup(createElement(JobProgress, { job: { id: 'j', status: 'separating' } }));
  assert.match(html, /aria-valuenow="15"/);
});
test('the component hands progressPct the whole event list, not just its newest or oldest part', () => {
  // A figureless cost row after a figure: only the full list gives 40.
  assert.equal(shown('separating', [ev('separating', 'started', 15), ev('separating', 'progress', 40), ev('separating', 'cost', null)]), 40);
  // Many cost rows after the figure (a long separation writes several): still 40.
  const costs = Array.from({ length: 12 }, () => ev('separating', 'cost', null));
  assert.equal(shown('separating', [ev('separating', 'progress', 40), ...costs]), 40);
  // A single event with a figure that is not the band start.
  assert.equal(shown('separating', [ev('separating', 'progress', 40)]), 40);
  // The newest of two figures wins.
  assert.equal(shown('extracting', [ev('extracting', 'progress', 75), ev('extracting', 'progress', 80)]), 80);
});
test('the stop rule reaches the screen: other-stage rows are passed through, with or without a figure', () => {
  // A requeued song at the separating gap: the old run finished separating, the new run has
  // only its downloading rows. The bar reads the band start, not the old run's 70.
  assert.equal(shown('separating', [...sep, ...dl]), 15);
  // A newer row of another stage with no figure is still a stop.
  assert.equal(shown('separating', [ev('separating', 'progress', 40), ev('extracting', 'cost', null)]), 15);
  // So is a newer row with no stage and no figure.
  assert.equal(shown('separating', [ev('separating', 'progress', 40), ev(null, 'requeued', null)]), 15);
});
test('the component passes its status and the very same event list to progressPct, and shows what it returns', async () => {
  // Same real component, with lib/job-progress swapped for a spy. Checking the list by
  // identity rules out every slice or filter of it, whatever its size.
  const spyDir = join(dir, 'spy');
  mkdirSync(spyDir);
  writeFileSync(
    join(spyDir, 'job-progress.mjs'),
    `export const calls = [];\nexport function progressPct(...args) { calls.push(args); return 37; }\n`,
  );
  writeFileSync(join(spyDir, 'JobProgress.mjs'), readFileSync(join(dir, 'JobProgress.mjs'), 'utf8'));
  const spied = await import(pathToFileURL(join(spyDir, 'JobProgress.mjs')).href);
  const { calls } = await import(pathToFileURL(join(spyDir, 'job-progress.mjs')).href);
  const events = Array.from({ length: 40 }, () => ev('separating', 'cost', null));
  const html = renderToStaticMarkup(createElement(spied.JobProgress, { job: { id: 'j', status: 'extracting', events } }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2);
  assert.equal(calls[0][0], 'extracting');
  assert.equal(calls[0][1], events, 'the same array, not a copy, slice or filter');
  assert.match(html, /aria-valuenow="37"/);
  assert.match(html, />37%</);
  assert.ok(html.includes('width:37%'));
});
