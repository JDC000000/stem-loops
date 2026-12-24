// Design audit #8 / sign-off D13: the processing page has ONE status line. The REAL JobProgress, rendered:
//   - the line is "Getting your song ready · N%" at every stage, in one <p>; no "Processing…" (no "Fetching audio", "Separating stems", "Finding
//     bars and sections", "Saving stems", "Queued": those are pipeline terms);
//   - no ticking elapsed-seconds counter ("… 39s");
//   - the bar (role=progressbar) and the percentage stay, and the bar's value is the percentage.
// (job-view-poll / job-page-render stub JobProgress; they pin that JobView adds no second
// status line of its own, and that the "taking too long" panel still comes.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-progress-copy-'));
const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
// The REAL progressPct (lib/job-progress.ts, no imports of its own) beside the component.
writeFileSync(join(dir, 'job-progress.mjs'), toJs(readFileSync(join(WEB, 'src/lib/job-progress.ts'), 'utf8')));
const SRC = readFileSync(join(WEB, 'src/components/JobProgress.tsx'), 'utf8');
writeFileSync(join(dir, 'JobProgress.mjs'), toJs(SRC).replace(/from ['"]@\/lib\/job-progress['"]/g, "from './job-progress.mjs'"));
const { JobProgress } = await import(pathToFileURL(join(dir, 'JobProgress.mjs')).href);

const STAGE_NAMES = /Queued|Fetching|Downloading|Separating|Extracting|Finding bars|sections|Saving|Uploading|stems?\b/i;
const NOW = Date.parse('2026-11-30T12:00:00Z');
const render = (job) => renderToStaticMarkup(createElement(JobProgress, { job }));
const textOf = (html) => html.replace(/<[^>]*>/g, '|').replace(/\|+/g, '|').replace(/^\||\|$/g, '');
const job = (status, extra = {}) => ({
  id: 'j', status,
  events: [{ stage: status, phase: 'started', pct: null, created_at: new Date(NOW - 39_000).toISOString() }],
  ...extra,
});

test('the one status line is "Getting your song ready · N%" at every stage', () => {
  // The figure is lib/job-progress.ts's (v3/main): queued has no band and reads 0.
  for (const [status, pct, shown] of [['queued', 3, 0], ['downloading', 12, 12], ['separating', 61, 61], ['extracting', 77, 77], ['uploading', 98, 98]]) {
    const html = render(job(status, { events: [{ stage: status, phase: 'started', pct, created_at: new Date(NOW - 39_000).toISOString() }] }));
    assert.equal(textOf(html), `Getting your song ready| · |${shown}%`, status);
    assert.equal((html.match(/Getting your song ready/g) ?? []).length, 2, `${status}: the line and the bar's name, once each`);
    assert.doesNotMatch(html, /Processing/, `${status}: the old "Processing…" line is back`);
    // ONE line: a single <p> holds the words, the dot and the figure, and nothing else is text.
    const line = html.match(/<p data-testid="job-status-line"[^>]*>([\s\S]*?)<\/p>/);
    assert.ok(line, `${status}: no status line`);
    assert.equal(textOf(line[1]), `Getting your song ready| · |${shown}%`, status);
    assert.equal((html.match(/<p\b/g) ?? []).length, 1, `${status}: more than one status line`);
  }
});

test('no stage name and no seconds counter, whatever the stage and however old its started event', () => {
  for (const status of ['queued', 'downloading', 'separating', 'extracting', 'uploading']) {
    const html = render(job(status));
    assert.doesNotMatch(textOf(html), STAGE_NAMES, `${status} shows a pipeline term`);
    assert.doesNotMatch(html.match(/aria-label="[^"]*"/g).join(' '), STAGE_NAMES, `${status} names the bar by a pipeline term`);
    assert.doesNotMatch(textOf(html), /\d+\s*s\b|…\s*\d/, `${status} shows an elapsed-seconds counter`);
  }
});

test('the bar stays: role=progressbar, 0-100, its value is the percentage shown, named "Getting your song ready"', () => {
  const html = render(job('separating', { events: [{ stage: 'separating', phase: 'progress', pct: 61, created_at: new Date(NOW).toISOString() }] }));
  assert.match(html, /role="progressbar"/);
  assert.match(html, /aria-valuemin="0"/);
  assert.match(html, /aria-valuemax="100"/);
  assert.match(html, /aria-valuenow="61"/);
  assert.match(html, /role="progressbar" aria-label="Getting your song ready"/);
  // 30C R1: one colour. In the six part colours the bar looked like six parts finishing one by one.
  assert.match(html, /class="jp-progress-fill"[^>]*style="width:61%/);
  // The live region holds only the fixed words: the figure and the dot sit outside it, so a screen
  // reader hears the line once, not on every percent (the bar's aria-valuenow carries the figure).
  assert.match(html, /<span aria-live="polite">Getting your song ready<\/span>/);
  assert.equal((html.match(/aria-live=/g) ?? []).length, 1, 'one live region');
  assert.match(html, /<span aria-hidden="true"[^>]*> · <\/span>/, 'the dot is decoration, hidden from screen readers');
  assert.match(html, /<\/span><span[^>]*>61%<\/span><\/p>/, 'the figure ends the status line');
  assert.match(textOf(html), /61%/);
});

test('with no percentage reported yet, the page shows the start of the stage band (lib/job-progress.ts)', () => {
  assert.match(render({ id: 'j', status: 'separating', events: [] }), /aria-valuenow="15"/);
  assert.match(render({ id: 'j', status: 'extracting', events: [] }), /aria-valuenow="70"/);
  assert.match(render({ id: 'j', status: 'downloading', events: [] }), /aria-valuenow="0"/);
  assert.match(render({ id: 'j', status: 'queued' }), /aria-valuenow="0"/);
});

test('a done job reads 100%, and the fill is one colour at every stage (30C R1: no per-part key)', () => {
  const html = render({ id: 'j', status: 'done', events: [{ stage: 'uploading', phase: 'progress', pct: 12, created_at: new Date(NOW).toISOString() }] });
  assert.match(html, /aria-valuenow="100"/);
  assert.match(textOf(html), /100%/);
  for (const status of ['queued', 'downloading', 'separating', 'extracting', 'uploading', 'done']) {
    const h = render(job(status));
    assert.doesNotMatch(h, /is-stems|--sl-req-|--stem-/, `${status}: a part colour in the bar`);
    assert.match(h, /class="jp-progress-fill"/, status);
  }
});

test('the component keeps no timer: it neither imports react state nor sets an interval', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  assert.doesNotMatch(code, /setInterval|setTimeout|useEffect|useState|Date\.now/);
});
