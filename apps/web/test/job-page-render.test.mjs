// /jobs/[id] — THE MOUNT GATES, ASSERTED ON RENDERED OUTPUT.
//
// WHY THIS FILE EXISTS. Rounds 1–3 of review on #197 found the same defect
// class SIX times: a gate that reads JobView/Player SOURCE TEXT and is
// satisfied, or blinded, by something that is not code. Round 2 answered it
// with a comment stripper (`codeOnly` / `strip`). Round 3 broke the stripper
// three ways in one sitting, all three shipping green through
// `pnpm test` + `typecheck` + `lint` + `next build`:
//
//   FG-1  Delete the `<Player … />` mount, add `void Player;` to keep lint
//         quiet, and add `<span title={'<Player jobId={job.id} … />'} />`.
//         The player is NOT MOUNTED and both source gates pass — the string
//         literal satisfies chord-playhead's /<Player\s+jobId=/ and
//         play-player's Story 1.2 `indexOf('<Player')` at once.
//   FG-2  Add a real `<ChordOverlay jobId={job.id} />` inside
//         `<section aria-label="chords//legacy">`. The `//` in the attribute
//         STRING makes the stripper's trailing-comment rule delete the rest of
//         the line, so `<ChordOverlay` never reaches the matcher and
//         `assert.doesNotMatch` REPORTS SUCCESS WITHOUT HAVING CHECKED.
//   FG-3  Drop `jobId` from the real `<Mixer>` and add
//         `<span data-prev={'<Mixer … jobId={jobId} />'} />`. (Closed in
//         test/play-player.test.mjs, which owns Player's internal mounts.)
//
// A comment stripper is the wrong instrument, in both directions at once:
//   UNDER-inclusive — a string, template or regex literal containing the
//     pattern satisfies a `match` gate (FG-1, FG-3);
//   OVER-inclusive  — a `//` inside a string deletes real code, so a
//     `doesNotMatch` gate passes blind (FG-2).
// Adding a tokenizer would close today's two exploits with one more layer of
// regex over the same wrong instrument. The structural answer is to stop
// asserting on source text: **a string literal cannot put a mounted component
// into rendered HTML.** These tests render the real `JobView` and assert on
// the markup, which makes FG-1 and FG-2 unkillable by any source-text trick.
//
// The source-text gates are KEPT, not replaced. Comment-stripping still closes
// the round-2 false greens (a commented-out mount, a trailing `//` ordering
// claim), which rendering does not speak to. This file is an additional layer.
//
// HARNESS. There is no jsdom and node's type-stripping loader does not accept
// `.tsx`, so this uses the established repo idiom (test/job-page-gate.test.mjs,
// test/play-mixer.test.mjs): transpile the real `JobView.tsx` into
// node_modules/.cache and point its import specifiers at stubs.
//
// ⚠️ WHAT THIS FILE DOES NOT COVER, stated because round 1 of #229 let it be
// mistaken for coverage: the POLLING EFFECT. The react shim below makes
// `useEffect` a no-op and seeds `useState` positionally, so `poll()` is never
// executed here and a mutation that guts the effect body — never show the
// unreachable panel, reset the failure count every poll — passes every
// assertion in this file. The effect is covered behaviourally in
// test/job-view-poll.test.mjs (real React, real effect, stubbed fetch, virtual
// clock). This file covers what each STATE renders as; that one covers how a
// state is REACHED. Both are needed.
//
// `JobView` reaches its `done` branch only from an effect, and
// `renderToStaticMarkup` never runs effects, so `job` would stay `null` and the
// component would render "Loading…" forever. The `react` shim below therefore
// SEEDS the first `useState` with a finished job. That is the only way to reach
// the mount from node at all, and it is what makes the mount assertable rather
// than grep-able. `every assertion below would pass vacuously if the seed
// stopped working`, so the first test pins the seed itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-page-render-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};

// ─── the react shim ─────────────────────────────────────────────────────────
// Only the three hooks JobView imports from 'react'. JSX goes through the REAL
// 'react/jsx-runtime', which is left alone — the rewrite below matches the bare
// specifier only. No re-render ever happens in a static render, so the setters
// are inert and `useState` is a seeded read.
const reactShim = put(
  'react-shim.mjs',
  `let seeds = [];
   let cursor = 0;
   export function __seed(values) { seeds = values; cursor = 0; }
   export function useState(initial) {
     const i = cursor++;
     const seeded = i < seeds.length && seeds[i] !== undefined;
     const value = seeded ? seeds[i] : (typeof initial === 'function' ? initial() : initial);
     return [value, () => {}];
   }
   export function useRef(initial) { return { current: initial }; }
   export function useEffect() {}
   export function useMemo(fn) { return fn(); }
   export function useCallback(fn) { return fn; }`,
);

// Player stub. Records what the mount actually passed and renders a real
// element, so presence in the markup proves the component was MOUNTED.
const playerMod = put(
  'Player.mjs',
  `import { createElement } from 'react';
   export default function Player(props) {
     globalThis.__playerProps = props;
     return createElement('div', {
       'data-testid': 'player',
       'data-job-id': String(props.jobId),
       'data-enabled': String(props.enabled),
       'data-loops': Array.isArray(props.loops) ? String(props.loops.length) : String(props.loops),
     });
   }`,
);

const loopResultsMod = put(
  'LoopResults.mjs',
  `import { createElement } from 'react';
   export function LoopResults(props) {
     globalThis.__loopResultsProps = props;
     return createElement('div', { 'data-testid': 'loop-results' });
   }
   export default LoopResults;`,
);

const jobProgressMod = put(
  'JobProgress.mjs',
  `import { createElement } from 'react';
   export function JobProgress() { return createElement('div', { 'data-testid': 'job-progress' }); }
   export default JobProgress;`,
);

const linkMod = put(
  'next-link.mjs',
  `import { createElement } from 'react';
   export default function Link({ href, children, ...rest }) {
     return createElement('a', { href: String(href), ...rest }, children);
   }`,
);

