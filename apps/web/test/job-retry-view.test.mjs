// Phase B B3 (#321): the failed box on /jobs/[id] — "Try this song again" (data-testid
// "job-retry"), "Upload again", the cap and 429 states, and the "Retry of" link — asserted on
// RENDERED markup of the REAL JobView (the job-page-render.test.mjs idiom: transpile into
// node_modules/.cache, stub the imports, seed useState positionally).
//
// Seeds, in JobView's useState order: [job, missing, trouble, attempt, retryInfo, retryNote,
// retryBusy]. The effect that FETCHES retryInfo is exercised end to end by the browser journey
// j13-retry (real Chromium, real routes); this file covers what each state renders as.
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
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-retry-view-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};

const reactShim = put(
  'react-shim.mjs',
  `let seeds = []; let cursor = 0;
   export function __seed(v) { seeds = v; cursor = 0; }
   export function useState(initial) {
     const i = cursor++;
     const seeded = i < seeds.length && seeds[i] !== undefined;
     return [seeded ? seeds[i] : (typeof initial === 'function' ? initial() : initial), () => {}];
   }
   export function useRef(initial) { return { current: initial }; }
   export function useEffect() {}
   export function useMemo(fn) { return fn(); }
   export function useCallback(fn) { return fn; }`,
);
const el = (name, testid) =>
  put(`${name}.mjs`, `import { createElement } from 'react';
   export function ${name}() { return createElement('div', { 'data-testid': '${testid}' }); }
   export default ${name};`);
const playerMod = el('Player', 'player');
const jobProgressMod = el('JobProgress', 'job-progress');
const linkMod = put('next-link.mjs', `import { createElement } from 'react';
  export default function Link({ href, children, ...rest }) { return createElement('a', { href: String(href), ...rest }, children); }`);