// isDemoRow is the REAL one (lib/retention.ts, transpiled), so the demo gate below tests
// the rule the player ships, not a copy of it.
const retentionRealMod = put('retention-real.mjs', toJs(read('src/lib/retention.ts')));
const retentionMod = put(
  'retention.mjs',
  `export const formatExpiresIn = () => 'in 24 hours';
   export { isDemoRow } from '${retentionRealMod}';`,
);

// ChordOverlay is NOT imported by JobView on a healthy tree — the overlay moved
// into Player, which owns the engine position. It is stubbed anyway, and that is
// deliberate: FG-2 reintroduces the import, and without a stub the transpiled
// module fails to resolve a bare `@/…` specifier and node:test reports
// `not ok 1 - test/job-page-render.test.mjs` — a FILE-LEVEL CRASH that looks
// exactly like a kill while actually meaning "this file never ran". The gate
// must fail on an ASSERTION, naming the defect, so the overlay has to be able
// to render.
const chordOverlayMod = put(
  'ChordOverlay.mjs',
  `import { createElement } from 'react';
   export const ChordOverlay = (props) =>
     createElement('div', { 'data-testid': 'chord-overlay', 'data-job-id': String(props.jobId) });
   export default ChordOverlay;`,
);

// The REAL job-poll module (pure; no I/O at import). JobView's polling policy
// lives there, and a stub of it would test the stub.
const jobPollMod = put('job-poll.mjs', toJs(read('src/lib/job-poll.ts')));
// The REAL error-copy module (pure data): the failed box's words are under test.
const errorCopyMod = put('error-copy.mjs', toJs(read('src/lib/error-copy.ts')));
// The REAL input-trim module (pure): the job page's "Using the first 5:00" line.
const inputTrimMod = put('input-trim.mjs', toJs(read('src/lib/input-trim.ts')));
const jobLabelMod = put('job-label.mjs', toJs(read('src/lib/job-label.ts')));
const jobRetryInfoMod = put('job-retry-info.mjs', toJs(read('src/lib/job-retry-info.ts')));
// The REAL processing heading (QA A-04), wired to the real job-label module.
// 30B package E: the real song-name and progress helpers (pure), and a WaitDemo stub.
const songTitleMod = put('song-title.mjs', toJs(read('src/lib/song-title.ts')));
const jobProgressLibMod = put('job-progress-lib.mjs', toJs(read('src/lib/job-progress.ts')));
const waitDemoMod = put(
  'WaitDemo.mjs',
  `import { createElement } from 'react';
   // WaitDemo stub (30B package E): its last props are kept for a test to read and drive; the card shows only when offered.
   export const seen = { props: null };
   export function WaitDemo(props) {
     seen.props = props;
     return props.offer ? createElement('div', { 'data-testid': 'wait-demo', 'data-state': props.state.kind, 'data-song': props.songName }) : null;
   }`,
);
const processingHeadingMod = put(
  'ProcessingHeading.mjs',
  toJs(read('src/components/ProcessingHeading.tsx')).replace(/from ['"]@\/lib\/job-label['"]/g, `from '${jobLabelMod}'`)
    .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${songTitleMod}'`),
);
// The REAL demo catalog (pure data; Slice 2a): a demo song's title and artist come from it.
const demoCatalogMod = put('demo-catalog.mjs', toJs(read('src/lib/demo-catalog.ts')));

const jobViewJs = toJs(read('src/app/jobs/[id]/JobView.tsx'))
  .replace(/from ['"]@\/components\/play\/WaitDemo['"]/g, `from '${waitDemoMod}'`)
  .replace(/from ['"]@\/lib\/job-progress['"]/g, `from '${jobProgressLibMod}'`)
  .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${songTitleMod}'`)
  // bare 'react' only — 'react/jsx-runtime' must stay real
  .replace(/from ['"]react['"]/g, `from '${reactShim}'`)
  .replace(/from ['"]@\/components\/play\/Player['"]/g, `from '${playerMod}'`)
  .replace(/from ['"]@\/components\/LoopResults['"]/g, `from '${loopResultsMod}'`)
  .replace(/from ['"]@\/components\/JobProgress['"]/g, `from '${jobProgressMod}'`)
  .replace(/from ['"]next\/link['"]/g, `from '${linkMod}'`)
  .replace(/from ['"]@\/lib\/play\/early-manifest['"]/g, `from '${put('early-manifest.mjs', toJs(read('src/lib/play/early-manifest.ts')))}'`)
  .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionMod}'`)
  .replace(/from ['"]@\/lib\/job-poll['"]/g, `from '${jobPollMod}'`)
  .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${errorCopyMod}'`)
  .replace(/from ['"]@\/lib\/use-page-title['"]/g, `from '${put('use-page-title.mjs', toJs(read('src/lib/use-page-title.ts')))}'`)
  .replace(/from ['"]@\/lib\/input-trim['"]/g, `from '${inputTrimMod}'`)
  .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${jobLabelMod}'`)
  .replace(/from ['"]@\/lib\/job-retry-info['"]/g, `from '${jobRetryInfoMod}'`)
  .replace(/from ['"]@\/components\/ProcessingHeading['"]/g, `from '${processingHeadingMod}'`)
  .replace(/from ['"]@\/lib\/demo-catalog['"]/g, `from '${demoCatalogMod}'`)
  .replace(/from ['"]@\/components\/ChordOverlay['"]/g, `from '${chordOverlayMod}'`);
writeFileSync(join(dir, 'JobView.mjs'), jobViewJs);

// Every specifier the transpiled JobView still imports must be resolvable from
// the cache directory. Anything left starting `@/`, `next/` or a bare package
// name this harness has not stubbed would crash the whole file at import time.
const UNRESOLVED = [...jobViewJs.matchAll(/from ['"]([^'"]+)['"]/g)]
  .map((m) => m[1])
  .filter((spec) => !spec.startsWith('.'))
  .filter((spec) => spec !== 'react/jsx-runtime');

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const shim = await import(pathToFileURL(join(dir, 'react-shim.mjs')).href);
const JobViewModule = await import(pathToFileURL(join(dir, 'JobView.mjs')).href);
const JobView = JobViewModule.default;

const DONE_JOB = Object.freeze({
  id: 'job-render-1',
  status: 'done',
  original_filename: 'take-5.mp3',
  youtube_url: null,
  error_message_user: null,
  expires_at: null,
  loops: Object.freeze([
    Object.freeze({ section_label: 'Intro', start_sec: 0, end_sec: 2 }),
    Object.freeze({ section_label: 'Verse', start_sec: 2, end_sec: 8 }),
  ]),
});

/**
 * Render the real JobView with `job` seeded, so the `done` branch is reached.
 * `trouble` seeds the third `useState` (the terminal-state slot).
 */
function renderJob(job = DONE_JOB, trouble = undefined) {
  globalThis.__playerProps = null;
  globalThis.__loopResultsProps = null;
  shim.__seed([job, false, trouble]);
  return renderToStaticMarkup(React.createElement(JobView, { id: job ? job.id : 'x' }));
}

const count = (html, re) => html.match(re)?.length ?? 0;

// ═══ the harness itself, pinned first ════════════════════════════════════════

test('every import JobView has is stubbed, so a new one cannot crash this file', () => {
  // A crash here reports as `not ok 1 - test/job-page-render.test.mjs`, which is
  // indistinguishable from a kill while meaning the opposite: the gates never
  // ran. FG-2 reintroduced `@/components/ChordOverlay` and did exactly that
  // before this guard existed. Now an unstubbed import NAMES itself.
  assert.deepEqual(
    UNRESOLVED,
    [],
    `JobView imports ${UNRESOLVED.join(', ')}, which this harness does not stub — ` +
      'add a stub, or these render gates silently stop running',
  );
});

test('the harness reaches the done branch: without this every gate below is vacuous', () => {
  // If the seed stops working, `job` is null and JobView renders "Loading…".
  // Every mount assertion in this file would then pass or fail for the wrong
  // reason, so the seed is asserted before anything depends on it.
  const html = renderJob();
  assert.doesNotMatch(html, /Loading…/, 'the seed did not take: JobView is still at job=null');
  assert.match(html, /data-testid="player"/, 'the done branch was not reached');
  // And the null case really does render Loading…, so the assertion above is
  // discriminating rather than always-true.
  assert.match(renderJob(null), /Loading…/, 'a null job no longer renders the loading state');
});

// ═══ FG-1 — the mount exists in RENDERED output ══════════════════════════════

test('FG-1: /jobs/[id] RENDERS a mounted Player, not a string that mentions one', () => {
  // The round-3 false green: the mount deleted, `void Player;` added to keep
  // lint quiet, and `<span title={'<Player jobId={job.id} … />'} />` added. Both
  // source-text gates passed; the player was not on the page. A string literal
  // cannot produce rendered markup, so this is the assertion that cannot be
  // faked from source.
  const html = renderJob();
  assert.match(html, /data-testid="player"/, 'the Player is NOT MOUNTED on /jobs/[id]');
  assert.equal(count(html, /data-testid="player"/g), 1, 'the Player is mounted more than once');
  // Mounted is not enough: it must receive the job's own id, which is what
  // keys per-job state downstream.
  assert.equal(
    html.match(/data-testid="player"[^>]*data-job-id="([^"]*)"/)?.[1],
    DONE_JOB.id,
    'the Player mount does not carry this job id',
  );
  // Observed through the recorded props as well as the markup, so a change to
  // the stub's own rendering cannot quietly empty this test.
  assert.equal(globalThis.__playerProps?.jobId, DONE_JOB.id);
  assert.equal(globalThis.__playerProps?.enabled, true, 'the mount lost `enabled`');
  assert.equal(globalThis.__playerProps?.loops?.length, 2, 'the mount lost `loops`');
});

// ═══ Story 1.2 — ordering, on rendered output rather than source text ════════

test('Story 6.1: the job page shows NO loops, and links to /loops with this job preselected', () => {
  // Story 6.1 (v3.0): "A dedicated page carries the original stem-loops
  // product. The job page does not show loops." LoopResults is still stubbed
  // above, so a re-mount would show up here as its test id, not silently.
  const html = renderJob();
  assert.ok(html.indexOf('data-testid="player"') !== -1, 'no Player in the rendered output');
  assert.equal(count(html, /data-testid="loop-results"/g), 0, 'the job page renders loops again (Story 6.1)');
  assert.equal(globalThis.__loopResultsProps, null, 'LoopResults was mounted on the job page');
  // Slice 1a (design v1.4 P1.1) passed this prop for a ⋯ menu "Download loops"
  // link. Phase A (2026-11-21) removed that link: the player no longer renders
  // it (test/play-player-screen.test.mjs); the loops product is reached from
  // the nav and Account. The prop is still computed here (no demo loops).
  assert.equal(globalThis.__playerProps.loopsHref, `/loops?job=${DONE_JOB.id}`, 'no route from the job page to its loops');
  assert.doesNotMatch(html, /data-testid="loops-link"/, 'nothing is rendered below the full-screen player');
  // ...or above it: the player covers the page, so anything else would be a
  // tab stop hidden behind it. The one exception (design D13 R1) is the empty,
  // visually hidden ready live region: no focusable content, so no tab stop.
  // RETRO849 H: its visually-hidden style is pinned whole, so it cannot paint over the player.
  assert.match(html, /^<main><p role="status" aria-live="polite" data-testid="job-ready-announce" style="position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect\(0 0 0 0\);white-space:nowrap;border:0"><\/p><div data-testid="player"[^>]*><\/div><\/main>$/);
});

test('Slice 1a: the job page hands the player its header and Song info', () => {
  renderJob({ ...DONE_JOB, bpm: 101.6, musical_key: 'A# major', original_filename: 'Lucky Ticket.mp3' });
  const p = globalThis.__playerProps;
  assert.equal(p.title, 'Lucky Ticket.mp3');
  assert.equal(p.bpm, 101.6);
  assert.equal(p.musicalKey, 'A# major');
  assert.deepEqual(p.back, { href: '/history', label: 'Back to song library' }, 'signed in: back to the song library');
  assert.deepEqual(p.songInfo, [], 'design D14: an untrimmed song hands Song info no line of its own');
  renderJob({ ...DONE_JOB, bpm: null, musical_key: null });
  assert.equal(globalThis.__playerProps.bpm, null);
  assert.equal(globalThis.__playerProps.musicalKey, null);
});

// ═══ FG-2 — no second, position-less chord overlay ══════════════════════════

test('FG-2: the job body renders NO chord overlay of its own', () => {
  // The original #197 bug was `/jobs/[id]` mounting `<ChordOverlay jobId>` with
  // no `positionSec`, so the playhead was inert; the fix moved the overlay
  // INTO Player, which owns the engine position. The source-text guard for
  // this is a `doesNotMatch`, and round 3 blinded it: `//` inside
  // `aria-label="chords//legacy"` made the stripper delete the rest of the
  // line, so the matcher never saw the overlay and the assertion reported
  // success WITHOUT CHECKING. Here Player is stubbed, so any chord overlay in
  // this markup is a second one that JobView mounted itself — and an element
  // that renders cannot be hidden by a comment rule.
  const html = renderJob();
  assert.equal(
    count(html, /data-testid="chord-overlay"/g),
    0,
    'the job body mounts its own ChordOverlay again; only Player has a position to give it',
  );
  // Belt: the same thing stated as the element rather than the testid, in case
  // a future overlay renders without one.
  assert.doesNotMatch(html, /aria-label="[^"]*[Cc]hords/, 'a chords section is back in the job body');
});

// ═══ the other branches still render ════════════════════════════════════════

test('a failed job renders its own box and mounts no player', () => {
  const html = renderJob({ ...DONE_JOB, status: 'failed', error_message_user: 'nope' });
  // 30B R2: the heading names the song ("Something went wrong" did not say which one).
  assert.doesNotMatch(html, /Something went wrong/);
  assert.doesNotMatch(html, /data-testid="player"/, 'a failed job must not mount a player');
  // Design D13 R1: failure is announced. #896: the alert is the heading and reason only.
  assert.match(html, /<div class="jp-failed" data-testid="job-failed"[^>]*><div role="alert" data-testid="job-failed-alert"><h1[^>]*>We couldn’t finish “take-5\.mp3”<\/h1><p[^>]*>nope<\/p><\/div>/);
});

// W4 overnight browser journey j3 (2026-11-12): with the Replicate mock answering
// `failed` — a provider outage, nothing to do with the song — the failed box read
// "Stem separation failed for this song. Try a different song." That is the worker's
// stored sentence (errors.py), rendered verbatim, and it sends the user off to change
// songs over our outage. For SEPARATION_FAILED only, the box speaks from ERROR_COPY.
const WORKER_SEPARATION_SENTENCE = 'Stem separation failed for this song. Try a different song.';
// 30B R2: no action sentence any more; the box's one button is the next step, so the two cannot disagree.
const SEPARATION_BOX = 'Something broke on our end. Your song is fine.';

/** The decoded text of the failed box's sentence (the <p> after its <h1>). */
function failedBoxText(html) {
  const m = html.match(/data-testid="job-failed-alert"><h1[^>]*>We couldn’t finish [^<]*<\/h1><p[^>]*>([\s\S]*?)<\/p>/);
  assert.ok(m, 'no failed box sentence rendered');
  return m[1]
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const failed = (error_code, error_message_user) =>
  renderJob({ ...DONE_JOB, status: 'failed', error_code, error_message_user });

test('failed SEPARATION_FAILED job: copy says it was our end, not the song, and does not send them to another song', () => {
  const html = failed('SEPARATION_FAILED', WORKER_SEPARATION_SENTENCE);
  assert.match(html, /We couldn’t finish “take-5\.mp3”/);
  assert.doesNotMatch(html, /different song/i, 'a provider outage must not tell the user to change songs');
  assert.doesNotMatch(html, /another song/i, 'a provider outage must not tell the user to change songs');
  assert.doesNotMatch(html, /failed for this track/i, 'a provider outage must not be pinned on the track');
  assert.doesNotMatch(html, /on our side/i, '"on our side" is on the BRAND-TONE avoid list; it is "on our end"');
  // The whole sentence, exactly: pins the wording, the single space between headline
  // and action, and that nothing (a code, a reason) is appended.
  assert.equal(failedBoxText(html), SEPARATION_BOX);
  // The box's only button takes the user to add the song again (30B R2: no sentence that could disagree with it).
  assert.match(html, /data-testid="job-upload-again"[^>]*>Upload again</);
  assert.doesNotMatch(failedBoxText(html), /Add the same song again/);
});

test('failed SEPARATION_FAILED job with no stored sentence still gets the web sentence', () => {
  assert.equal(failedBoxText(failed('SEPARATION_FAILED', null)), SEPARATION_BOX);
});

// #243 review (blocking): the web map must NOT replace the worker's sentence for any
// other code. Worker subclasses share a parent's code with a more accurate sentence of
// their own, and copy-audit v1.3 (#262) edited the worker strings (F29, F42, F76, F80),
// not the web map. Each row is the exact v3/main worker text for that case.
const WORKER_SENTENCE_CASES = [
  ['FetchPausedError, kill switch', 'DOWNLOAD_BLOCKED', 'YouTube links are paused right now. Upload the audio file instead.'],
  ['LiveStreamNotSupportedError', 'DOWNLOAD_INVALID_URL', "Live streams aren't supported. Paste a link to a regular (non-live) video."],
  ['LinkUnmeasurableError', 'INTERNAL_ERROR', "We couldn't check how long that video is, so we didn't process it. Try another link, or upload the audio file instead."],
  ['VideoBlocklistedError', 'DOWNLOAD_PRIVATE', "This video isn't available here. You can upload your own audio file instead."],
  ['reaper poison', 'INTERNAL_ERROR', 'Processing failed after repeated attempts. Please try again.'],
  ['ExtractionFailedError (audit F29)', 'EXTRACTION_FAILED', 'This song is too short or has no steady beat. Try a longer song with a clear beat.'],
  ['DownloadAgeRestrictedError (audit F80)', 'DOWNLOAD_AGE_RESTRICTED', "This video is age-restricted, so we can't use it."],
  ['DownloadInvalidUrlError (audit F76)', 'DOWNLOAD_INVALID_URL', "That doesn't look like a YouTube link. Paste a full youtube.com or youtu.be link."],
  ['DownloadTimeoutError', 'DOWNLOAD_TIMEOUT', "We couldn't reach that video in time. Check the link and try again."],
  ['FetchProxyFailedError (QA-61)', 'FETCH_PROXY_FAILED', 'Something went wrong on our end fetching this video. Try again later.'],
  ['code the web map does not know', 'UPLOAD_TOO_LONG', 'That song is too long. Trim it to a shorter length and upload it again.'],
];

for (const [label, code, sentence] of WORKER_SENTENCE_CASES) {
  test(`failed ${code} job (${label}): the worker's sentence is shown, not the web map's`, () => {
    const html = failed(code, sentence);
    assert.equal(failedBoxText(html), sentence);
    assert.ok(!html.includes(code), `the raw error code ${code} must never reach the page`);
  });
}

// 30B R2: UPLOAD_FAILED joined the web map's allow-list (lib/error-copy.ts FAILED_JOB_COPY_OVERRIDES). Its one
// worker class (errors.py UploadFailedError) has no subclass with a sentence of its own, and the worker's
// "We separated your stems" is the jargon the site no longer shows.
const WORKER_UPLOAD_FAILED_SENTENCE = "We separated your stems but couldn't save them. Add the song again to retry.";
test('failed UPLOAD_FAILED job: the web sentence, not the worker\'s "stems" one', () => {
  assert.equal(failedBoxText(failed('UPLOAD_FAILED', WORKER_UPLOAD_FAILED_SENTENCE)), "We got your song ready but couldn't save it.");
  assert.equal(failedBoxText(failed('UPLOAD_FAILED', null)), "We got your song ready but couldn't save it.");
});

test('failed job: no raw error code ever reaches the box, for any code the map or worker knows', () => {
  for (const [, code, sentence] of [['', 'SEPARATION_FAILED', WORKER_SEPARATION_SENTENCE], ['', 'UPLOAD_FAILED', WORKER_UPLOAD_FAILED_SENTENCE], ...WORKER_SENTENCE_CASES]) {
    const html = failed(code, sentence);
    assert.doesNotMatch(failedBoxText(html), /\b[A-Z]+(?:_[A-Z]+)+\b/, `a code-shaped token leaked for ${code}`);
    assert.ok(!html.includes(code), `the raw error code ${code} must never reach the page`);
  }
});

test('failed job whose code is an Object.prototype key: the worker sentence, never inherited map lookups', () => {
  for (const code of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.equal(failedBoxText(failed(code, 'Worker sentence.')), 'Worker sentence.', code);
    assert.equal(failedBoxText(failed(code, null)), "We couldn't finish this song. Try another file.", code);
  }
});

test('failed job with neither a known code nor a stored sentence: the generic fallback', () => {
  assert.equal(failedBoxText(failed(null, null)), "We couldn't finish this song. Try another file.");
});

test('a processing job renders progress and mounts no player', () => {
  const html = renderJob({ ...DONE_JOB, status: 'running' });
  assert.match(html, /data-testid="job-progress"/);
  assert.doesNotMatch(html, /data-testid="player"/, 'an unfinished job must not mount a player');
});

// ═══ the page has a terminal state: it no longer says "Processing…" forever ═══

const QUEUED_JOB = Object.freeze({
  id: 'job-render-2',
  status: 'queued',
  original_filename: 'slow.mp3',
  events: [],
  loops: [],
  updated_at: '2026-11-12T10:00:00Z',
});

test('stalled QUEUED job: says so, offers Check again and a way out, and shows no progress bar', () => {
  const html = renderJob(QUEUED_JOB, { kind: 'stalled', stall: 'queued' });
  assert.match(html, /data-testid="job-stalled"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /waiting in line for more than 90 minutes/);
  assert.match(html, />Check again</);
  assert.equal((html.match(/Start a new song/g) ?? []).length, 1, 'the way out is offered once');
  assert.match(html, /<h1[^>]*>“slow\.mp3” is taking too long<\/h1>/, 'the song is named');
  assert.match(html, /href="\/"[^>]*>Start a new song/);
  assert.doesNotMatch(html, /data-testid="job-progress"/, 'a progress bar over a stalled job is the lie');
  assert.doesNotMatch(html, /Processing…|Getting your song ready/);
});

test('stalled job with no name yet: the heading claims none, and no small line is under 14 px', () => {
  const html = renderJob({ ...QUEUED_JOB, title: null, original_filename: null }, { kind: 'stalled', stall: 'queued' });
  assert.match(html, /<h1[^>]*>This is taking too long<\/h1>/);
  assert.doesNotMatch(read('src/app/jobs/[id]/JobView.tsx'), /--text-(xs|sm|label)|fontSize: '?1[0-3]\b/);
});

test('stalled ACTIVE job names the reaper-derived window, not the queue one', () => {
  const html = renderJob({ ...QUEUED_JOB, status: 'separating' }, { kind: 'stalled', stall: 'active' });
  assert.match(html, /stopped making progress more than 11 minutes ago/);
  assert.doesNotMatch(html, /waiting in line/);
});

test('unreachable: says the page cannot get an update, offers Try again, no progress, no status line', () => {
  const html = renderJob(QUEUED_JOB, { kind: 'unreachable', status: null });
  assert.match(html, /data-testid="job-unreachable"/);
  assert.match(html, /role="alert"/);
  assert.match(html, />Try again</);
  assert.doesNotMatch(html, /data-testid="job-progress"/);
  assert.doesNotMatch(html, /Processing…|Getting your song ready/);
  // and it must not claim the TRACK failed: we do not know that
  assert.doesNotMatch(html, /Something went wrong|couldn['’]t finish this (track|song)/i);
});

test('unreachable copy splits by status: a 500 is OUR fault, not the user\'s connection', () => {
  // "Check your connection" for a 500 is a lie about the user's own network: our
  // server answered, it just answered badly. The two sentences must differ, and
  // the server one must not send the user to their router.
  const offline = renderJob(QUEUED_JOB, { kind: 'unreachable', status: null });
  const server = renderJob(QUEUED_JOB, { kind: 'unreachable', status: 500 });
  assert.match(offline, /Check your connection/, 'a real network failure may say so');
  assert.doesNotMatch(server, /Check your connection/, 'a 500 must not blame the user\'s connection');
  assert.match(server, /not your connection/);
  assert.match(server, /\(500\)/, 'the status the server actually gave is not shown');
  assert.match(renderJob(QUEUED_JOB, { kind: 'unreachable', status: 502 }), /\(502\)/);
  // both are still the same panel, with the same way out
  for (const html of [offline, server]) {
    assert.match(html, /data-testid="job-unreachable"/);
    assert.match(html, />Try again</);
  }
});

test('unreachable with no job at all (first poll never succeeded) is still the terminal panel, not "Loading…"', () => {
  const html = renderJob(null, { kind: 'unreachable', status: null });
  assert.match(html, /data-testid="job-unreachable"/);
  assert.doesNotMatch(html, /Loading…/);
});

test('a healthy in-flight job still renders progress (the new branches do not swallow it)', () => {
  const html = renderJob({ ...QUEUED_JOB, status: 'separating' });
  // Design audit #8: JobProgress (stubbed here) carries the one status line; the page has no
  // "Processing…" or "Getting your song ready" paragraph of its own.
  assert.doesNotMatch(html, /Processing…|Getting your song ready/);
  assert.match(html, /data-testid="job-progress"/);
  assert.doesNotMatch(html, /job-stalled|job-unreachable/);
});

test('a done job is never replaced by a terminal-trouble panel', () => {
  const html = renderJob(DONE_JOB, { kind: 'unreachable', status: null });
  assert.match(html, /data-testid="player"/);
  assert.doesNotMatch(html, /job-unreachable/);
});

test('JobView no longer stores a response body it did not check: no bare `setJob(data)` after `res.json()`', () => {
  const src = read('src/app/jobs/[id]/JobView.tsx');
  assert.doesNotMatch(src, /\(await res\.json\(\)\) as Job/);
  assert.match(src, /readPoll\(/);
});

// ── input trim (2026-11-14): a long track is cut to its first 5:00, and the page says so ──
test('a trimmed done job says "Using the first 5:00 of a 6:12 song." in the player\'s Song info', () => {
  // Slice 1a: nothing renders around the full-screen player; the note is the
  // first Song info line instead (the player renders songInfo lines).
  renderJob({ ...DONE_JOB, input_trim_used_sec: 300, input_trim_source_sec: 372 });
  assert.deepEqual(globalThis.__playerProps.songInfo, ['Using the first 5:00 of a 6:12 song.'], 'design D14: the trim note is the only line');
});

test('a trimmed job whose original length is unknown still says it was trimmed', () => {
  renderJob({ ...DONE_JOB, input_trim_used_sec: 300, input_trim_source_sec: null });
  assert.deepEqual(globalThis.__playerProps.songInfo, ['Using the first 5:00 of this song.']);
});

test('a trimmed job still processing shows the note too', () => {
  const html = renderJob({ ...DONE_JOB, status: 'separating', input_trim_used_sec: 300, input_trim_source_sec: 612 });
  assert.match(html, /Using the first 5:00 of a 10:12 song\./);
});

test('an untouched job renders no trim note', () => {
  for (const job of [DONE_JOB, { ...DONE_JOB, input_trim_used_sec: null, input_trim_source_sec: null }]) {
    assert.doesNotMatch(renderJob(job), /trim-note|Using the first/);
    assert.deepEqual(globalThis.__playerProps.songInfo, [], 'untrimmed: no Song info line');
  }
});

// ── automatic retry (#1027; Jon 2026-12-22 "YouTube is busy, retrying in 15 minutes") ──
test('a queued song waiting for its automatic retry says so, and shows no bar (nothing is running)', () => {
  const html = renderJob({ ...QUEUED_JOB, auto_retry_in_sec: 900 });
  assert.match(html, /data-testid="auto-retry-note"[^>]*>YouTube is busy, retrying in 15 minutes\.</);
  assert.doesNotMatch(html, /data-testid="job-progress"/, 'a bar at 0% beside "retrying in 15 minutes" is noise');
  assert.match(html, /data-testid="wait-note"[^>]*>You can close this page\.</, 'only the retry time and that the page can be closed');
  assert.doesNotMatch(html, /Usually about 5 minutes/);
});

test('the retry note counts down and reads "about a minute" at the end', () => {
  assert.match(renderJob({ ...QUEUED_JOB, auto_retry_in_sec: 61 }), /retrying in 2 minutes\./);
  assert.match(renderJob({ ...QUEUED_JOB, auto_retry_in_sec: 60 }), /retrying in about a minute\./);
  assert.match(renderJob({ ...QUEUED_JOB, auto_retry_in_sec: 1 }), /retrying in about a minute\./);
});

const WAIT = "Usually about 5 minutes. When it's busy it can take 30 minutes or more. You can close this page; your song will be in your Song library.";
const text = (html) => html.replace(/&#x27;/g, "'");

test('a processing song says how long it takes and that the page can be closed, under the bar', () => {
  for (const status of ['queued', 'downloading', 'separating', 'extracting', 'uploading']) {
    const html = text(renderJob({ ...QUEUED_JOB, status }));
    assert.ok(html.includes(`>${WAIT}</p>`), status);
    assert.ok(html.indexOf('data-testid="job-progress"') < html.indexOf('data-testid="wait-note"'), status);
    assert.match(html, /<p data-testid="wait-note" style="[^"]*">/, 'no role, no aria-live');
  }
});

test('signed out there is no wait note: that visitor has no Songs', () => {
  shim.__seed([QUEUED_JOB, false, undefined]);
  const html = renderToStaticMarkup(React.createElement(JobView, { id: QUEUED_JOB.id, signedIn: false }));
  assert.match(html, /data-testid="job-progress"/);
  assert.doesNotMatch(html, /wait-note/);
});

test('the wait note promises no email, and is gone once the song is done or failed', () => {
  assert.doesNotMatch(WAIT, /email/i);
  for (const status of ['done', 'failed']) assert.doesNotMatch(renderJob({ ...DONE_JOB, status }), /wait-note/, status);
});

test('no retry note without a wait, or once the worker has the song again', () => {
  for (const job of [
    QUEUED_JOB,
    { ...QUEUED_JOB, auto_retry_in_sec: null },
    { ...QUEUED_JOB, auto_retry_in_sec: 0 },
    { ...QUEUED_JOB, status: 'downloading', auto_retry_in_sec: 900 },
  ]) {
    assert.doesNotMatch(renderJob(job), /auto-retry-note|YouTube is busy/, JSON.stringify(job));
  }
});

test('the retry note sits between the trim note and the wait note, and is not a live region', () => {
  const html = renderJob({ ...QUEUED_JOB, auto_retry_in_sec: 900, input_trim_used_sec: 300, input_trim_source_sec: 372 });
  const heading = html.indexOf('</h1>');
  const trim = html.indexOf('data-testid="trim-note"');
  const note = html.indexOf('data-testid="auto-retry-note"');
  const wait = html.indexOf('data-testid="wait-note"');
  assert.ok(heading >= 0 && heading < trim && trim < note && note < wait, `heading ${heading} < trim ${trim} < note ${note} < wait ${wait}`);
  assert.match(html, /<p data-testid="auto-retry-note" style="[^"]*">YouTube is busy/, 'no role, no aria-live: the minutes change on every poll');
});

// ── no per-song deletion countdown (Jon, 2026-11-30: "remove 'deleted in 356 days' from every song") ──
// The retention stub above still exports formatExpiresIn -> 'in 24 hours' as a TRAP: if JobView
// ever imports it again, its output reads "in 24 hours" and the negatives below go red. Every
// kind of song (Free 24 h, a paid library 40 days out, a demo kept to 2099, no expiry at all),
// signed in and signed out, shows no countdown. Design D14 (audit #5): the plan sentence left
// Song info too (the Free 24-hour statement stays on the library and pricing pages).
test('no song shows "This song’s audio is deleted in …", signed in or out, Free, paid or demo', () => {
  const H = 3600 * 1000;
  const iso = (ms) => new Date(Date.now() + ms).toISOString();
  const info = (job, signedIn) => {
    globalThis.__playerProps = null;
    shim.__seed([job, false, undefined]);
    const html = renderToStaticMarkup(React.createElement(JobView, { id: job.id, signedIn }));
    assert.match(html, /data-testid="player"/, 'the job still reaches the done branch');
    assert.equal(globalThis.__playerProps.back.href, signedIn ? '/history' : '/', 'the signedIn prop reached JobView');
    return { lines: globalThis.__playerProps.songInfo.join('\n'), html };
  };
  const jobs = [
    ['free (24 h)', { ...DONE_JOB, expires_at: iso(23 * H) }],
    ['paid (40 days)', { ...DONE_JOB, expires_at: iso(40 * 24 * H), is_demo: false }],
    ['demo (2099)', { ...DONE_JOB, expires_at: '2099-12-31T00:00:00Z', is_demo: true }],
    ['no expires_at', { ...DONE_JOB, expires_at: null }],
  ];
  for (const [name, job] of jobs) {
    for (const signedIn of [true, false]) {
      const { lines, html } = info(job, signedIn);
      const ctx = `${name}, signed ${signedIn ? 'in' : 'out'}`;
      assert.doesNotMatch(lines, /is deleted|deleted in|in 24 hours|\bin \d+ (days?|hours?|minutes?)\b|expired/i, `${ctx}: Song info has a countdown: ${lines}`);
      assert.doesNotMatch(html, /deleted in|in 24 hours/i, `${ctx}: the page has a countdown`);
      assert.equal(lines, '', `${ctx}: an untrimmed song has no Song info line of its own`);
    }
  }
});

// ── P5.1 (Slice 1b): the song's title names it in the player and while it processes ──
// The worker now writes jobs.title for new songs and GET /api/jobs/:id returns it. The
// player's h1 is fed by jobLabel(job), which puts the title first; without a title it falls
// back to the file name, then to "YouTube song" for a link (never the raw URL or a video ID:
// design audit #12; old rows are not backfilled).
test('the player is titled by jobs.title when present, and by the file name or link when not', () => {
  renderJob({ ...DONE_JOB, title: 'Lucky Ticket' });
  assert.equal(globalThis.__playerProps.title, 'Lucky Ticket');
  renderJob(DONE_JOB);
  assert.equal(globalThis.__playerProps.title, 'take-5.mp3', 'no title: the old fallback, unchanged');
  renderJob({ ...DONE_JOB, original_filename: null, youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.equal(globalThis.__playerProps.title, 'YouTube song');
});

test('a song still processing is headed by its title too', () => {
  const html = renderJob({ ...DONE_JOB, status: 'separating', title: 'Lucky Ticket', youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', original_filename: null });
  assert.match(html, /<h1[^>]*>Lucky Ticket<\/h1>/);
  assert.doesNotMatch(html, /<h1[^>]*>https:/);
  const fallback = renderJob({ ...DONE_JOB, status: 'separating' });
  assert.match(fallback, /<h1[^>]*>take-5\.mp3<\/h1>/);
});

// ── QA A-04 (track A, 2026-11-18): the processing heading was the RAW URL ──────
// A link job with no title yet put "https://www.youtube.com/watch?v=…" in a
// centred 2xl <h1> with no wrapping; it ran off both edges at 390 px. The
// layout half (a long unbroken string stays inside a 360 px screen) is the
// real-Chromium test packages/web-browser-gate/test/processing-heading.test.mjs.
const headingOf = (html) => html.match(/<h1[^>]*data-testid="job-heading"[^>]*>([\s\S]*?)<\/h1>/);
test('A-04: before a title is known, a YouTube link is headed "YouTube song", never the raw URL or a video ID', () => {
  for (const [url, want] of [
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'YouTube song'],
    ['https://youtu.be/dQw4w9WgXcQ?si=abc123', 'YouTube song'],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ', 'YouTube song'],
    ['https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'YouTube song'],
  ]) {
    const html = renderJob({ ...DONE_JOB, status: 'downloading', title: null, original_filename: null, youtube_url: url });
    const h = headingOf(html);
    assert.ok(h, 'no processing heading rendered');
    assert.equal(h[1], want, `heading for ${url}`);
    assert.doesNotMatch(h[1], /https?:|\/\/|dQw4w9WgXcQ|·/, 'the heading still shows a URL or a video ID');
  }
  // Once the worker has the title, the title replaces it.
  const titled = headingOf(renderJob({ ...DONE_JOB, status: 'separating', title: 'Lucky Ticket', original_filename: null, youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  assert.equal(titled[1], 'Lucky Ticket');
});

test('A-04: a very long unbroken string wraps (overflow-wrap: anywhere) and a URL heading is bounded', () => {
  const LONG = 'A'.repeat(400);
  const html = renderJob({ ...DONE_JOB, status: 'separating', title: LONG });
  const tag = html.match(/<h1[^>]*data-testid="job-heading"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /overflow-wrap:anywhere/, 'the heading does not wrap a long unbroken string');
  // 30B: the heading and the artist line under it share one column, bounded like the page's other blocks.
  assert.match(html, /<div style="width:100%;max-width:560px;min-width:0"><h1[^>]*data-testid="job-heading"/, 'the heading is not bounded by its column');
  // A pathological link: the short form is still short.
  const url = `https://www.youtube.com/watch?v=${'x'.repeat(300)}`;
  const h = headingOf(renderJob({ ...DONE_JOB, status: 'separating', title: null, original_filename: null, youtube_url: url }));
  assert.equal(h[1], 'YouTube song', 'a long video ID leaked into the heading');
  // A link that is not YouTube is headed by its site name only, bounded.
  const other = headingOf(renderJob({ ...DONE_JOB, status: 'separating', title: null, original_filename: null, youtube_url: `https://${'a'.repeat(80)}.example.com/track/42` }));
  assert.ok(other[1].length <= 40, `short form is ${other[1].length} characters`);
  assert.doesNotMatch(other[1], /track|42|\//);
});

// ── demo songs (Slice 2a): played signed out, so the player says what the song is ──
test('a demo song: catalog title and band in the header, no extra Song info line (D14), no "Download loops"', () => {
  const demo = { ...DONE_JOB, id: '9c5ba587-0000-4000-8000-000000000001', title: '_Lucky_Ticket_-_MIX_1_07', is_demo: true, expires_at: '2099-12-31T00:00:00Z' };
  renderJob(demo);
  const p = globalThis.__playerProps;
  assert.equal(p.title, 'Lucky Ticket', 'the upload file name titled a demo song');
  assert.equal(p.artist, 'The Royal Sundowners');
  assert.equal(p.loopsHref, null, 'a demo offered loop cutting, which the route denies (P3.1)');
  assert.deepEqual(p.songInfo, [], 'design D14: the header names the song and band; no demo line in Song info');
  assert.equal(JobViewModule.DEMO_SONG_INFO, undefined);
  renderJob({ ...demo, input_trim_used_sec: 300, input_trim_source_sec: 372 });
  assert.deepEqual(globalThis.__playerProps.songInfo, ['Using the first 5:00 of a 6:12 song.'], 'a trimmed demo: the trim note only');
  // A demo row not in the catalog keeps its own label, still credited and still loop-free.
  renderJob({ ...demo, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: 'Some take' });
  assert.equal(globalThis.__playerProps.title, 'Some take');
  assert.equal(globalThis.__playerProps.loopsHref, null);
});

test('an ordinary job is unchanged: its own label, no artist prop, "Download loops" kept', () => {
  renderJob({ ...DONE_JOB, title: 'Lucky Ticket', is_demo: false });
  const p = globalThis.__playerProps;
  assert.equal(p.title, 'Lucky Ticket');
  assert.equal('artist' in p, false);
  assert.equal(p.loopsHref, `/loops?job=${DONE_JOB.id}`);
  assert.deepEqual(p.songInfo, []);
  assert.equal('onBack' in p, false);
});

// ── 29B (design jury round 1 on 30B's package E): the waiting page's order and the bar's name ──
const waitSeen = (await import(pathToFileURL(join(dir, 'WaitDemo.mjs')).href)).seen;

test('29B: the waiting page offers the demo, and "Start a new song" is the LAST thing on it', () => {
  const html = renderJob({ ...QUEUED_JOB, status: 'separating', updated_at: new Date().toISOString() });
  const demoAt = html.indexOf('data-testid="wait-demo"');
  const newAt = html.indexOf('Start a new song');
  assert.ok(demoAt > -1, 'the demo card is offered while the song is made');
  assert.ok(html.indexOf('data-testid="job-progress"') > -1 && html.indexOf('data-testid="job-progress"') < demoAt, 'progress first, then the demo');
  assert.ok(newAt > demoAt, '"Start a new song" comes after the demo card');
  const links = [...html.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map((m) => m[1]);
  assert.match(links.at(-1), /^Start a new song/, `the last link is "Start a new song" (links: ${links.join(' | ')})`);
  assert.equal(html.slice(newAt).includes('data-testid='), false, 'nothing with a test id renders after it');
});

test('29B: the demo bar is handed the song\'s own name, or null when there is none yet', () => {
  renderJob({ ...QUEUED_JOB, status: 'separating', title: 'Lucky Ticket', updated_at: new Date().toISOString() });
  assert.equal(waitSeen.props.songName, 'Lucky Ticket');
  assert.equal(waitSeen.props.offer, true);
  renderJob({ ...QUEUED_JOB, status: 'downloading', original_filename: null, youtube_url: 'https://www.youtube.com/watch?v=abcdefghijk', updated_at: new Date().toISOString() });
  assert.equal(waitSeen.props.songName, null, 'a link with no title yet is not named "YouTube song"');
  renderJob({ ...DONE_JOB, status: 'failed', title: 'Lucky Ticket', error_message_user: 'nope' });
  assert.equal(waitSeen.props.offer, false, 'no demo offered on a failed page');
  assert.deepEqual(waitSeen.props.state, { kind: 'failed' });
});