const retentionMod = put('retention.mjs', `export const isDemoRow = (j) => j?.is_demo === true;`);
const jobPollMod = put('job-poll.mjs', toJs(read('src/lib/job-poll.ts')));
const errorCopyMod = put('error-copy.mjs', toJs(read('src/lib/error-copy.ts')));
const inputTrimMod = put('input-trim.mjs', toJs(read('src/lib/input-trim.ts')));
const jobLabelMod = put('job-label.mjs', toJs(read('src/lib/job-label.ts')));
const jobRetryInfoMod = put('job-retry-info.mjs', toJs(read('src/lib/job-retry-info.ts')));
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
const demoCatalogMod = put('demo-catalog.mjs', toJs(read('src/lib/demo-catalog.ts')));
const js = toJs(read('src/app/jobs/[id]/JobView.tsx'))
  .replace(/from ['"]@\/components\/play\/WaitDemo['"]/g, `from '${waitDemoMod}'`)
  .replace(/from ['"]@\/lib\/job-progress['"]/g, `from '${jobProgressLibMod}'`)
  .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${songTitleMod}'`)
  .replace(/from ['"]react['"]/g, `from '${reactShim}'`)
  .replace(/from ['"]@\/components\/play\/Player['"]/g, `from '${playerMod}'`)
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
  .replace(/from ['"]@\/lib\/demo-catalog['"]/g, `from '${demoCatalogMod}'`);
writeFileSync(join(dir, 'JobView.mjs'), js);
const unresolved = [...js.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((s) => !s.startsWith('.') && s !== 'react/jsx-runtime');

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const shim = await import(pathToFileURL(join(dir, 'react-shim.mjs')).href);
const JobViewMod = await import(pathToFileURL(join(dir, 'JobView.mjs')).href);
const JobView = JobViewMod.default;
const copy = await import(pathToFileURL(join(dir, 'error-copy.mjs')).href);

const ORIG = '11111111-1111-4111-8111-111111111111';
const LINK_FAILED = Object.freeze({
  id: '22222222-2222-4222-8222-222222222222',
  status: 'failed',
  input_kind: 'youtube',
  youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  original_filename: null,
  title: 'A song',
  error_code: 'FETCH_PROXY_FAILED',
  error_message_user: 'Something went wrong on our end fetching this video. Try again later.',
  expires_at: null,
  loops: [],
  events: [],
});
const UPLOAD_FAILED = Object.freeze({ ...LINK_FAILED, input_kind: 'upload', youtube_url: null, original_filename: 'take.mp3', error_code: 'SEPARATION_FAILED' });

function render(job, retryInfo, retryNote, retryBusy) {
  shim.__seed([job, false, undefined, undefined, retryInfo, retryNote, retryBusy]);
  return renderToStaticMarkup(React.createElement(JobView, { id: job.id }));
}
const decode = (s) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const button = (html) => html.match(/<button[^>]*data-testid="job-retry"[^>]*>([^<]*)<\/button>/);
const primaryCount = (html) => (html.match(/class="jp-primary"/g) ?? []).length;

test('harness: every JobView import is stubbed, and a seeded failed job reaches the failed box', () => {
  assert.deepEqual(unresolved, []);
  const html = render(LINK_FAILED, null);
  assert.match(html, /Something went wrong/);
  assert.doesNotMatch(html, /Loading…/);
});

test('AC1: an eligible failed link job shows "Try this song again" (job-retry), ≥ 44 px, one primary fill', () => {
  const html = render(LINK_FAILED, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null });
  const b = button(html);
  assert.ok(b, 'no job-retry button rendered');
  assert.equal(decode(b[1]), copy.RETRY_BUTTON_LABEL);
  assert.notEqual(copy.RETRY_BUTTON_LABEL, 'Try again');
  assert.match(b[0], /min-height:48px/);
  assert.match(b[0], /class="jp-primary"/);
  assert.equal(primaryCount(html), 1, 'the retry is the one primary fill; Start a new song steps down');
  assert.match(decode(html), new RegExp(copy.RETRY_COST_FREE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(html, /href="\/"[^>]*>Start a new song</);
});

test('a charged retry says it uses 1 of your songs before the tap', () => {
  const html = decode(render(LINK_FAILED, { action: 'eligible', retries_left: 1, charge: 'charged' }));
  assert.ok(html.includes(copy.RETRY_COST_CHARGED));
  assert.ok(!html.includes(copy.RETRY_COST_FREE));
});

test('AC1: not eligible (none), not yet known (null) → no button; Start a new song is the primary', () => {
  for (const info of [null, { action: 'none' }]) {
    const html = render(LINK_FAILED, info);
    assert.equal(button(html), null, JSON.stringify(info));
    assert.match(html, /class="jp-primary"[^>]*>Start a new song</);
  }
});

test('AC1: a failed upload shows "Upload again" and never a retry button', () => {
  for (const info of [null, { action: 'eligible', retries_left: 2, charge: 'free' }]) {
    const html = render(UPLOAD_FAILED, info);
    assert.equal(button(html), null);
    assert.match(html, /data-testid="job-upload-again"[^>]*>Upload again</);
    assert.match(html, /href="\/"[^>]*data-testid="job-upload-again"|data-testid="job-upload-again"[^>]*href="\/"|<a href="\/" class="jp-primary" data-testid="job-upload-again"/);
  }
});

test('AC2: after 2 retries (cap) → no button, the limit sentence', () => {
  const html = decode(render(LINK_FAILED, { action: 'cap_reached', retry_of: ORIG }));
  assert.equal(button(html), null);
  assert.match(html, /data-testid="job-retry-limit"/);
  assert.ok(html.includes(copy.RETRY_LIMIT_MSG));
});

test('AC6 / C-1: a 429 retry keeps the button and says why', () => {
  const html = decode(render(LINK_FAILED, { action: 'eligible', retries_left: 2, charge: 'free' }, "You're adding songs too fast. Wait a minute, then try again."));
  assert.ok(button(html), 'the button must still be offered after a 429');
  assert.match(html, /role="status" data-testid="job-retry-note"[^>]*>You're adding songs too fast/);
});

test('busy: the button is disabled while the retry is being started (no double POST from one page)', () => {
  const html = render(LINK_FAILED, { action: 'eligible', retries_left: 2, charge: 'free' }, null, true);
  assert.match(button(html)[0], /disabled=""/);
});

test('already retried (another tab) → no button, a link to the new try', () => {
  const html = decode(render(LINK_FAILED, { action: 'already_retried', retried_by: ORIG }));
  assert.equal(button(html), null);
  assert.match(html, new RegExp(`data-testid="job-retry-already"[^>]*>${copy.RETRY_ALREADY_MSG} <a href="/jobs/${ORIG}">${copy.RETRY_GO_TO_LABEL}</a>`));
});

test('AC7: a retry\'s page links "Retry of" its original — failed and processing', () => {
  const failed = decode(render(LINK_FAILED, { action: 'eligible', retries_left: 1, charge: 'free', retry_of: ORIG }));
  assert.match(failed, new RegExp(`data-testid="job-retry-of"[^>]*>Retry of <a href="/jobs/${ORIG}"[^>]*>your earlier try</a>`));
  const processing = decode(render({ ...LINK_FAILED, status: 'queued', error_code: null }, { action: 'none', retry_of: ORIG }));
  assert.match(processing, new RegExp(`data-testid="job-retry-of"[^>]*>Retry of <a href="/jobs/${ORIG}"`));
  // An original (retry_of null) has no such line.
  assert.doesNotMatch(render(LINK_FAILED, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null }), /job-retry-of/);
});

test('the poll panel\'s "Try again" is untouched and distinct from the retry button', () => {
  const html = render({ ...LINK_FAILED, status: 'queued' }, null);
  void html;
  const src = read('src/app/jobs/[id]/JobView.tsx');
  assert.match(src, />\s*Try again\s*</, 'the unreachable panel keeps its Try again');
  assert.match(src, /data-testid="job-retry"/);
});

test('review R1: the "Retry of" link is a ≥ 24 px tap target', () => {
  const html = render(LINK_FAILED, { action: 'none', retry_of: ORIG });
  const a = html.match(/<a[^>]*data-testid="job-retry-of-link"[^>]*>/)?.[0];
  assert.ok(a, 'no Retry of link');
  assert.match(a, /display:inline-block/);
  assert.match(a, /min-height:24px/);
});

test('review R1: a used-up trial (GET trial_used) → no button, the retry-specific line (no credit pack)', () => {
  const html = decode(render(LINK_FAILED, { action: 'trial_used', message: copy.RETRY_TRIAL_USED_MSG }));
  assert.equal(button(html), null);
  assert.ok(html.includes(copy.RETRY_TRIAL_USED_MSG));
  assert.doesNotMatch(copy.RETRY_TRIAL_USED_MSG, /credit/i);
});

test('#476: a trial_used answer WITHOUT a message renders the posture-free fallback, never a beta or buy line', () => {
  const html = decode(render(LINK_FAILED, { action: 'trial_used' }));
  assert.equal(button(html), null);
  assert.ok(html.includes(copy.RETRY_TRIAL_USED_FALLBACK_MSG), 'fallback missing');
  assert.ok(!html.includes(copy.RETRY_TRIAL_USED_MSG_CHECKOUT_OFF), 'client picked the checkout-off posture');
  assert.doesNotMatch(html, /during the beta|Pick a plan/);
});

// #778: while the retry facts for the failed job are still being asked for (RETRY_PENDING, also
// the initial state), the failed box shows NO action: "Start a new song" as the primary fill for
// a moment, then "Try this song again" at the same place, was a mis-tap on a phone.
function renderProps(job, retryInfo, props) {
  shim.__seed([job, false, undefined, undefined, retryInfo]);
  return renderToStaticMarkup(React.createElement(JobView, { id: job.id, ...props }));
}
const START = /Start a new song</; // the box's action, not the page's top "Start a new song →" back link
// The failed box only: from its start to the page's quiet "Back to your songs" under it (29B), when that is there.
const failedBox = (html) => {
  const box = html.slice(html.indexOf('data-testid="job-failed"'));
  const back = box.indexOf('data-testid="job-failed-songs"');
  return back < 0 ? box : box.slice(0, box.lastIndexOf('<a ', back));
};

test('#778: a signed-in failed link job with the retry facts pending shows no action at all', () => {
  for (const info of ['pending', undefined /* the initial state */]) {
    const html = render(LINK_FAILED, info);
    assert.match(html, /data-testid="job-failed"/);
    // Review round 1 (27B): the wait is said to a screen reader (a polite status line, visually
    // hidden), not an empty element with aria-busy that announces nothing.
    const pend = html.match(/<p ([^>]*data-testid="job-retry-pending"[^>]*)>([^<]*)<\/p>/);
    assert.ok(pend, `the pending status line is rendered (${String(info)})`);
    assert.match(pend[1], /role="status"/, String(info));
    assert.match(pend[1], /position:absolute/, 'visually hidden (SR_ONLY)');
    assert.match(pend[1], /clip:rect\(0 0 0 0\)/, 'visually hidden (SR_ONLY)');
    assert.doesNotMatch(pend[1], /aria-busy/, 'aria-busy on a live region would mute it');
    assert.equal(decode(pend[2]), 'Checking whether this song can be retried…', String(info));
    assert.equal(JobViewMod.RETRY_PENDING_HINT, 'Checking whether this song can be retried…');
    assert.equal(button(html), null, String(info));
    assert.doesNotMatch(failedBox(html), START, String(info));
    assert.equal(primaryCount(html), 0, String(info));
  }
});

test('#778: pending never hides the actions of a box that does not ask (signed out, upload)', () => {
  const signedOut = renderProps(LINK_FAILED, 'pending', { signedIn: false });
  assert.doesNotMatch(signedOut, /job-retry-pending/);
  assert.match(signedOut, /class="jp-primary"[^>]*>Start a new song</);
  const upload = renderProps(UPLOAD_FAILED, 'pending');
  assert.doesNotMatch(upload, /job-retry-pending/);
  assert.match(upload, /data-testid="job-upload-again"[^>]*>Upload again</);
});

test('#778: pending on a processing job hides nothing it showed before (no failed box, no Retry of)', () => {
  const html = render({ ...LINK_FAILED, status: 'queued', error_code: null }, 'pending');
  assert.doesNotMatch(html, /job-retry-pending|job-retry-of|data-testid="job-failed"/);
  assert.match(html, /data-testid="job-progress"/);
});

// #896: role="alert" wraps the heading and reason only. The retry facts arriving (and a cooldown
// re-check) change what is below it, so no screen reader re-reads the alert when they do.
test('#896: the failed alert holds no retry action, pending line, cost or note, whatever the retry facts say', () => {
  // retry_of is a retry fact too: the "Retry of your earlier try" line arrives with them, so it
  // must sit outside the alert (review round 1, sonnet N9 / fable B1).
  const infos = ['pending', { action: 'eligible', charge: 'free' }, { action: 'cooldown', retry_after_s: 30 }, { action: 'cap_reached' }, null,
    { action: 'eligible', charge: 'free', retry_of: ORIG }, { action: 'cap_reached', retry_of: ORIG }];
  for (const info of infos) {
    const html = render(LINK_FAILED, info);
    if (info && info.retry_of) assert.match(html, /data-testid="job-retry-of"/, `setup: the retry-of line is on the page (${JSON.stringify(info)})`);
    const m = html.match(/<div role="alert" data-testid="job-failed-alert">(.*?)<\/div>/);
    assert.ok(m, `no failed alert (${JSON.stringify(info)})`);
    assert.doesNotMatch(m[1], /job-retry-of/, `the retry-of line is inside the alert (${JSON.stringify(info)})`);
    assert.match(m[1], /^<h1[^>]*>We couldn’t finish “A song”<\/h1><p[^>]*>[^<]+<\/p>$/, `the alert is not just the heading and reason (${JSON.stringify(info)})`);
    assert.doesNotMatch(html.match(/<div class="jp-failed"[^>]*>/)[0], /role=/, 'the whole panel is the alert again');
    assert.equal((html.match(/role="alert"/g) || []).length, 1, `one alert on the page (${JSON.stringify(info)})`);
  }
});

// ── 30B item 3: the box offers what THIS account can do (GET options) ───────────────────────
const OPT = { upload_helps: true, upload: 'none', credits: 0, links: 'ok', resets_at: null, paid: false, can_buy: true };
const withOptions = (o, action = 'none') => {
  const info = action === 'eligible' ? { action, retries_left: 2, charge: 'free' } : { action };
  return failedBox(decode(render(LINK_FAILED, { ...info, options: { ...OPT, ...o } })));
};
const links = (html) => [...html.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => [m[2], m[1].match(/href="([^"]*)"/)[1], /jp-primary/.test(m[1])]);
const noteOf = (html) => (html.match(/data-testid="job-options-note"[^>]*>(.*?)<\/p>/)?.[1] ?? '').replace(/<[^>]+>/g, '');

test('options: what each account is offered, in order, with one primary, and what it is told', () => {
  const ANOTHER = (p) => ['Try another link', '/#tool', p];
  const PLANS = (t) => [t, '/pricing', false];
  const UP = 'Upload the file';
  for (const [name, o, wantLinks, wantNote] of [
    ['Free, songs left', { upload: 'plan' }, [[UP, '/#tool', true], ANOTHER(false)], 'An upload counts as 1 of your monthly songs.'],
    ['Free, songs left, credits held', { upload: 'plan', credits: 2 }, [[UP, '/#tool', true], ANOTHER(false)], 'An upload counts as 1 of your monthly songs.'],
    ['Free, 1 credit, out of songs, a trial link left', { upload: 'credit', credits: 1 }, [[UP, '/#tool', true], ANOTHER(false)], 'An upload uses your 1 credit.'],
    ['Free, out of songs, no credits, a trial link left', {}, [ANOTHER(true)], "Your trial songs work for links, not uploads. You've used all your monthly songs."],
    ['the same, an upload would not help', { upload_helps: false }, [ANOTHER(true)], ''],
    ['Free, 10 credits, out of songs', { upload: 'credit', credits: 10, links: 'used_up' }, [[UP, '/#tool', true], PLANS('See Pro')], "You've used all your songs for this month. An upload uses 1 of your 10 credits. See Pro"],
    ['Pro', { upload: 'plan', paid: true }, [[UP, '/#tool', true], ANOTHER(false)], 'An upload counts as 1 of your monthly songs.'],
    ['Pro, out of songs', { paid: true, links: 'used_up' }, [['Go to your songs', '/history', true]], "You've used all your songs for this month."],
    ['Pro, out of songs, links switched off', { paid: true, links: 'off' }, [['Go to your songs', '/history', true]], ''],
    ['Free, nothing left', { links: 'used_up' }, [['Go to your songs', '/history', true], PLANS('See Pro')], "You've used all your songs for this month. See Pro"],
    ['Free, checkout off, nothing left', { links: 'used_up', can_buy: false }, [['Go to your songs', '/history', true]], "You've used all your songs for this month."],
    ['links off, songs left', { links: 'off', upload: 'plan' }, [[UP, '/#tool', true]], 'An upload counts as 1 of your monthly songs.'],
    ['links off, nothing left', { links: 'off' }, [['Go to your songs', '/history', true], PLANS('See Pro')], "You've used all your songs for this month. See Pro"],
    ['links off, month used up, a credit held', { links: 'off', upload: 'credit', credits: 1 }, [[UP, '/#tool', true]], 'An upload uses your 1 credit.'],
    ['a live stream or a bad link', { upload_helps: false }, [ANOTHER(true)], ''],
    ['an upload would not help, credits held', { upload_helps: false, upload: 'credit', credits: 3 }, [ANOTHER(true)], ''],
    ['an upload would not help, out of songs', { upload_helps: false, links: 'used_up' }, [['Go to your songs', '/history', true], PLANS('See Pro')], "You've used all your songs for this month. See Pro"],
  ]) {
    const html = withOptions(o);
    assert.deepEqual(links(html), wantLinks, name);
    assert.equal(noteOf(html), wantNote, name);
    assert.equal(primaryCount(html), 1, name);
    assert.doesNotMatch(html, START, name);
  }
});

test('options: after "we added a free upload", the cost line says that it is a credit', () => {
  const job = { ...LINK_FAILED, error_message_user: "YouTube blocked it. This didn't count toward your monthly songs. We added a free upload to your account." };
  const note = (o) => noteOf(failedBox(decode(render(job, { action: 'none', options: { ...OPT, ...o } }))));
  assert.equal(note({ upload: 'credit', credits: 1 }), 'A free upload is 1 credit. You have 1.');
  assert.equal(note({ upload: 'credit', credits: 4 }), 'A free upload is 1 credit. You have 4.');
  assert.equal(note({ upload: 'plan', credits: 1 }), 'An upload counts as 1 of your monthly songs. The free upload is 1 credit, for when those run out.');
  assert.equal(note({ upload: 'plan', credits: 0 }), 'An upload counts as 1 of your monthly songs.', 'the added credit is already spent');
  assert.equal(note({ upload: 'plan', paid: true, credits: 1 }), 'An upload counts as 1 of your monthly songs.', 'a paid plan now: no credit is spent');
  const gaveSongOnly = { ...LINK_FAILED, error_message_user: "YouTube blocked it. This didn't count toward your monthly songs." };
  assert.equal(noteOf(failedBox(decode(render(gaveSongOnly, { action: 'none', options: { ...OPT, upload: 'credit', credits: 1 } })))), 'An upload uses your 1 credit.', 'a song given back with no upload added: the usual line');
});

test('options: the second link is a full 44 px tap target without a retry button too', () => {
  const html = withOptions({ upload: 'credit', credits: 1 });
  assert.match(html.match(/<a [^>]*data-testid="job-another-link"[^>]*>/)[0], /min-height:44px/);
});

test('options with a retry: the retry is the one primary, the upload is "instead"', () => {
  const html = withOptions({ upload: 'credit', credits: 2 }, 'eligible');
  assert.ok(button(html));
  assert.equal(primaryCount(html), 1);
  // 30B R2: one step. With "Try this song again" on screen, another link is not the way to this song.
  assert.deepEqual(links(html), [['Upload the file instead', '/#tool', false]]);
  assert.ok(html.indexOf('data-testid="job-retry"') < html.indexOf('data-testid="job-upload-file"'));
  for (const id of ['job-upload-file']) {
    assert.match(html.match(new RegExp(`<a [^>]*data-testid="${id}"[^>]*>`))[0], /min-height:44px/, 'a 44 px tap target');
  }
});

test('the reset day is in the note, and a bad date is left out', () => {
  assert.equal(copy.songsUsedUpMessage('2027-01-01T12:00:00Z', 'UTC'), "You've used all your songs for this month. You get more on January 1.");
  assert.equal(copy.songsUsedUpMessage('2027-01-01T00:00:00Z', 'America/Vancouver'), "You've used all your songs for this month. You get more on December 31.");
  for (const bad of [null, '', 'soon']) assert.equal(copy.songsUsedUpMessage(bad), "You've used all your songs for this month.");
  assert.equal(copy.trialLinksOnlyMessage('2027-01-01T12:00:00Z', 'UTC'), "Your trial songs work for links, not uploads. You've used all your monthly songs. You get more on January 1.");
  assert.match(noteOf(withOptions({ links: 'used_up', resets_at: '2027-01-10T12:00:00Z' })), /You get more on January (9|10|11)\./);
});

// ── 29B (design jury round 1 on 30B's R2): the failed page's quiet way back ─────────────────
// Someone who pasted a link may have no file to upload, so "Upload the file" alone can leave them
// nowhere to go. Under the box, beside its one next step: "Back to your songs", a plain link.
const backToSongs = (html) => html.match(/<a ([^>]*data-testid="job-failed-songs"[^>]*)>([^<]*)<\/a>/);

test('29B: a signed-in failed song has a quiet "Back to your songs" under its box, after its one next step', () => {
  for (const [name, html] of [
    ['link, retry facts pending', render(LINK_FAILED, 'pending')],
    ['link, upload offered', decode(render(LINK_FAILED, { action: 'none', options: { ...OPT, upload: 'plan', links: 'off' } }))],
    ['link, retry offered', decode(render(LINK_FAILED, { action: 'eligible', charge: 'free', retries_left: 2, options: { ...OPT, upload: 'plan' } }))],
    ['upload', render(UPLOAD_FAILED, null)],
  ]) {
    const m = backToSongs(html);
    assert.ok(m, `no way back (${name})`);
    assert.equal(m[2], 'Back to your songs', name);
    assert.equal(JobViewMod.BACK_TO_SONGS_LABEL, 'Back to your songs');
    assert.match(m[1], /href="\/history"/, name);
    assert.match(m[1], /class="jp-back"/, `quiet, not a second primary (${name})`);
    assert.ok(html.indexOf('data-testid="job-failed-songs"') > html.indexOf('data-testid="job-failed-alert"'), `after the box (${name})`);
    assert.equal(failedBox(html).includes('job-failed-songs'), false, `outside the box (${name})`);
    assert.equal(primaryCount(html), name.includes('pending') ? 0 : 1, `still one next step (${name})`);
  }
});

test('29B: no "Back to your songs" when the box\'s own step already is "Go to your songs", or for someone signed out', () => {
  const both = decode(render(LINK_FAILED, { action: 'none', options: { ...OPT, paid: true, links: 'used_up' } }));
  assert.match(both, /data-testid="job-go-to-songs"/, 'setup: the box goes to the library itself');
  assert.equal(backToSongs(both), null, 'two links to the same library');
  assert.equal(backToSongs(renderProps(LINK_FAILED, null, { signedIn: false })), null, 'a signed-out page has no library');
  assert.equal(backToSongs(render({ ...LINK_FAILED, status: 'separating', error_code: null }, null)), null, 'only the failed page');
});

test('links off with an upload to offer: the box says why the button asks for a file', () => {
  const html = decode(render(LINK_FAILED, { action: 'none', options: { ...OPT, upload: 'plan', links: 'off' } }));
  assert.match(html, /YouTube links are off right now, so upload the file to try again\./);
  assert.doesNotMatch(decode(render(LINK_FAILED, { action: 'none', options: { ...OPT, upload: 'plan' } })), /YouTube links are off/);
});
