// The play-along SCREEN (design v1.4, P1.1–P1.4, P2.1; Slice 1a):
// components/play/PlayerScreen.tsx, reached through PlayerView, rendered from
// the REAL module graph (test/helpers/module-graph.mjs). Only ChordOverlay is
// stubbed (it pulls onnxruntime-web): the stub reports which view it was asked
// for and, when told the song has no chords, renders the `emptyStage` it was
// handed — which is exactly what the real overlay does (ChordOverlay.tsx,
// view="stage").
//
// What this cannot cover: layout and paint (no layout engine). The 100svh
// screen, the sheet and the desktop columns are measured in real Chromium by
// packages/web-browser-gate (player-text-size, chord-phone-view).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs'; // node-safe strict assert: a failing check on an element fails fast, by name (#810)
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({
  name: 'play-player-screen',
  entries: ['components/play/Player.tsx', 'components/play/Sheet.tsx', 'app/jobs/[id]/JobView.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement, useEffect } from 'react';
      export const ChordOverlay = (props) => {
        useEffect(() => {
          if (props.onNowNext && globalThis.__nowNext) props.onNowNext(globalThis.__nowNext);
        }, [props.onNowNext]);
        useEffect(() => {
          if (props.onHasChords) props.onHasChords(!globalThis.__noChords);
        }, [props.onHasChords]);
        if (props.view === 'stage' && globalThis.__noChords)
          return typeof props.emptyStage === 'function' ? props.emptyStage(globalThis.__noChordsReason ?? null) : props.emptyStage;
        return createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view), 'data-position': String(props.positionSec), 'data-simplify': String(props.simplify), 'data-transpose': String(props.transpose), 'data-key': String(props.musicalKey), 'data-playing': String(props.playing) });
      };
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
    'components/JobProgress.tsx': "export function JobProgress() { return null; }",
  },
  packages: {
    'next/link': "import { createElement } from 'react'; export default function Link(p) { return createElement('a', p); }",
  },
});

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const Player = await import(graph.url('components/play/Player.tsx'));
const Sheet = await import(graph.url('components/play/Sheet.tsx'));
const JobViewMod = await import(graph.url('app/jobs/[id]/JobView.tsx'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SECTIONS = [
  { startSec: 0, endSec: 9, label: 'intro' },
  { startSec: 9, endSec: 47, label: 'verse' },
  { startSec: 47, endSec: 66, label: 'chorus' },
  { startSec: 66, endSec: 104, label: 'verse' },
];
const snap = (over = {}) => ({
  status: 'ready',
  positionSec: 20,
  durationSec: 120,
  stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
  loop: null,
  degraded: null,
  error: null,
  ...over,
});
const noop = () => {};
const viewProps = (over = {}) => ({
  jobId: 'job-1', phase: { kind: 'ready' }, snapshot: snap(), sections: SECTIONS,
  onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
  title: 'Lucky Ticket', bpm: 101.6, musicalKey: 'A# major',
  ...over,
});
const ssr = (over) => renderToStaticMarkup(React.createElement(Player.PlayerView, viewProps(over)));
const decode = (h) => h.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/**
 * A stand-in for Player's engine wiring: `onLoop` is applied to the snapshot
 * the view renders (as the real engine does through setLoop -> subscribe),
 * unless `reject` is set (an engine that refuses the loop). Also records calls.
 */
function EngineEcho({ calls, reject = false, phase = { kind: 'ready' }, loopOverride, positionSec, status, ...over }) {
  const [loop, setLoop] = React.useState(null);
  const shownLoop = loopOverride !== undefined ? loopOverride : loop;
  return React.createElement(Player.PlayerView, viewProps({
    ...over,
    phase,
    snapshot: snap({ loop: shownLoop, ...(positionSec !== undefined ? { positionSec } : {}), ...(status ? { status } : {}) }),
    onLoop: (r) => {
      calls.push(r);
      if (!reject) setLoop(r);
    },
  }));
}

/** Make the desktop query answer `desktop` for the life of one withDom(). */
function setMedia(desktop) {
  globalThis.matchMedia = () => ({ matches: desktop, addEventListener() {}, removeEventListener() {} });
}

// ═══ P1.1 — the layout ═══════════════════════════════════════════════════════

test('P1.1: header → chord stage → section strip → seek line → transport, in that order', () => {
  const h = ssr();
  const at = (re) => h.search(re);
  const order = [/<header/, /data-view="stage"/, /data-testid="section-strip"/, /data-testid="transport-seek"/, /data-testid="transport-play"/];
  const idx = order.map(at);
  assert.ok(idx.every((i) => i >= 0), JSON.stringify(idx));
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'out of order');
  assert.match(h, /data-player-fullscreen=""/);
});

test('P1.1 header: back · the song title as THE h1 · "<BPM> BPM · <key>" with sr-only "Detected: " · ⋯', () => {
  const h = decode(ssr());
  assert.equal((h.match(/<h1/g) || []).length, 1);
  assert.match(h, /<h1[^>]*data-testid="player-title"[^>]*>Lucky Ticket<\/h1>/);
  assert.match(h, /<span class="facts" data-testid="player-facts"><span class="sr">Detected: <\/span>102 BPM · B♭ major<\/span>/);
  assert.match(h, /<a class="back" href="\/history" aria-label="Back to song library">/);
  // QA S8: the server render has not heard from the overlay yet (no chords), and no onSpeed here.
  // D6: Rename parts is in Song info now, so the 4-part fixture does not name it on ⋯.
  assert.match(h, /<button[^>]*aria-label="More: count-in, add to set list, song info, send feedback"[^>]*aria-expanded="false"/);
  assert.match(decode(ssr({ artist: 'The Royal Sundowners' })), /102 BPM · B♭ major<\/span><span class="artist">The Royal Sundowners<\/span>/);
  // 27C PR-2 replaces Phase A's 20px white BPM · key chip (R01 I1): see the tests below.
  const css = read('src/components/play/Player.module.css');
  const chip = css.match(/\n\.facts\s*\{([^}]*)\}/)[1];
  assert.doesNotMatch(chip, /accent|chord-now|#f59e0b/i);
});

// ═══ 27C PR-2 (R01 I1 / V5 P04): the song title is THE header text ═══════════
// The CSS module's declared values are read as text: happy-dom has no layout, so the
// real-Chromium gate (packages/web-browser-gate, s3-player-polish QA-03/QA-05) measures
// the wrap; this pins the hierarchy those values make.
const cssBlock = (css, sel, from = 0) => {
  const re = new RegExp(`\\n[ \\t]*${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
  re.lastIndex = from;
  const m = re.exec(css);
  return m ? m[1] : null;
};
const TOKEN_PX = { '--text-12': 12, '--text-base': 13, '--text-md': 14, '--text-lg': 16, '--text-xl': 20, '--text-2xl': 24 };
// Throws on a value it cannot read (rem, an unknown token, no font-size): a null would
// coerce to 0 in a comparison, so `24 > null` passed (R1 B2, mutant R3: desktop .sub 1.75rem).
const px = (block) => {
  const v = /font-size:\s*([^;]+);/.exec(block ?? '')?.[1].trim();
  if (v && /^\d+px$/.test(v)) return Number.parseInt(v, 10);
  const t = v ? /^var\((--[a-z0-9-]+)\)$/.exec(v) : null;
  if (!t || !(t[1] in TOKEN_PX)) throw new Error('unreadable font-size: ' + v);
  return TOKEN_PX[t[1]];
};
const weight = (block) => {
  const v = /font-weight:\s*([^;]+);/.exec(block)?.[1].trim();
  return { 'var(--weight-normal)': 400, 'var(--weight-medium)': 500, 'var(--weight-semibold)': 600, 'var(--weight-bold)': 700 }[v] ?? Number(v);
};

test('27C PR-2 header: the title h1 comes FIRST, then the one meta line "<BPM> BPM · <key>" (then the artist)', () => {
  const h = decode(ssr({ artist: 'The Royal Sundowners' }));
  const titleAt = h.search(/<h1[^>]*data-testid="player-title"/);
  const metaAt = h.search(/data-testid="player-meta"/);
  const factsAt = h.search(/data-testid="player-facts"/);
  assert.ok(titleAt >= 0 && metaAt >= 0 && factsAt >= 0, JSON.stringify({ titleAt, metaAt, factsAt }));
  assert.ok(titleAt < metaAt && metaAt < factsAt, `title ${titleAt} must precede the meta line ${metaAt} (facts ${factsAt})`);
  // The meta line is a SIBLING after the h1, never inside it.
  assert.match(h, /<h1[^>]*>Lucky Ticket<\/h1><span class="sub" data-testid="player-meta"><span class="facts" data-testid="player-facts"><span class="sr">Detected: <\/span>102 BPM · B♭ major<\/span><span class="artist">The Royal Sundowners<\/span><\/span>/);
  // Text format unchanged: "<BPM> BPM · <key>".
  assert.match(h, />102 BPM · B♭ major<\/span>/);
});

test('27C PR-2 header: a long title is one line cut with an ellipsis at every width (R6, Jon 12-13), and the h1 names it in full (title attribute + text)', () => {
  const long = 'A Very Long Song Title That Will Never Fit On A 320 Pixel Phone Header';
  const h = decode(ssr({ title: long }));
  assert.match(h, new RegExp(`<h1 class="title" data-testid="player-title" title="${long}">${long}</h1>`));
  assert.match(decode(ssr()), /<h1 class="title" data-testid="player-title" title="Lucky Ticket">Lucky Ticket<\/h1>/);
  const t = cssBlock(read('src/components/play/Player.module.css'), '.title');
  assert.match(t, /white-space:\s*nowrap;/);
  assert.match(t, /overflow:\s*hidden;/);
  assert.match(t, /text-overflow:\s*ellipsis;/);
});

// R6 (Jon 12-13, FINAL): NO 2-line clamp anywhere. The title is ONE line at every width (phone,
// landscape, desktop), cut with an ellipsis; the full title is in Song info (reachable on touch)
// and in the h1's text and `title`. The drawn result is measured in s3-player-polish "R6".
test('27C PR-2 R6 header CSS: no line clamp anywhere; every .title rule (base and every media block) keeps the one-line cut', () => {
  const css = read('src/components/play/Player.module.css');
  assert.doesNotMatch(css, /line-clamp\s*:/, 'no line-clamp (standard or -webkit-) in the player sheet');
  assert.doesNotMatch(css, /display\s*:\s*-webkit-box/, 'no -webkit-box in the player sheet');
  const base = cssBlock(css, '.title');
  for (const re of [/white-space:\s*nowrap;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/]) assert.match(base, re, `base .title keeps ${re}`);
  // No later .title rule (in any @media) lets the title wrap.
  const rules = [...css.matchAll(/(^|[\s,}])\.title\s*\{([^}]*)\}/g)].map((m) => m[2]);
  assert.ok(rules.length >= 1, 'a .title rule exists');
  for (const r of rules) assert.doesNotMatch(r, /white-space:\s*(normal|pre-wrap|pre-line|break-spaces)|line-clamp|-webkit-box/, `a .title rule wraps the title: ${r.trim()}`);
});

test('27C PR-2 header CSS: the title is larger and heavier than BPM · key (which stays 20px #fff, B3), on phone and desktop; the artist is quiet', () => {
  const css = read('src/components/play/Player.module.css');
  const title = cssBlock(css, '.title');
  const sub = cssBlock(css, '.sub');
  const facts = cssBlock(css, '.facts');
  // Addendum v2.4 B3: BPM and key 20px, #fff (readable from a music stand at 70 cm). Never smaller.
  assert.equal(px(facts), 20, `BPM · key ${px(facts)}px`);
  assert.match(facts, /color:\s*var\(--text-primary\);/);
  assert.match(facts, /font-variant-numeric:\s*tabular-nums;/);
  // The hierarchy comes from the TITLE: larger and heavier than BPM · key and the artist line.
  assert.ok(px(title) > px(facts) && px(title) > px(sub), `phone title ${px(title)} vs facts ${px(facts)} / line ${px(sub)}`);
  assert.equal(weight(title), 700);
  assert.ok(weight(title) > weight(facts), `title weight ${weight(title)} vs facts ${weight(facts)}`);
  // BPM · key medium (500): below the bold title, not semibold (R1 mutant R11).
  assert.equal(weight(facts), 500, `BPM · key weight ${weight(facts)}`);
  // R3 (Sonnet R1 N1, mutants M26 / M29): the 20px BPM · key, the 13px artist and the badge
  // share one text baseline (not centred boxes), and BPM · key never shrink (the artist wraps
  // first, QA-05).
  assert.match(sub, /align-items:\s*baseline;/, 'the meta line aligns its items on the text baseline');
  assert.match(facts, /flex:\s*0 0 auto;/, 'BPM · key neither grow nor shrink');
  // The title is white, never grey (R1 mutant R17), one 22px x 1.15 line: the header stays
  // no taller than before (R1 mutant R5: 1.6 grows it at 320).
  assert.match(title, /color:\s*var\(--text-primary\);/);
  assert.match(title, /line-height:\s*1\.15;/);
  // The artist takes the line's 13px: no size of its own (R1 mutant R4: 26px).
  assert.doesNotMatch(cssBlock(css, '.artist'), /font-size/, 'the artist inherits the 13px meta line');
  // The rest of the line (the artist) is small text in --text-label (brand rules A9), 13px.
  assert.match(sub, /color:\s*var\(--text-label\);/);
  assert.equal(px(sub), 13, `phone meta line ${px(sub)}px`);
  for (const b of [title, sub, facts]) assert.doesNotMatch(b, /accent|chord-now|#f59e0b|text-subtle/i);
  // No chip any more: no fill, no edge.
  assert.doesNotMatch(facts, /background|border/);
  // Desktop (>= 1024): the same order of size; BPM · key keep their 20px there too.
  const desk = css.slice(css.indexOf('@media (min-width: 1024px) and (min-height: 500px) {'));
  const dTitle = cssBlock(desk, '.title');
  const dSub = cssBlock(desk, '.sub');
  assert.equal(cssBlock(desk.slice(0, desk.indexOf('\n}')), '.facts'), null, 'desktop does not resize BPM · key');
  assert.ok(px(dTitle) > px(facts) && px(dTitle) > px(dSub) && px(dTitle) >= px(title), `desktop title ${px(dTitle)} facts ${px(facts)} line ${px(dSub)}`);
  assert.equal(px(dTitle), 24, `desktop title ${px(dTitle)}px`);
  assert.equal(px(dSub), 14, `desktop artist line ${px(dSub)}px`);
  assert.equal(weight(dTitle), 700);
  // Back and ⋯ stay 44x44.
  for (const sel of ['.back', '.more']) {
    const b = cssBlock(css, sel);
    assert.match(b, /width:\s*44px;/);
    assert.match(b, /height:\s*44px;/);
  }
});

// R1 B1/B2: the one-line layout mechanism. The meta line's box starts 10px left of its text
// (margin -10px), every item keeps 10px on its left, and clip-path hides that leftmost 10px of
// .sub's own box, so the "·" before an artist that starts a line is never painted (phone AND
// desktop, where .sub sits beside the h1). Measured in Chromium: s3-player-polish "wrapped artist".
test('27C PR-2 header CSS: the meta line mechanism (negative margin, 10px item space, clip-path, the silent dot, the 8px badge)', () => {
  const css = read('src/components/play/Player.module.css');
  const sub = cssBlock(css, '.sub');
  assert.match(sub, /margin:\s*0 0 0 -10px;/, 'the line starts 10px left of its text');
  assert.match(sub, /clip-path:\s*inset\(0 0 0 10px\);/, 'the leftmost 10px strip (a wrapped dot) is not painted');
  const items = cssBlock(css, '.sub > *');
  assert.ok(items, '.sub > * rule present');
  assert.match(items, /margin-left:\s*10px;/, 'every item keeps 10px on its left (else "102 BPM" is clipped to ".02 BPM")');
  const fa = cssBlock(css, '.facts + .artist');
  assert.match(fa, /margin-left:\s*0;/);
  assert.match(fa, /padding-left:\s*10px;/);
  assert.match(fa, /position:\s*relative;/, 'the artist is the dot\'s containing block');
  const dot = cssBlock(css, '.facts + .artist::before');
  assert.ok(dot, 'the separator dot rule is present');
  assert.match(dot, /content:\s*'\\00b7';/, 'the plain content fallback (Safari < 17.4, Firefox < 128 drop the alt-text form)');
  assert.match(dot, /content:\s*'\\00b7'\s*\/\s*'';/, 'the dot has empty alt text: not read aloud');
  // R4 (Fable R3 X4/X5/X6/X12): the rule holds exactly these six declarations, in this order, so an
  // added margin, font-size: 0, transform, inset or anything else that moves or hides the dot fails.
  assert.deepEqual(
    dot.split(';').map((d) => d.trim()).filter(Boolean),
    ["content: '\\00b7'", "content: '\\00b7' / ''", 'position: absolute', 'left: 0', 'width: 10px', 'text-align: center'],
    'the dot rule\'s exact declaration set',
  );
  assert.match(dot, /width:\s*10px;/);
  // R2 B5: the dot sits in the artist's 10px left padding (out of flow, at its left edge), so it
  // is drawn inline after BPM · key and falls in the clipped strip only when the artist wraps.
  assert.match(dot, /position:\s*absolute;/);
  assert.match(dot, /left:\s*0;/);
  assert.doesNotMatch(dot, /opacity|visibility|display:\s*none|color:\s*transparent/, 'nothing hides the inline dot');
  assert.match(cssBlock(css, '.capoBadge'), /padding:\s*0 8px;/, '8px badge padding: "Capo 2" shares the artist line at 320');
  // Desktop keeps the same clip (it is in the base rule, not overridden there).
  const desk = css.slice(css.indexOf('@media (min-width: 1024px) and (min-height: 500px) {'));
  const dSub = cssBlock(desk.slice(0, desk.indexOf('\n}')), '.sub');
  assert.doesNotMatch(dSub, /clip-path|margin(-left)?:/, 'desktop does not undo the margin or the clip');
});

test('27C PR-2 (R01 I7): the "Loading the stems…" notice is neutral, never amber', () => {
  const h = ssr({ phase: { kind: 'loading' }, snapshot: snap({ status: 'loading' }) });
  assert.match(h, /<div class="notice" data-testid="player-notice"><p class="noticeText" role="status" data-testid="player-loading"[^>]*>Loading the stems…<\/p>/);
  const css = read('src/components/play/Player.module.css');
  const notice = cssBlock(css, '.notice');
  const shared = cssBlock(css, '.notice,\n.error');
  assert.ok(notice && shared, 'the .notice blocks are where this test expects them');
  for (const b of [notice, shared, cssBlock(css, '.noticeText')]) {
    assert.doesNotMatch(b, /chord-now|#f59e0b|245,\s*158|accent|status-expiry/i);
  }
  assert.match(notice, /border:\s*1px solid var\(--border-default\);/);
});

// 27C PR-2 (Jon 12-12, via 27A on #414): while the stems load, a song whose chords are on the
// stage says "Chords ready · loading audio…" in the same notice slot (role=status, the neutral
// .notice class); a song with no chords keeps "Loading the stems…". Mounted, so the overlay
// stub's onHasChords effect runs (SSR has no effects: it shows the no-chords text, above).
test('27C PR-2: loading + chords -> "Chords ready · loading audio…" in the neutral status slot; no chords -> "Loading the stems…"; no count without numbers', async () => {
  const loadingNotice = async (noChords) => {
    globalThis.__noChords = noChords;
    try {
      return await withDom(async (dom) => {
        setMedia(false);
        await dom.mount(React.createElement(Player.PlayerView, viewProps({ phase: { kind: 'loading' }, snapshot: snap({ status: 'loading' }) })));
        const bar = dom.find('[data-testid="player-notice"]');
        const p = dom.find('[data-testid="player-loading"]');
        const out = { barClass: bar?.getAttribute('class') ?? null, role: p?.getAttribute('role') ?? null, text: p?.textContent ?? null, html: bar?.outerHTML ?? '' };
        await dom.unmountAll();
        return out;
      });
    } finally {
      globalThis.__noChords = false;
    }
  };
  const withChords = await loadingNotice(false);
  assert.equal(withChords.text, 'Chords ready · loading audio…');
  assert.equal(withChords.role, 'status');
  assert.equal(withChords.barClass, 'notice', 'the neutral notice bar, never the error bar');
  assert.doesNotMatch(withChords.html, /\(\d+ of \d+\)|undefined|null|NaN/, 'no stem count until the phase carries both numbers');
  assert.doesNotMatch(withChords.html, /chord-now|#f59e0b|accent|style=/i, 'no amber, no lime, no inline colour');
  const noChords = await loadingNotice(true);
  assert.equal(noChords.text, 'Loading the stems…', 'without chords: today\'s notice');
  assert.equal(noChords.role, 'status');
  assert.equal(noChords.barClass, 'notice');
  // Ready (stems loaded): no notice at all, chords or not.
  globalThis.__noChords = false;
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-testid="player-notice"]'), null);
    await dom.unmountAll();
  });
  // A load error keeps its own words and role=alert, chords or not.
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ phase: { kind: 'load-error', message: 'Could not load the audio.', retryable: true }, snapshot: snap({ status: 'idle' }) })));
    const p = dom.find('[data-testid="player-notice"] [role]');
    assert.equal(p.getAttribute('role'), 'alert');
    assert.equal(p.textContent, 'Could not load the audio.');
    await dom.unmountAll();
  });
});

// R2 B4 (Fable) / R1 B1 (Sonnet): an engine error that arrives while the phase is still
// 'loading' (engine.load fails, Player sets 'ready' a tick later) keeps its own sentence and
// role=alert; the "Chords ready" rewording applies only to the loading notice itself.
test('27C PR-2 R3: loading + an engine error -> the error sentence in the red alert bar, never "Chords ready · loading audio…" (chords on and off)', async () => {
  for (const noChords of [false, true]) {
    globalThis.__noChords = noChords;
    try {
      await withDom(async (dom) => {
        setMedia(false);
        // R4 (Fable R3 X1): the phase carries counts (the shape 27A adds), so "no stem count"
        // below is a real assert: a count that leaks onto any banner would draw "(3 of 6)".
        await dom.mount(React.createElement(Player.PlayerView, viewProps({
          phase: { kind: 'loading', loaded: 3, total: 6 },
          snapshot: snap({ status: 'loading', error: { code: 'PLAY_TRACK_TOO_LONG', message: 'Too long.' } }),
        })));
        const tag = noChords ? 'no chords' : 'chords';
        const bar = dom.find('[data-testid="player-notice"]');
        const p = dom.find('[data-testid="player-notice"] [role]');
        assert.equal(bar.getAttribute('class'), 'error', `${tag}: the error bar`);
        assert.equal(p.getAttribute('role'), 'alert', `${tag}: role=alert`);
        assert.equal(p.textContent, 'Too long.', `${tag}: the engine's own sentence`);
        assert.doesNotMatch(bar.textContent, /Chords ready|Loading the stems/, `${tag}: no loading words`);
        assert.equal(dom.find('[data-testid="player-loading"]'), null, `${tag}: no loading notice node`);
        assert.equal(dom.find('[data-testid="player-loading-count"]'), null, `${tag}: no stem count`);
        assert.doesNotMatch(bar.textContent, /\d+ of \d+/, `${tag}: no "(3 of 6)" anywhere in the bar`);
        await dom.unmountAll();
      });
    } finally {
      globalThis.__noChords = false;
    }
  }
});

// R3 (Fable R2 note for 27A): the stem count "(3 of 6)" must NOT sit inside the role=status live
// node, or a screen reader hears the whole notice once per stem. R5/R6 (R03.2 P2-07): it renders
// in a NON-live sibling role="progressbar" named "Loading audio" (valuemin 0, valuemax total,
// valuenow loaded), driven by the real Phase {kind:'loading', loaded, total} (27A #920); the live
// node holds only the words. No count at total 0 or with nonsense counts.
test('27C PR-2 R6: the stem count renders OUTSIDE the role=status node, as a non-live progressbar (loaded of total); the live text is only the words', async () => {
  const mountLoading = async (phase, noChords = false) => {
    globalThis.__noChords = noChords;
    try {
      return await withDom(async (dom) => {
        setMedia(false);
        await dom.mount(React.createElement(Player.PlayerView, viewProps({ phase, snapshot: snap({ status: 'loading' }) })));
        const bar = dom.find('[data-testid="player-notice"]');
        const p = dom.find('[data-testid="player-loading"]');
        const c = dom.find('[data-testid="player-loading-count"]');
        const out = {
          barClass: bar.getAttribute('class'), role: p.getAttribute('role'), live: p.textContent,
          count: c ? {
            text: c.textContent, hidden: c.getAttribute('aria-hidden'), role: c.getAttribute('role'), inLive: p.contains(c), parentIsBar: c.parentElement === bar, cls: c.getAttribute('class'), afterLive: p.nextElementSibling === c,
            label: c.getAttribute('aria-label'), min: c.getAttribute('aria-valuemin'), max: c.getAttribute('aria-valuemax'), now: c.getAttribute('aria-valuenow'), valuetext: c.getAttribute('aria-valuetext'),
            live: c.getAttribute('aria-live'), barLive: bar.getAttribute('aria-live'), barRole: bar.getAttribute('role'),
          } : null,
          liveRoles: [...bar.querySelectorAll('[role]')].map((el) => el.getAttribute('role')),
          barText: bar.textContent,
        };
        await dom.unmountAll();
        return out;
      });
    } finally {
      globalThis.__noChords = false;
    }
  };
  const withChords = await mountLoading({ kind: 'loading', loaded: 3, total: 6 });
  assert.equal(withChords.role, 'status');
  assert.equal(withChords.live, 'Chords ready · loading audio…', 'the live node holds only the words');
  assert.ok(withChords.count, 'the count is rendered');
  assert.equal(withChords.count.text, '(3 of 6)');
  assert.equal(withChords.count.hidden, null, 'not aria-hidden: assistive tech can read the progress');
  assert.equal(withChords.count.role, 'progressbar', 'a progressbar');
  assert.equal(withChords.count.label, 'Loading audio');
  assert.deepEqual([withChords.count.min, withChords.count.now, withChords.count.max], ['0', '3', '6'], 'valuemin 0, valuenow loaded, valuemax total');
  assert.equal(withChords.count.valuetext, '3 of 6');
  assert.equal(withChords.count.live, null, 'the progressbar is not a live region');
  assert.equal(withChords.count.barLive, null, 'the bar around it is not a live region');
  assert.equal(withChords.count.barRole, null, 'the bar around it has no live role');
  assert.equal(withChords.count.inLive, false, 'the count is not inside the role=status node');
  assert.equal(withChords.count.parentIsBar, true, 'the count sits in the same notice bar');
  assert.equal(withChords.count.afterLive, true, 'right after the words');
  assert.equal(withChords.count.cls, 'noticeCount');
  assert.deepEqual(withChords.liveRoles, ['status', 'progressbar'], 'one live node (status) and the non-live progressbar in the bar');
  assert.equal(withChords.barClass, 'notice');
  const noChords = await mountLoading({ kind: 'loading', loaded: 0, total: 6 }, true);
  assert.equal(noChords.live, 'Loading the stems…');
  assert.equal(noChords.count?.text, '(0 of 6)');
  assert.deepEqual([noChords.count?.min, noChords.count?.now, noChords.count?.max], ['0', '0', '6']);
  assert.equal(noChords.count?.inLive, false);
  const five = await mountLoading({ kind: 'loading', loaded: 5, total: 6 });
  assert.deepEqual([five.count?.text, five.count?.now, five.count?.max], ['(5 of 6)', '5', '6'], 'valuenow follows loaded');
  // R7 (Fable R6 A15): valuemax follows the real total from the manifest (27A #920), never a fixed 6.
  for (const [loaded, total] of [[0, 4], [2, 4], [4, 4], [1, 3], [7, 9]]) {
    const r = await mountLoading({ kind: 'loading', loaded, total });
    assert.ok(r.count, `${loaded}/${total}: the count is rendered`);
    assert.deepEqual([r.count.min, r.count.now, r.count.max], ['0', String(loaded), String(total)], `${loaded}/${total}: valuemin 0, valuenow loaded, valuemax total`);
    assert.equal(r.count.text, `(${loaded} of ${total})`);
    assert.equal(r.count.valuetext, `${loaded} of ${total}`);
  }
  // Nonsense or missing counts: no count node at all (and nothing leaks into the bar).
  for (const phase of [{ kind: 'loading' }, { kind: 'loading', loaded: 0, total: 0 }, { kind: 'loading', loaded: 3, total: 6.5 }, { kind: 'loading', loaded: 7, total: 6 }, { kind: 'loading', loaded: 3 }]) {
    const r = await mountLoading(phase);
    assert.equal(r.count, null, JSON.stringify(phase));
    assert.equal(r.barText, 'Chords ready · loading audio…', JSON.stringify(phase));
  }
  // The count's CSS: one piece, never cut or wrapped, steady digits; neutral (inherits the bar).
  const nc = cssBlock(read('src/components/play/Player.module.css'), '.noticeCount');
  assert.ok(nc, '.noticeCount rule present');
  assert.match(nc, /flex:\s*0 0 auto;/);
  assert.match(nc, /white-space:\s*nowrap;/);
  assert.match(nc, /font-variant-numeric:\s*tabular-nums;/);
  assert.doesNotMatch(nc, /color|background|chord-now|accent/i, 'no colour of its own');
});

test('P1.1 header: BPM and key are hidden when null (no "null BPM", no empty separator)', () => {
  assert.doesNotMatch(ssr({ bpm: null, musicalKey: null }), /player-facts|Detected|BPM/);
  assert.match(decode(ssr({ bpm: null })), /Detected: <\/span>B♭ major</);
  assert.match(decode(ssr({ musicalKey: 'nonsense' })), /Detected: <\/span>102 BPM</);
});

test('the back link: "Back to song library" signed in, "Back to home" signed out, never a compound label', () => {
  assert.deepEqual(JobViewMod.backLink(true), { href: '/history', label: 'Back to song library' });
  assert.deepEqual(JobViewMod.backLink(false), { href: '/', label: 'Back to home' });
  for (const s of [true, false]) assert.doesNotMatch(JobViewMod.backLink(s).label, /\(|\/| or /);
  assert.match(decode(ssr({ back: JobViewMod.backLink(false) })), /href="\/" aria-label="Back to home"/);
  const page = read('src/app/jobs/[id]/page.tsx');
  assert.match(page, /<JobView id=\{params\.id\} signedIn \/>/);
});

test('P1.1: the notice bar sits at the top of the stage; error > degraded > loading; errors are alerts', () => {
  const err = ssr({ phase: { kind: 'load-error', message: 'Boom.', retryable: true }, onRetry: noop });
  assert.match(err, /data-testid="player-notice"><p class="noticeText" role="alert" data-testid="player-banner" id="player-notice-text">Boom\.<\/p><button[^>]*data-testid="player-retry"/);
  assert.ok(err.indexOf('player-notice') < err.indexOf('data-view="stage"'));
  const deg = ssr({ snapshot: snap({ degraded: { missing: ['other'] } }) });
  assert.match(deg, /role="status" data-testid="player-degraded" id="player-notice-text">Other is not available/);
  assert.match(ssr({ phase: { kind: 'loading' }, snapshot: snap({ status: 'loading' }) }), /role="status" data-testid="player-loading" id="player-notice-text">Loading the stems/);
  assert.doesNotMatch(ssr(), /player-notice/, 'nothing to say, no bar');
});

// #951 (28C PR-18): the missing-stem notice's second sentence is wrapped so short portrait
// phones can hide it visually (Player.module.css .noticeMore); the text is unchanged.
test('#951 noticeParts: only the missing-stem notice splits, at its first ". "', async () => {
  const { noticeParts } = await import(graph.url('components/play/PlayerScreen.tsx'));
  const deg = { tone: 'notice', testId: 'player-degraded', text: Player.degradedMessage(['other']) };
  assert.deepEqual(noticeParts(deg), ['Other is not available for this song.', 'Every other stem still plays.']);
  assert.deepEqual(noticeParts({ ...deg, text: Player.degradedMessage(['keys', 'other']) }), ['Keys and Other are not available for this song.', 'Every other stem still plays.']);
  // every other notice is drawn whole: the unsupported-browser text's second sentence is the instruction
  assert.equal(noticeParts({ tone: 'notice', text: Player.UNSUPPORTED_BROWSER_MESSAGE }), null);
  assert.equal(noticeParts({ tone: 'notice', testId: 'player-loading', text: 'A. B.' }), null);
  assert.equal(noticeParts({ tone: 'error', testId: 'player-degraded', text: 'A. B.' }), null);
  // nothing to split
  assert.equal(noticeParts({ ...deg, text: 'One sentence only.' }), null);
  assert.equal(noticeParts({ ...deg, text: '. Starts with a stop' }), null);
  assert.equal(noticeParts({ ...deg, text: 'Ends with a stop. ' }), null);
  assert.deepEqual(noticeParts({ ...deg, text: 'A. B. C.' }), ['A.', 'B. C.']);
});

test('#951: the degraded notice renders its second sentence in .noticeMore, same text; every other notice has no span', () => {
  const deg = ssr({ snapshot: snap({ degraded: { missing: ['other'] } }) });
  assert.match(deg, /id="player-notice-text">Other is not available for this song\. <span class="noticeMore" data-testid="player-notice-more">Every other stem still plays\.<\/span><\/p>/);
  const text = deg.match(/id="player-notice-text">(.*?)<\/p>/)[1].replace(/<[^>]+>/g, '');
  assert.equal(text, Player.degradedMessage(['other']), 'the text (the status read-out, the pills\' description) is unchanged');
  const unsupported = decode(ssr({ phase: { kind: 'unsupported', message: Player.UNSUPPORTED_BROWSER_MESSAGE } }));
  assert.ok(unsupported.includes(`id="player-notice-text">${Player.UNSUPPORTED_BROWSER_MESSAGE}</p>`), 'the unsupported-browser notice is drawn whole');
  const err = ssr({ phase: { kind: 'load-error', message: 'Boom. Try again.', retryable: true }, onRetry: noop });
  for (const h of [unsupported, err, ssr({ phase: { kind: 'loading' }, snapshot: snap({ status: 'loading' }) })])
    assert.doesNotMatch(h, /noticeMore|player-notice-more/);
});

/** The one `QUERY` block of `css`: its body and everything outside it. */
function mediaBlock(css, QUERY, what) {
  const i = css.indexOf(QUERY);
  assert.ok(i >= 0, `no ${QUERY}`);
  assert.equal(css.indexOf(QUERY, i + 1), -1, `one ${what} block`);
  let d = 0;
  for (let j = i + QUERY.length - 1; j < css.length; j++) {
    if (css[j] === '{') d++;
    else if (css[j] === '}' && --d === 0) return { inner: css.slice(i + QUERY.length, j), outside: css.slice(0, i) + css.slice(j + 1) };
  }
  assert.fail('unclosed block');
}
/** `.noticeMore`'s declarations in `inner`: the sr-only clip, never display/visibility. */
function assertNoticeMoreClip(inner, where) {
  const more = inner.match(/\.noticeMore \{([^}]*)\}/)?.[1] ?? '';
  for (const decl of ['position: absolute', 'width: 1px', 'height: 1px', 'overflow: hidden', 'clip: rect(0, 0, 0, 0)', 'white-space: nowrap'])
    assert.ok(more.includes(decl + ';'), `.noticeMore (${where}): ${decl}`);
  assert.doesNotMatch(more, /display:\s*none|visibility:\s*hidden/, `still in the accessibility tree (${where})`);
}
// #961 (28C PR-23): the second sentence is also hidden on landscape phones (the short-landscape query, exact).
const LANDSCAPE_961 = '@media (max-height: 499px) and (min-width: 560px) {\n  .noticeMore {';

// The 29C UI audit's computer transport row (Transport.module.css), verbatim: the one other place a 72px .buttons row may be.
const AUDIT_29C_TRANSPORT = [
  '@media (min-width: 1024px) and (min-height: 500px) {',
  '  .root { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 0 24px; }',
  '  .buttons { order: -1; height: 72px; flex: 0 0 auto; gap: 16px; padding: 0; }',
  '  .seek { flex: 1 1; flex-basis: 0; min-width: 0; padding-left: 12px; }',
  '  .hint { flex: 0 0 100%; padding: 0 0 4px; }',
  '  .times { font-family: inherit; font-weight: 500; color: var(--text-muted); }',
  '}',
].join('\n');

test('#951 CSS: .noticeMore is hidden (sr-only clip, never display/visibility) ONLY inside (max-width: 559px) and (max-height: 600px) and the #961 landscape block; stage and buttons rows too, only while a notice shows', () => {
  const QUERY = '@media (max-width: 559px) and (max-height: 600px) {';
  const block = (css) => mediaBlock(css, QUERY, '#951');
  const p = block(read('src/components/play/Player.module.css'));
  // Outside the #951 block .noticeMore has exactly one more rule: #961's, in the landscape-phone query.
  const rest = p.outside.split(LANDSCAPE_961);
  assert.equal(rest.length, 2, 'one #961 landscape .noticeMore rule outside the #951 block');
  assert.doesNotMatch(rest[0] + rest[1].slice(rest[1].indexOf('}')), /\.noticeMore/, '.noticeMore has no other rule outside the #951 block');
  assertNoticeMoreClip(p.inner, '#951');
  assert.match(p.inner, /^\s*\.stage:has\(> \[data-testid='player-notice'\]\) \{ padding-top: 6px; padding-bottom: 6px; gap: 6px; \}/m);
  assert.match(p.inner, /\.main:has\(\[data-testid='section-first-hint'\], \[data-testid='section-more'\]\) \.stage:has\(> \[data-testid='player-notice'\]\) \{\s*padding-top: 0;\s*padding-bottom: 20px;\s*\}/);
  // Without a notice the stage is v3/main's (more height there can make Now smaller, s3 R6).
  assert.doesNotMatch(p.inner, /^\s*\.stage \{/m, 'no unconditional .stage rule in the #951 block');
  const t = block(read('src/components/play/Transport.module.css'));
  assert.match(t.inner, /^\s*:global\(\[data-testid='player'\]:has\(\[data-testid='player-notice'\]\)\) \.buttons \{ height: 72px; \}\s*$/);
  // 29C UI audit: the computer's one-row transport (buttons, then the timeline) is 72px tall too.
  // Exactly that one block is cut out (verbatim, once); the rest of the file is held to the
  // original rule, so a 72px row anywhere else (unconditional, phone-wide, or the audit block
  // split around one) fails here.
  const parts = t.outside.split(AUDIT_29C_TRANSPORT);
  assert.equal(parts.length, 2, 'the 29C computer transport block is in Transport.module.css once, verbatim');
  assert.doesNotMatch(parts.join('\n'), /\.buttons \{[^}]*height: 72px/, 'the 72px row is only in the #951 block (and the 29C computer block)');
});

test('#961 CSS: on landscape phones .noticeMore is hidden (sr-only clip) and nothing else changes there; under 352px tall the pills row steps aside ONLY while a notice shows', () => {
  const css = read('src/components/play/Player.module.css');
  const QUERY = '@media (max-height: 499px) and (min-width: 560px) {\n  .noticeMore {';
  const i = css.indexOf(QUERY);
  assert.ok(i >= 0, 'the #961 block sits in exactly (max-height: 499px) and (min-width: 560px)');
  const body = css.slice(i + QUERY.length - '.noticeMore {'.length - 2, css.indexOf('\n}\n', i));
  assertNoticeMoreClip(body, '#961');
  assert.equal((body.match(/\{/g) ?? []).length, 1, 'the #961 block holds the .noticeMore rule only (no stage, chord or notice-bar change, so Now cannot move)');
  // PartPills: one #961 rule, notice-gated, landscape only, under 352px tall.
  const pills = read('src/components/play/PartPills.module.css');
  const PQ = '@media (max-height: 351px) and (min-width: 560px) {';
  const pb = mediaBlock(pills, PQ, '#961 pills');
  assert.match(pb.inner, /^\s*:global\(\[data-testid='player'\]:has\(\[data-testid='player-notice'\]\)\) \.root \{ display: none; \}\s*$/);
  assert.doesNotMatch(pb.outside, /max-height: 351px/, 'the 351px bound is only in the #961 block');
});

const LIGHT_SENTENCE = 'Lower audio quality here.';
const DETECTED = 'Tempo and key are detected automatically and can be off.';
async function openSongInfo(dom) {
  await dom.act(() => dom.find('[data-testid="player-more"]').click());
  await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
  return dom.find('[data-testid="info-sheet"]');
}
const infoParas = (sheet) => [...sheet.querySelectorAll('p')].map((p) => p.textContent);

test('design audit #4: no first-visit light-audio notice on a phone; the notice slot stays for real problems', () => {
  const light = decode(ssr({ lightAudio: true }));
  // 26C fable F1: a regex assert on the whole SSR page hangs while building its failure message;
  // `includes` fails fast and names the string that came back.
  for (const gone of ['player-notice', 'player-light-audio', 'aria-label="Dismiss"', 'Phones get lighter audio', 'Details in Song info']) {
    assert.equal(light.includes(gone), false, `light path SSR still contains ${gone}`);
  }
  assert.match(light, /data-view="stage"/, 'the stage renders');
  // The slot itself is kept for real problems, light path or not.
  const deg = decode(ssr({ lightAudio: true, snapshot: snap({ degraded: { missing: ['other'] } }) }));
  assert.match(deg, /data-testid="player-notice"[^>]*><p class="noticeText" role="status" data-testid="player-degraded"/);
  const err = decode(ssr({ lightAudio: true, phase: { kind: 'load-error', message: 'Boom.', retryable: true }, onRetry: noop }));
  assert.match(err, /data-testid="player-notice"[^>]*><p class="noticeText" role="alert"[^>]*>Boom\.<\/p><button[^>]*data-testid="player-retry"/);
  // The hint's code is gone: no dismiss button style, no remembered flag, no export.
  assert.doesNotMatch(read('src/components/play/Player.module.css'), /\.dismiss\b|\.infoTitle\b/);
  const src = read('src/components/play/PlayerScreen.tsx');
  assert.doesNotMatch(src, /LIGHT_AUDIO_HINT|lightNoteSeen|LIGHT_NOTE_SEEN_KEY|player-light-audio/);
  assert.equal(Player.LIGHT_AUDIO_HINT, undefined);
});

test('design audit #4: the phone note is one plain sentence in Song info (no "mono, 24 kHz"), only on the light path', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    // A stale flag from the old dismissible hint changes nothing.
    dom.window.localStorage.setItem('sl.play.lightNoteSeen.v1', '1');
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ lightAudio: true })));
    assert.equal(dom.find('[data-testid="player-notice"]'), null, 'no notice bar on a playable phone');
    const sheet = await openSongInfo(dom);
    assert.equal(sheet.querySelector('[data-testid="song-info-detected"]').textContent, `${DETECTED} ${LIGHT_SENTENCE}`);
    assert.doesNotMatch(sheet.textContent, /mono|kHz|24/);
    await dom.unmountAll();
  });
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ lightAudio: false })));
    const sheet = await openSongInfo(dom);
    assert.equal(sheet.querySelector('[data-testid="song-info-detected"]').textContent, DETECTED, 'desktop path: no lighter-audio sentence');
    await dom.unmountAll();
  });
});

// R6 (Jon 12-13): the one-line header cuts long titles, so Song info now LEADS with the song's full
// title (reachable on touch); after it, D14 unchanged: the detected caveat always, the trim note iff trimmed.
test('design D14 (audit #5) + R6: Song info is the full title, then two short lines at most: the detected caveat always, the trim note iff trimmed; no BPM/key', async () => {
  const TRIM = 'Using the first 5:00 of a 6:12 song.';
  const textLines = (sheet) => [...sheet.querySelectorAll('[data-testid="info-sheet"] p, [data-testid="info-sheet"] li')].map((p) => p.textContent);
  // Every combination: light path or not, trimmed or not, parts or not.
  for (const lightAudio of [false, true]) {
    for (const trimmed of [false, true]) {
      for (const sections of [undefined, []]) {
        await withDom(async (dom) => {
          setMedia(false);
          const over = { lightAudio, songInfo: trimmed ? [TRIM] : [] };
          if (sections) over.sections = sections;
          await dom.mount(React.createElement(Player.PlayerView, viewProps(over)));
          const sheet = await openSongInfo(dom);
          const ctx = `light=${lightAudio} trimmed=${trimmed} parts=${!sections}`;
          const first = lightAudio ? `${DETECTED} ${LIGHT_SENTENCE}` : DETECTED;
          assert.deepEqual(infoParas(sheet), trimmed ? ['Lucky Ticket', first, TRIM] : ['Lucky Ticket', first], ctx);
          assert.equal(sheet.querySelector('[data-testid="song-info-title"]').textContent, 'Lucky Ticket', `${ctx}: the full title first`);
          assert.ok(textLines(sheet).length <= 3, `${ctx}: more than the title + two text lines`);
          // Honesty line, always, first.
          assert.equal(sheet.querySelector('[data-testid="song-info-detected"]').textContent, first, ctx);
          // Trim note iff trimmed.
          assert.equal(sheet.querySelectorAll('[data-testid="song-info-line"]').length, trimmed ? 1 : 0, ctx);
          // Rename parts iff the song has parts (canRenameParts), and it is a button, not a text line.
          const btn = sheet.querySelector('[data-testid="info-rename-parts"]');
          assert.equal(!!btn, !sections, `${ctx}: rename button`);
          if (btn) assert.equal(btn.tagName, 'BUTTON');
          // Nothing else: no BPM/key, plan sentence, demo line or countdown.
          const rest = sheet.textContent.replace('Song info', '').replace('Close', '').replace('Rename parts', '').replace('Lucky Ticket', '').replace(first, '').replace(trimmed ? TRIM : '', '');
          assert.equal(rest.trim(), '', `${ctx}: extra text in Song info: "${rest}"`);
          assert.doesNotMatch(sheet.textContent, /BPM|A# major|A♯|24 hours|deleted|demo/i, ctx);
          // The header still has the facts.
          assert.match(dom.find('[data-testid="player-facts"]').textContent, /102 BPM/);
          await dom.unmountAll();
        });
      }
    }
  }
});

test('27C PR-2 R6: Song info shows the WHOLE song title (the one-line header cuts a long one), never cut by CSS', async () => {
  const long = 'An Extremely Long YouTube Title (Official Live Video) Remastered 2026';
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ title: long })));
    const sheet = await openSongInfo(dom);
    const el = sheet.querySelector('[data-testid="song-info-title"]');
    assert.ok(el, 'a title line in Song info');
    assert.equal(el.textContent, long);
    assert.equal(el.tagName, 'P');
    await dom.unmountAll();
  });
  // R7 (Fable R6 A4): Song info reads the same fallback as the h1 when the title is missing or blank.
  for (const title of [undefined, null, '', '   ']) {
    await withDom(async (dom) => {
      setMedia(false);
      await dom.mount(React.createElement(Player.PlayerView, viewProps({ title })));
      const h1 = dom.find('[data-testid="player-title"]').textContent;
      const sheet = await openSongInfo(dom);
      const el = sheet.querySelector('[data-testid="song-info-title"]');
      assert.ok(el, `${JSON.stringify(title)}: a title line in Song info`);
      assert.equal(el.textContent, 'Your song', `${JSON.stringify(title)}: Song info reads the fallback`);
      assert.equal(el.textContent, h1, `${JSON.stringify(title)}: same text as the h1`);
      assert.equal(sheet.querySelector('p')?.getAttribute('data-testid'), 'song-info-title', 'the title is the first line of Song info');
      await dom.unmountAll();
    });
  }
  const rule = cssBlock(read('src/components/play/Player.module.css'), '.infoSongTitle');
  assert.ok(rule, '.infoSongTitle rule present');
  assert.doesNotMatch(rule, /nowrap|ellipsis|line-clamp|overflow:\s*hidden|max-height|display:\s*none|visibility/, 'the Song info title is never cut or hidden');
  assert.match(rule, /overflow-wrap:\s*anywhere;/);
});

test('design D14: Song info keeps its focus behaviour: Close is focused on open, and closing returns focus to ⋯', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ songInfo: ['Using the first 5:00 of this song.'] })));
    const sheet = await openSongInfo(dom);
    await dom.act();
    const close = [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Close');
    assert.equal(dom.window.document.activeElement, close, 'Close has focus');
    await dom.act(() => close.click());
    await dom.act();
    assert.equal(dom.find('[data-testid="info-sheet"]'), null, 'closed');
    assert.equal(dom.window.document.activeElement, dom.find('[data-testid="player-more"]'), 'focus back on ⋯');
    await dom.unmountAll();
  });
});

test('P1.1: viewportFit "cover" is set on /jobs/[id] and, since #360, the root layout (every page pads by the insets)', () => {
  assert.match(read('src/app/jobs/[id]/page.tsx'), /export const viewport: Viewport = \{ viewportFit: 'cover' \};/);
  assert.match(read('src/app/layout.tsx'), /viewportFit: 'cover'/);
  assert.doesNotMatch(read('src/app/jobs/layout.tsx'), /viewportFit/);
});

test('P1.1: one 100svh screen (scrolling only when it cannot fit, see S1) padded by the safe-area insets; it replaces the site nav', () => {
  const css = read('src/components/play/Player.module.css');
  const root = css.match(/\.root\s*\{([^}]*)\}/)[1];
  assert.match(root, /position:\s*fixed;/);
  assert.match(root, /height:\s*100svh;/);
  assert.match(root, /env\(safe-area-inset-top, 0px\) env\(safe-area-inset-right, 0px\) env\(safe-area-inset-bottom, 0px\) env\(safe-area-inset-left, 0px\)/);
  assert.match(read('src/styles/signed-in-nav.css'), /body:has\(\[data-player-fullscreen\]\) \.sin-bar\s*\{\s*display:\s*none;/);
});

test('P1.2: no aria-live anywhere on the screen (DECISION.md:44 — a chord a second would drown a screen reader)', () => {
  for (const h of [ssr(), ssr({ phase: { kind: 'loading' } })]) assert.doesNotMatch(h, /aria-live/);
});

// ═══ P1.2 — no chords ═══════════════════════════════════════════════════════

test('P1.2 no chords: the section name large, bar/beat, "No chords for this song.", and no presets (design audit #6)', () => {
  globalThis.__noChords = true;
  try {
    const h = decode(ssr({ beatGrid: { beatSec: 0.5, anchorSec: 0, measured: true }, snapshot: snap({ positionSec: 13.1 }) }));
    assert.match(h, /data-testid="no-chords-section">Part 2<\/span>/, 'D2: neutral section names');
    assert.match(h, /data-testid="no-chords-bar">bar 3 \/ 19 · beat 1<\/span>/);
    assert.match(h, /No chords for this song\./);
    // Design audit #6 (Jon, 2026-11-30): phones show no presets, here or in the Mix sheet.
    const stage = h.slice(h.indexOf('data-testid="no-chords"'), h.indexOf('data-testid="section-strip"'));
    assert.match(stage, /No chords for this song\./, 'the slice really is the stage');
    assert.doesNotMatch(h, /stage-presets|data-preset=|Practice presets|Mute my part|Solo my part|Which part do you play/);
    assert.doesNotMatch(h, /No vocals|Drums \+ bass/, 'Phase A D5: those two presets are gone');
    assert.doesNotMatch(h, /completed-job-message/, 'a song with no chords needs no reason line');
    // Chords UNAVAILABLE: the provider's reason is kept (never "failed for this track").
    globalThis.__noChordsReason = 'Chord detection didn\u2019t return a result for this track. This is usually on our end rather than your song.';
    const u = decode(ssr());
    assert.match(u, /No chords for this song\.<\/p><p class="noChordsReason" role="status" data-testid="completed-job-message">Chord detection didn’t return a result/);
    // Not playable (e.g. audio still loading): the same stage, still no presets (26B fable N10).
    const np = decode(ssr({ playable: false }));
    assert.match(np, /No chords for this song\./, 'really the no-chords stage');
    assert.doesNotMatch(np, /stage-presets|data-preset=|Practice presets|Mute my part|Solo my part/, 'no presets when not playable');
  } finally {
    globalThis.__noChords = false;
    globalThis.__noChordsReason = null;
  }
});

// ═══ P2.1 — runs, through the screen, into the engine ════════════════════════

// D4 (Jon 2026-11-21) through the screen, into the engine. Replaces the P2.1
// "tap = loop" walk-through and the QA C-10 (option b) screen test: a tap now
// JUMPS (seek + play) and never loops, so the C-10 bug (a tap with the loop off
// extending the remembered run) has no path left. The P2 run model moved to
// the hold and is walked here.
const keyHold = (dom, el) => dom.keydown('Enter', { target: el, shiftKey: true });
const pointerTap = (dom, el) => dom.act(() => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));

test('the one-time strip hint and the strip\'s spoken legend say click where the pointer is a mouse', async () => {
  await withDom(async (dom) => {
    globalThis.matchMedia = (q) => ({ matches: /pointer: fine/.test(q), addEventListener() {}, removeEventListener() {} });
    try { globalThis.localStorage?.removeItem('sl.play.sectionHintSeen.v1'); } catch { /* none */ }
    await dom.mount(React.createElement(EngineEcho, { calls: [] }));
    assert.equal(dom.find('[data-testid="section-first-hint"]').textContent, 'Click to jump \u00b7 hold to loop');
    assert.match(dom.find('[data-testid="section-strip"] legend').textContent, /^Sections\. Click to jump, hold or Shift\+Enter to loop\./);
  });
});

test('D4 through the screen: tap jumps and plays, hold loops, hold another extends, tap the loop stops it, Loop button resumes, ⟲ restarts', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    try { globalThis.localStorage?.removeItem('sl.play.sectionHintSeen.v1'); } catch { /* none */ }
    const loops = [];
    const seeks = [];
    let plays = 0;
    await dom.mount(React.createElement(EngineEcho, { calls: loops, onSeek: (t) => seeks.push(t), onPlay: () => { plays += 1; } }));
    const chip = (i) => dom.findAll('[data-testid="section-strip"] button')[i];
    const loopBtn = () => dom.find('[data-testid="transport-loop"]');
    const restart = () => dom.find('[data-testid="transport-restart"]');
    const hint = () => dom.find('[data-testid="section-hint"]')?.textContent ?? null;

    const readout = () => dom.find('[data-testid="transport-loop-text"]').textContent;
    const first = () => dom.find('[data-testid="section-first-hint"]')?.textContent ?? null;
    // PR #331 r2 M-1: the one-time hint is drawn on the strip's top edge, inside the
    // strip and BEFORE its chips and the pills; never in the seek readout under the pills.
    assert.equal(first(), 'Tap to jump \u00b7 hold to loop', 'the one-time hint, on the strip, before the strip is used');
    assert.equal(readout(), '', 'not in the seek readout (under the pills, where "hold" solos)');
    assert.equal(hint(), null, 'not an in-flow line under the strip: it costs the chord stage no height');
    {
      const html = dom.find('[data-testid="player"]').innerHTML;
      const at = (t) => html.indexOf(`data-testid="${t}"`);
      assert.ok(at('section-strip') < at('section-first-hint') && at('section-first-hint') < at('part-pills'), 'inside the strip, before the pills row');
      assert.equal(dom.find('[data-testid="section-first-hint"]').closest('[data-testid="part-pills"]'), null);
    }
    assert.equal(loopBtn().getAttribute('aria-disabled'), null, 'with sections, Loop is live: it loops where the playhead is');
    assert.equal(chip(2).textContent, 'Part 3 \u00b7 0:47');

    // TAP: jump + play, nothing looped.
    await pointerTap(dom, chip(2));
    assert.deepEqual(seeks, [47]);
    assert.equal(plays, 1);
    assert.deepEqual(loops, [], 'a tap never loops');
    assert.equal(first(), null, 'the hint goes once the strip is used');
    assert.equal(globalThis.localStorage?.getItem('sl.play.sectionHintSeen.v1'), '1', 'and is remembered');

    // HOLD (long-press): loop that section; the release click is swallowed.
    await dom.pointer('pointerdown', chip(2), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await dom.advance(550);
    await dom.pointer('pointerup', chip(2), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await pointerTap(dom, chip(2));
    assert.deepEqual(loops.at(-1), { startSec: 47, endSec: 66 }, 'hold: loop Part 3');
    assert.equal(chip(2).getAttribute('aria-pressed'), 'true');
    assert.equal(plays, 2, 'a hold while paused starts playback (review L3/M23 on #330)');
    assert.deepEqual(seeks, [47], 'the swallowed release click did not jump');

    // HOLD another while looping: extend (P2) + the one-time run hint.
    await keyHold(dom, chip(1));
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 66 }, 'Shift+Enter on Part 2 extends the run');
    assert.match(hint(), /Looping these · hold one to loop it alone/);
    assert.match(dom.find('[data-testid="transport-loop-text"]').textContent, /Looping Part 2 → Part 3 · 0:09–1:06/);
    assert.equal(dom.findAll('[data-testid="section-strip"] button[aria-pressed="true"]').length, 2);
    assert.match(dom.find('[data-testid="section-strip"] legend').textContent, /Tap to jump, hold or Shift\+Enter to loop\. Looping Part 2 to Part 3\./);

    // ⟲ in a loop: back to the loop's start, play state kept.
    await dom.act(() => restart().click());
    assert.deepEqual(seeks.at(-1), 9);

    // TAP a chip of the running loop: the loop stops, no jump, the run is remembered.
    const nSeeks = seeks.length;
    await pointerTap(dom, chip(2));
    assert.equal(loops.at(-1), null, 'tap the looping chip: stop');
    assert.equal(seeks.length, nSeeks, 'no jump');
    assert.equal(dom.find('[data-testid="transport-loop-text"]').textContent, 'Loop off');

    // The Loop button: the playhead (0:20) is inside the remembered run -> it comes back.
    await dom.act(() => loopBtn().click());
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 66 });
    await dom.act(() => loopBtn().click());
    assert.equal(loops.at(-1), null);

    // TAP outside a loop that is on: jump there, the loop goes off.
    await keyHold(dom, chip(0));
    assert.deepEqual(loops.at(-1), { startSec: 0, endSec: 9 });
    await pointerTap(dom, chip(3));
    assert.equal(loops.at(-1), null);
    assert.deepEqual(seeks.at(-1), 66);

    // ⟲ with no loop: the start of the section under the playhead (0:20 -> Part 2 at 0:09).
    await dom.act(() => restart().click());
    assert.deepEqual(seeks.at(-1), 9);
    assert.equal(restart().getAttribute('aria-label'), 'Back to the start of this section');
    await dom.unmountAll();
  });
});

test('⟲ through the screen (review L2/M17): inside a multi-section loop it goes to the LOOP start, not the section start', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    const seeks = [];
    // The playhead at 0:50 is in Part 3 (0:47-1:06), 3 s past its start.
    await dom.mount(React.createElement(EngineEcho, { calls: loops, positionSec: 50, onSeek: (t) => seeks.push(t) }));
    const chip = (i) => dom.findAll('[data-testid="section-strip"] button')[i];
    const restart = () => dom.find('[data-testid="transport-restart"]');
    await dom.act(() => restart().click());
    assert.deepEqual(seeks, [47], 'no loop: the start of Part 3');
    await keyHold(dom, chip(1));
    await keyHold(dom, chip(2));
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 66 }, 'looping Part 2 -> Part 3');
    await dom.act(() => restart().click());
    assert.deepEqual(seeks.at(-1), 9, 'looping: the start of the loop (Part 2), not of Part 3');
    await dom.unmountAll();
  });
});

test('hold while PLAYING does not call play again (only a paused hold starts playback)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    let plays = 0;
    await dom.mount(React.createElement(EngineEcho, { calls: loops, status: 'playing', onPlay: () => { plays += 1; } }));
    await keyHold(dom, dom.findAll('[data-testid="section-strip"] button')[2]);
    assert.deepEqual(loops.at(-1), { startSec: 47, endSec: 66 });
    assert.equal(plays, 0);
    await dom.unmountAll();
  });
});

test('D4 through the screen: the Loop button with nothing remembered loops the section under the playhead', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    await dom.mount(React.createElement(EngineEcho, { calls: loops }));
    const loopBtn = () => dom.find('[data-testid="transport-loop"]');
    assert.equal(loopBtn().getAttribute('aria-label'), 'Loop this section');
    await dom.act(() => loopBtn().click());
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 47 }, 'the playhead is at 0:20, in Part 2');
    assert.equal(loopBtn().getAttribute('aria-pressed'), 'true');
    await dom.unmountAll();
  });
});

test('D4: with no sections, Loop is disabled and ⟲ goes to the top of the song', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    const seeks = [];
    await dom.mount(React.createElement(EngineEcho, { calls: loops, sections: [], onSeek: (t) => seeks.push(t) }));
    assert.equal(dom.find('[data-testid="section-strip"]'), null);
    assert.equal(dom.find('[data-testid="transport-loop"]').getAttribute('aria-disabled'), 'true');
    await dom.act(() => dom.find('[data-testid="transport-loop"]').click());
    assert.deepEqual(loops, []);
    await dom.act(() => dom.find('[data-testid="transport-restart"]').click());
    assert.deepEqual(seeks, [0]);
    await dom.unmountAll();
  });
});

// Slice 1b follow-up (review nit on #288): the swallow window used to start on pointerleave
// too. A MOUSE that holds a chip past the long-press, slides off it and back, and lets go
// more than SWALLOW_WINDOW_MS later then had its release click read as a TAP — which on the
// only chip of a run clears the loop it had just set. The window now starts only on
// pointerup / pointercancel. React synthesises onPointerLeave from `pointerout`, so that is
// the event dispatched here.
test('long-press (mouse): sliding off the chip and back does not lose the loop', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    await dom.mount(React.createElement(EngineEcho, { calls: loops }));
    const chip = (i) => dom.findAll('[data-testid="section-strip"] button')[i];
    const outside = dom.find('[data-testid="section-strip"]');

    await dom.pointer('pointerdown', chip(3), { pointerType: 'mouse', clientX: 5, clientY: 5 });
    await dom.advance(550);
    assert.deepEqual(loops.at(-1), { startSec: 66, endSec: 104 }, 'the long-press fired: loop only this');

    await dom.pointer('pointerout', chip(3), { pointerType: 'mouse', relatedTarget: outside });
    await dom.advance(1500); // well past the 700 ms window
    await dom.pointer('pointerover', chip(3), { pointerType: 'mouse', relatedTarget: outside });
    await dom.pointer('pointerup', chip(3), { pointerType: 'mouse', clientX: 5, clientY: 5 });
    await dom.act(() => chip(3).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
    assert.deepEqual(loops.at(-1), { startSec: 66, endSec: 104 }, 'the release click was swallowed; the loop is kept');
    assert.equal(chip(3).getAttribute('aria-pressed'), 'true');

    // ...and the window still closes after the RELEASE: a later real click is a tap again.
    await dom.advance(800);
    await dom.act(() => chip(3).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
    assert.equal(loops.at(-1), null, 'a click after the window is a tap (on the looping chip: stop the loop)');
    await dom.unmountAll();
  });
});

/**
 * #822: capture the window's `setTimeout` calls whose delay is `ms`, so a test drives
 * that timer itself instead of racing wall clock. Every other delay goes to the real
 * timer (and is recorded in `asked`, so an unexpected extra timer fails loudly).
 * Call `restore()` in a `finally`.
 */
function captureTimeouts(ms) {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const timers = [];
  const asked = [];
  globalThis.setTimeout = (fn, delay, ...args) => {
    asked.push(delay);
    if (delay !== ms) return realSet(fn, delay, ...args);
    const t = { id: `captured-${timers.length + 1}`, fn: () => fn(...args), ms: delay, cleared: false };
    timers.push(t);
    return t.id;
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
    else realClear(id);
  };
  return { timers, asked, restore: () => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; } };
}

test('long-press: leaving the chip BEFORE the threshold still cancels it', async () => {
  // Deterministic (#822): no wall clock. The chip's 500 ms timer is captured, so the
  // test decides when "before the threshold" is instead of racing a loaded box.
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    await dom.mount(React.createElement(EngineEcho, { calls: loops }));
    const chip = (i) => dom.findAll('[data-testid="section-strip"] button')[i];
    const outside = dom.find('[data-testid="section-strip"]');
    const clock = captureTimeouts(500);
    try {
      // 1. Press, leave while the 500 ms timer is still pending: cancelled, nothing loops.
      await dom.pointer('pointerdown', chip(2), { pointerType: 'mouse', clientX: 5, clientY: 5 });
      assert.deepEqual(clock.asked, [500], 'the press asks for exactly one 500 ms long-press timer');
      assert.equal(clock.timers.length, 1);
      const [pending] = clock.timers;
      assert.equal(pending.cleared, false, 'still pending: we are before the threshold');
      assert.deepEqual(loops, [], 'no loop while the press timer is pending');
      await dom.pointer('pointerout', chip(2), { pointerType: 'mouse', relatedTarget: outside });
      assert.equal(pending.cleared, true, 'leaving the chip before 500 ms cancels the long-press');
      assert.deepEqual(loops, [], 'no long-press after the pointer left');

      // 2. Control: the same press whose timer DOES fire loops, so step 1 is about the
      //    leave, not a dead timer. (Released first so the strip starts clean.)
      await dom.pointer('pointerup', chip(2), { pointerType: 'mouse', clientX: 5, clientY: 5 });
      clock.timers.length = 0;
      clock.asked.length = 0;
      await dom.pointer('pointerdown', chip(2), { pointerType: 'mouse', clientX: 5, clientY: 5 });
      assert.deepEqual(clock.asked, [500]);
      const [held] = clock.timers;
      assert.equal(held.cleared, false);
      await dom.act(() => held.fn());
      assert.deepEqual(loops, [{ startSec: 47, endSec: 66 }], 'held to the threshold without leaving: loop Part 3');
    } finally {
      clock.restore();
    }
    await dom.unmountAll();
  });
});

test('review S3 (DOM): an engine that REFUSES the loop never leaves the UI saying "Looping"', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(EngineEcho, { calls, reject: true }));
    await keyHold(dom, dom.findAll('[data-testid="section-strip"] button')[1]);
    assert.deepEqual(calls, [{ startSec: 9, endSec: 47 }], 'the run was asked for');
    assert.equal(dom.findAll('[data-testid="section-strip"] button[aria-pressed="true"]').length, 0, 'no chip pressed');
    assert.doesNotMatch(dom.find('[data-testid="transport-loop-text"]').textContent, /Looping/);
    assert.equal(dom.find('[data-testid="transport-loop"]').getAttribute('aria-pressed'), 'false');
    assert.equal(dom.find('[data-testid="transport-loop-band"]'), null, 'no band for a loop that is not there');
    await dom.unmountAll();
  });
});

test('review S3 (DOM): after "Try again" builds a NEW engine, the run is handed to it again', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    const host = await dom.mount(React.createElement(EngineEcho, { calls }));
    await keyHold(dom, dom.findAll('[data-testid="section-strip"] button')[2]);
    assert.deepEqual(calls.at(-1), { startSec: 47, endSec: 66 });
    // Retry: the view goes back to loading with a fresh engine (no loop) ...
    await dom.rerender(host, React.createElement(EngineEcho, { calls, phase: { kind: 'loading' }, loopOverride: null }));
    const before = calls.length;
    // ... and when the new engine is ready, the screen re-applies the run.
    await dom.rerender(host, React.createElement(EngineEcho, { calls, phase: { kind: 'ready' }, loopOverride: null }));
    assert.equal(calls.length, before + 1, 'the run was not re-applied to the new engine');
    assert.deepEqual(calls.at(-1), { startSec: 47, endSec: 66 });
    // Until the engine reports it, nothing claims to loop.
    assert.equal(dom.findAll('[data-testid="section-strip"] button[aria-pressed="true"]').length, 0);
    await dom.unmountAll();
  });
});

test('P2.1: a loop handed in by the engine shows as the matching run', () => {
  const h = ssr({ snapshot: snap({ loop: { startSec: 9, endSec: 66 } }) });
  assert.equal((h.match(/aria-pressed="true"/g) || []).length >= 2, true);
  assert.match(decode(h), /Looping Part 2 → Part 3 · 0:09–1:06/);
});

// ═══ P1.3 — the Mix sheet ═══════════════════════════════════════════════════

test('P1.3 + D5: the Mix sheet is a NON-MODAL dialog (no aria-modal, no scrim, half height), kept mounted (hidden) so the mix memory restores on load', () => {
  const h = ssr();
  assert.match(h, /<div class="backdrop modeless" hidden="" data-testid="mix-sheet-backdrop" data-modal="false"><div class="sheet" role="dialog" aria-labelledby="mix-title" data-testid="mix-sheet">/);
  assert.doesNotMatch(h.slice(h.indexOf('mix-sheet-backdrop') - 200), /aria-modal/, 'a non-modal dialog must not claim aria-modal');
  const sheetCss = read('src/components/play/Sheet.module.css');
  assert.match(sheetCss, /\.modeless\s*\{[^}]*background:\s*transparent;[^}]*pointer-events:\s*none;/, 'no scrim, and the stage above stays live');
  assert.match(sheetCss, /\.modeless \.sheet\s*\{[^}]*pointer-events:\s*auto;[^}]*max-height:\s*50svh;/, 'half height');
  assert.match(h, /<h2 id="mix-title" class="title">Mix<\/h2>/);
  // The stem rows are real range inputs in the sheet, six of them, in the mixer order.
  const sheet = h.slice(h.indexOf('data-testid="mix-sheet"'));
  assert.deepEqual([...sheet.matchAll(/data-stem="(\w+)" role="group"/g)].map((m) => m[1]), STEMS);
  assert.equal((sheet.match(/<input id="mixer-fader-\w+" class="hfader" type="range"/g) || []).length, 6);
  const css = read('src/components/play/MixSheet.module.css');
  assert.match(css, /\.list\s*\{[^}]*overflow-y:\s*auto/, 'the stem list scrolls');
  assert.match(css, /\.head\s*\{[^}]*flex-shrink:\s*0/, 'the header is pinned');
  assert.match(css, /\.tools\s*\{[^}]*flex-shrink:\s*0/, 'Reset is pinned under the header (design audit #6)');
  // Design audit #6: in the sheet, Reset comes after the header and before the rows; no presets.
  assert.ok(sheet.indexOf('id="mix-title"') < sheet.indexOf('data-testid="mix-reset"'));
  assert.ok(sheet.indexOf('data-testid="mix-reset"') < sheet.indexOf('class="list"'));
  assert.doesNotMatch(sheet, /data-preset=|mix-presets|Practice presets/);
  assert.doesNotMatch(read('src/components/play/MixSheet.tsx'), /from '\.\/Presets'/, 'the sheet no longer imports the presets');
});

test('P1.3 (DOM): Mix opens the sheet, focus moves in, Escape closes it and focus returns to Mix; the header shows Now/Next and play/pause', async () => {
  globalThis.__nowNext = { now: 'F♯m', nowSpoken: 'F sharp minor', next: 'D', nextSpoken: 'D' };
  try {
    await withDom(async (dom) => {
      setMedia(false);
      let plays = 0;
      await dom.mount(React.createElement(Player.PlayerView, viewProps({ onPlay: () => plays++ })));
      const mix = dom.find('[data-testid="transport-mix"]');
      mix.focus();
      await dom.act(() => mix.click());
      const backdrop = dom.find('[data-testid="mix-sheet-backdrop"]');
      assert.equal(backdrop.hidden, false);
      assert.equal(mix.getAttribute('aria-expanded'), 'true');
      assert.equal(dom.document.activeElement.textContent, 'Close', 'focus moved into the sheet');
      assert.equal(dom.find('[data-testid="mix-now"]').textContent, 'F♯m');
      assert.match(dom.find('[data-testid="mix-sheet"]').textContent, /Now F sharp minor, next D/);
      await dom.act(() => dom.find('[data-testid="mix-sheet"] button[aria-label="Play"]').click());
      assert.equal(plays, 1);
      await dom.keydown('Escape', { target: dom.document.activeElement });
      assert.equal(dom.find('[data-testid="mix-sheet-backdrop"]').hidden, true);
      assert.equal(dom.document.activeElement, mix, 'focus returned to Mix');
      await dom.unmountAll();
    });
  } finally {
    globalThis.__nowNext = null;
  }
});

test('focus trap: Tab past the last control wraps to the first, Shift+Tab before the first wraps to the last', () => {
  const { trapTarget } = Sheet;
  const items = ['a', 'b', 'c'];
  assert.equal(trapTarget(items, 'c', false), 'a');
  assert.equal(trapTarget(items, 'a', true), 'c');
  assert.equal(trapTarget(items, 'b', false), null, 'inside: the browser moves focus');
  assert.equal(trapTarget(items, 'b', true), null);
  assert.equal(trapTarget(items, 'zzz', false), 'a', 'focus outside the sheet comes back in');
  assert.equal(trapTarget([], 'a', false), null);
});

test('DB-13 (a) (DOM, desktop column; phones have no presets since design audit #6): the first "Mute my part" asks "Which part do you play?" (Guitar pre-selected), remembers it, then is one tap', async () => {
  await withDom(async (dom) => {
    setMedia(true);
    const mutes = [];
    const onMute = (stem, m) => mutes.push([stem, m]);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onMute })));
    const mine = () => dom.find('[data-testid="desk-presets"] button[data-preset="mine"]');
    await dom.act(() => mine().click());
    assert.deepEqual(mutes, [], 'nothing muted before the answer');
    const sheet = dom.find('aside[aria-labelledby="mix-h"]');
    assert.match(sheet.textContent, /Which part do you play\?/);
    const parts = [...sheet.querySelectorAll('[aria-labelledby="desk-presets-ask"] button[aria-pressed]')];
    assert.deepEqual(parts.map((b) => b.textContent), ['Guitar', 'Bass', 'Keys', 'Drums', 'Vocals']);
    assert.equal(parts[0].getAttribute('aria-pressed'), 'true', 'Guitar pre-selected');
    await dom.act(() => parts[1].click());
    await dom.act(() => [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Mute bass').click());
    assert.deepEqual(mutes, [['bass', true]]);
    assert.equal(dom.window.localStorage.getItem('sl.play.part.v1'), 'bass');
    await dom.unmountAll();
    // A later visit: the part is read back; one tap mutes it.
    mutes.length = 0;
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onMute })));
    await dom.act(() => mine().click());
    assert.deepEqual(mutes, [['bass', true]]);
    assert.match(dom.find('aside[aria-labelledby="mix-h"]').textContent, /Your part: Bass\./);
    await dom.unmountAll();
  });
});

test('P1.3 + D5: the Mix button names the mix state ("Guitar 30%", "Guitar solo", "Custom")', () => {
  const at = (over) => {
    const s = snap();
    s.stems = s.stems.map((x) => ({ ...x, gain: 1, ...(over[x.name] ?? {}) }));
    return ssr({ snapshot: s });
  };
  assert.match(at({}), /<span class="mixState">Full song<\/span>/);
  assert.match(at({ guitar: { gain: 0.3 } }), /<span class="mixState">Guitar 30%<\/span>/);
  assert.match(at({ vocals: { muted: true } }), /<span class="mixState">Vocals muted<\/span>/);
  assert.match(at({ guitar: { soloed: true } }), /<span class="mixState">Guitar solo<\/span>/);
  assert.match(at({ guitar: { gain: 0.3 }, bass: { muted: true } }), /<span class="mixState">Custom<\/span>/);
});

// ═══ Phase A D5 — "my part" pills on the play screen ════════════════════════

/**
 * An engine stand-in for the mix: onGain/onMute/onSolo are applied to the
 * snapshot (effectivelySilent resolved as engine.ts does) and recorded.
 * Nothing here can seek or restart: the test asserts no onSeek/onPlay/onPause.
 */
function MixEcho({ calls, unavailable = [], ...over }) {
  const [st, setSt] = React.useState(() =>
    STEMS.map((name) => ({ name, availability: unavailable.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false })),
  );
  const upd = (stem, patch) => setSt((a) => a.map((x) => (x.name === stem && x.availability === 'ready' ? { ...x, ...patch } : x)));
  const any = st.some((x) => x.soloed);
  const stems = st.map((x) => ({ ...x, effectivelySilent: x.muted || (any && !x.soloed) }));
  return React.createElement(Player.PlayerView, viewProps({
    ...over,
    snapshot: snap({ stems, degraded: unavailable.length ? { missing: unavailable } : null }),
    onGain: (stem, g) => { calls.push(['gain', stem, g]); upd(stem, { gain: g }); },
    onMute: (stem, m) => { calls.push(['mute', stem, m]); upd(stem, { muted: m }); },
    onSolo: (stem, v) => { calls.push(['solo', stem, v]); upd(stem, { soloed: v }); },
    onSeek: () => calls.push(['seek']),
    onPlay: () => calls.push(['play']),
    onPause: () => calls.push(['pause']),
  }));
}

test('D5: the pills sit below the section strip, just above the transport (the strip cue owns the stage edge), Guitar first, one per stem', () => {
  const h = ssr();
  const at = (re) => h.search(re);
  assert.ok(at(/data-view="stage"/) < at(/data-testid="section-strip"/), 'stage, then strip');
  assert.ok(at(/data-testid="section-strip"/) < at(/data-testid="part-pills"/), 'below the section strip');
  assert.ok(at(/data-testid="part-pills"/) < at(/data-testid="transport"/), 'above the transport');
  const pills = h.slice(at(/data-testid="part-pills"/), at(/data-testid="transport"/));
  assert.deepEqual([...pills.matchAll(/data-stem="(\w+)"/g)].map((m) => m[1]), ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other']);
  assert.match(pills, /<legend class="sr">Parts\. Tap a part to step it 100%, 30%, muted\. Hold it, or press S, to solo it\. While a part is soloed, a tap ends the solo\.<\/legend>/);
});

test('D5: no pills on desktop (the mixer column is always there)', async () => {
  await withDom(async (dom) => {
    setMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-testid="part-pills"]'), null);
    await dom.unmountAll();
  });
});

test('D5 (DOM): a tap cycles Guitar 100% -> 30% -> muted -> 100%; the pill, its aria and the Mix label follow; nothing seeks or restarts', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const gtr = () => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
    const label = () => dom.find('[data-testid="transport-mix"] .mixState').textContent;
    assert.equal(gtr().getAttribute('aria-label'), 'Guitar, 100%');
    assert.equal(gtr().getAttribute('aria-pressed'), 'false');
    assert.equal(label(), 'Full song');

    await dom.act(() => gtr().click());
    assert.deepEqual(calls, [['gain', 'guitar', 0.3]]);
    assert.equal(gtr().textContent, 'Gtr 30%');
    assert.equal(gtr().getAttribute('aria-label'), 'Guitar, 30%');
    assert.equal(gtr().getAttribute('aria-pressed'), 'true');
    assert.equal(label(), 'Guitar 30%');

    calls.length = 0;
    await dom.act(() => gtr().click());
    assert.deepEqual(calls, [['mute', 'guitar', true]]);
    assert.equal(gtr().textContent, 'Gtr muted');
    assert.equal(gtr().getAttribute('aria-label'), 'Guitar, muted');
    assert.equal(label(), 'Guitar muted');

    calls.length = 0;
    await dom.act(() => gtr().click());
    assert.deepEqual(calls, [['gain', 'guitar', 1], ['mute', 'guitar', false]], 'level first, then unmute: never back through 30%');
    assert.equal(gtr().textContent, 'Gtr 100%');
    assert.equal(gtr().getAttribute('aria-pressed'), 'false');
    assert.equal(label(), 'Full song');

    // A second stem changed: the label says Custom.
    await dom.act(() => gtr().click());
    await dom.act(() => dom.find('[data-testid="part-pills"] button[data-stem="vocals"]').click());
    assert.equal(label(), 'Custom');
    await dom.unmountAll();
  });
});

test('D5 (DOM): long-press (500 ms) solos Guitar, its release click is swallowed, and a second long-press un-solos it', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const pill = (stem) => dom.find(`[data-testid="part-pills"] button[data-stem="${stem}"]`);
    const label = () => dom.find('[data-testid="transport-mix"] .mixState').textContent;
    const hold = async () => {
      await dom.pointer('pointerdown', pill('guitar'), { pointerType: 'touch', clientX: 5, clientY: 5 });
      await dom.advance(550);
      await dom.pointer('pointerup', pill('guitar'), { pointerType: 'touch', clientX: 5, clientY: 5 });
      await dom.act(() => pill('guitar').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
    };
    await hold();
    assert.deepEqual(calls, [['solo', 'guitar', true]], 'the release click did not also step the level');
    assert.equal(pill('guitar').textContent, 'Gtr solo');
    assert.equal(pill('guitar').getAttribute('aria-label'), 'Guitar, solo. Tap to end the solo');
    assert.equal(pill('bass').textContent, 'Bass silent');
    assert.equal(pill('bass').getAttribute('aria-label'), 'Bass, silent while another part is soloed, back at 100% when the solo ends. Tap to end the solo');
    assert.equal(label(), 'Guitar solo');
    calls.length = 0;
    await dom.advance(800);
    await hold();
    assert.deepEqual(calls, [['solo', 'guitar', false]]);
    assert.equal(label(), 'Full song');
    await dom.unmountAll();
  });
});

test('D5 (DOM): a long-press is cancelled when the finger moves (a scroll is not a hold)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const gtr = dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
    await dom.pointer('pointerdown', gtr, { pointerType: 'touch', clientX: 5, clientY: 5 });
    await dom.pointer('pointermove', gtr, { pointerType: 'touch', clientX: 5, clientY: 30 });
    await dom.advance(600);
    assert.deepEqual(calls, []);
    await dom.unmountAll();
  });
});

test('D5 (DOM): keyboard — Enter/Space are a tap (button), S toggles solo; a soloed muted part is unmuted', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const gtr = () => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
    assert.equal(gtr().getAttribute('aria-keyshortcuts'), 'S');
    assert.equal(gtr().tagName, 'BUTTON', 'native button: Enter and Space activate it');
    // keyboard activation dispatches click with detail 0: never swallowed
    await dom.act(() => gtr().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 })));
    await dom.act(() => gtr().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 })));
    assert.equal(gtr().textContent, 'Gtr muted');
    calls.length = 0;
    // Ctrl/Cmd/Alt+S belong to the browser (save page): never a solo.
    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      const ev = await dom.keydown('s', { target: gtr(), ...mod });
      assert.equal(ev.defaultPrevented, false, 'a modified S is left to the browser (not preventDefault-ed)');
    }
    assert.deepEqual(calls, [], 'a modified S is not a solo');
    // Only S is the solo key: another letter does nothing and is not preventDefault-ed.
    const other = await dom.keydown('x', { target: gtr() });
    assert.deepEqual(calls, [], 'a non-S key is not a solo');
    assert.equal(other.defaultPrevented, false);
    // The shortcut follows the letter typed (e.key), not the physical key (e.code): on a
    // layout where S sits elsewhere, the physical QWERTY-S key typing another letter is inert.
    const physical = await dom.keydown('o', { target: gtr(), code: 'KeyS' });
    assert.deepEqual(calls, [], 'the physical S key typing another letter is not a solo');
    assert.equal(physical.defaultPrevented, false);
    await dom.keydown('s', { target: gtr() });
    // Solo = "listen just to this part": unmuted and at 100%, in one op (solo, gain, mute).
    assert.deepEqual(calls, [['solo', 'guitar', true], ['gain', 'guitar', 1], ['mute', 'guitar', false]]);
    assert.equal(gtr().textContent, 'Gtr solo');
    calls.length = 0;
    await dom.keydown('S', { target: gtr() });
    assert.deepEqual(calls, [['solo', 'guitar', false]]);
    calls.length = 0;
    // ...and the letter s typed from a different physical key is the solo key.
    const typed = await dom.keydown('s', { target: gtr(), code: 'KeyO' });
    assert.equal(typed.defaultPrevented, true);
    assert.deepEqual(calls, [['solo', 'guitar', true]], 's typed from another physical key solos');
    await dom.unmountAll();
  });
});

test('D5 (DOM): a held S (key auto-repeat) solos once; repeats are swallowed but not acted on (#763)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const gtr = () => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
    // A repeat-only S on a never-pressed pill does nothing (but is still preventDefault-ed).
    const lone = await dom.keydown('s', { target: gtr(), repeat: true });
    assert.deepEqual(calls, [], 'repeat-only S does nothing');
    assert.equal(lone.defaultPrevented, true);
    assert.notEqual(gtr().textContent, 'Gtr solo');
    const first = await dom.keydown('s', { target: gtr() });
    assert.equal(first.defaultPrevented, true);
    assert.deepEqual(calls, [['solo', 'guitar', true]], 'first press solos once (part was not muted)');
    calls.length = 0;
    for (const key of ['s', 's', 'S', 'S']) {
      const ev = await dom.keydown(key, { target: gtr(), repeat: true });
      assert.equal(ev.defaultPrevented, true, 'a repeat is still preventDefault-ed');
    }
    assert.deepEqual(calls, [], 'no call from auto-repeat, either case');
    assert.equal(gtr().textContent, 'Gtr solo');
    await dom.keydown('s', { target: gtr() });
    assert.deepEqual(calls, [['solo', 'guitar', false]], 'a fresh press un-solos once');
    calls.length = 0;
    // A real capital S comes with Shift held (the cases above are Caps Lock): Shift+S is
    // still the solo key, and a held Shift+S still solos once.
    const shifted = await dom.keydown('S', { target: gtr(), shiftKey: true });
    assert.equal(shifted.defaultPrevented, true);
    assert.deepEqual(calls, [['solo', 'guitar', true]], 'Shift+S solos');
    calls.length = 0;
    for (let i = 0; i < 3; i += 1) {
      const ev = await dom.keydown('S', { target: gtr(), shiftKey: true, repeat: true });
      assert.equal(ev.defaultPrevented, true, 'a Shift+S repeat is still preventDefault-ed');
    }
    assert.deepEqual(calls, [], 'no call from a held Shift+S');
    assert.equal(gtr().textContent, 'Gtr solo');
    await dom.unmountAll();
  });
});

test('D5 (DOM): any keydown on a pill ends a pending long-press swallow, so the next pointer click is a tap (#763)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const gtr = () => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
    await dom.pointer('pointerdown', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await dom.advance(550);
    await dom.pointer('pointerup', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
    assert.deepEqual(calls, [['solo', 'guitar', true]], 'the long-press soloed');
    calls.length = 0;
    await dom.keydown('x', { target: gtr() });
    await dom.act(() => gtr().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
    assert.notDeepEqual(calls, [], 'the keydown cleared the swallow: this click is a tap, not a swallowed release');
    await dom.unmountAll();
  });
});

test('D5 (DOM): a missing stem is a disabled pill with a reason; tapping it does nothing', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls, unavailable: ['keys'] }));
    const keys = dom.find('[data-testid="part-pills"] button[data-stem="keys"]');
    assert.equal(keys.getAttribute('aria-disabled'), 'true');
    assert.equal(keys.getAttribute('aria-label'), 'Keys, not available');
    assert.equal(keys.textContent, 'Keys n/a');
    // The reason is the player's notice bar (review M1): no second note under the row.
    assert.equal(keys.getAttribute('aria-describedby'), 'player-notice-text');
    assert.match(dom.find('#player-notice-text').textContent, /^Keys is not available for this song\./);
    assert.equal(dom.find('[data-testid="part-pills-note"]'), null);
    await dom.act(() => keys.click());
    await dom.pointer('pointerdown', keys, { pointerType: 'touch', clientX: 5, clientY: 5 });
    await dom.advance(600);
    await dom.keydown('s', { target: keys });
    assert.deepEqual(calls, []);
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): the Mix sheet is six rows of name, M, S, slider and one Reset; no presets, no helper text, no % readouts', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const sheet = dom.find('[data-testid="mix-sheet"]');
    // Gone: the presets row, its legend ("Practice presets · Custom") and its "Your part" note.
    assert.equal(sheet.querySelector('fieldset'), null, 'no presets fieldset');
    assert.equal(sheet.querySelector('[data-preset]'), null);
    assert.doesNotMatch(sheet.textContent, /Practice presets|Custom|Mute my part|Solo my part|Full song|Your part|Which part do you play/);
    // Six rows, in mixer order; each is exactly: name, M, S, one slider. No "%" text.
    const rows = [...sheet.querySelectorAll('[data-layout="rows"][data-stem]')];
    assert.deepEqual(rows.map((r) => r.dataset.stem), STEMS);
    for (const r of rows) {
      assert.deepEqual([...r.querySelectorAll('button')].map((b) => b.textContent), ['M', 'S'], r.dataset.stem);
      assert.equal(r.querySelectorAll('input[type="range"]').length, 1, r.dataset.stem);
      assert.equal(r.textContent, `${r.getAttribute('aria-label')}MS`, `${r.dataset.stem}: name, M, S and nothing else visible`);
    }
    assert.doesNotMatch(sheet.textContent.replace(/Each fader sets[^.]*\./, ''), /%/, 'no percent readouts');
    assert.equal(sheet.querySelector('input[aria-label="Guitar level"]').getAttribute('aria-valuetext'), '100 percent', 'the level is still spoken');
    // One Reset, named "Reset mix", unavailable while nothing is changed.
    const reset = dom.find('[data-testid="mix-reset"]');
    assert.equal(sheet.querySelectorAll('[data-testid="mix-reset"]').length, 1);
    assert.equal(reset.textContent, 'Reset mix');
    assert.equal(reset.disabled, false, 'never `disabled`: focus must not drop to <body> after the reset');
    assert.equal(reset.getAttribute('aria-disabled'), 'true', 'nothing to reset yet');
    await dom.act(() => reset.click());
    assert.deepEqual(calls, [], 'a clean mix: Reset does nothing');
    // Change the mix from the sheet: lower bass, mute drums, solo vocals.
    const fader = sheet.querySelector('input[aria-label="Bass level"]');
    await dom.act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fader), 'value').set.call(fader, '30');
      fader.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await dom.act(() => fader.dispatchEvent(new dom.window.Event('blur')));
    await dom.nextFrame(); // the Mixer sends a drag on the next animation frame
    await dom.act(() => sheet.querySelector('button[aria-label="Mute Drums"]').click());
    await dom.act(() => sheet.querySelector('button[aria-label="Solo Vocals"]').click());
    assert.equal(reset.getAttribute('aria-disabled'), null, 'something to reset');
    assert.equal(dom.find('[data-testid="transport-mix"] .mixState').textContent, 'Vocals solo');
    calls.length = 0;
    reset.focus();
    await dom.act(() => reset.click());
    // Reset = the old "Full song": solos off, levels to 100%, mutes off; stem by stem in mixer order.
    assert.deepEqual(calls, [['mute', 'drums', false], ['gain', 'bass', 1], ['solo', 'vocals', false]]);
    assert.equal(dom.find('[data-testid="transport-mix"] .mixState').textContent, 'Full song');
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    assert.equal(dom.document.activeElement, reset, 'focus stays on Reset');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): a mute alone, or a solo alone (every level still 100%), makes Reset available, and Reset undoes it; M and S say their state', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const sheet = dom.find('[data-testid="mix-sheet"]');
    const reset = dom.find('[data-testid="mix-reset"]');
    const btn = (label) => sheet.querySelector(`button[aria-label="${label}"]`);
    // Mute only: no slider touched.
    assert.equal(btn('Mute Keys').getAttribute('aria-pressed'), 'false');
    await dom.act(() => btn('Mute Keys').click());
    assert.equal(btn('Mute Keys').getAttribute('aria-pressed'), 'true');
    assert.equal(reset.getAttribute('aria-disabled'), null, 'a mute alone is something to reset');
    calls.length = 0;
    await dom.act(() => reset.click());
    assert.deepEqual(calls, [['mute', 'keys', false]]);
    assert.equal(btn('Mute Keys').getAttribute('aria-pressed'), 'false');
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    // Solo only: no slider touched.
    assert.equal(btn('Solo Guitar').getAttribute('aria-pressed'), 'false');
    await dom.act(() => btn('Solo Guitar').click());
    assert.equal(btn('Solo Guitar').getAttribute('aria-pressed'), 'true', 'the phone Solo button says it is on');
    assert.equal(reset.getAttribute('aria-disabled'), null, 'a solo alone is something to reset');
    calls.length = 0;
    await dom.act(() => reset.click());
    assert.deepEqual(calls, [['solo', 'guitar', false]]);
    assert.equal(btn('Solo Guitar').getAttribute('aria-pressed'), 'false');
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    assert.equal(dom.find('[data-testid="transport-mix"] .mixState').textContent, 'Full song');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): a lowered level alone (slider, or one pill tap; no mute, no solo) makes Reset available, and Reset brings it back to 100% (26C fable B1)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const sheet = dom.find('[data-testid="mix-sheet"]');
    const reset = dom.find('[data-testid="mix-reset"]');
    assert.equal(reset.getAttribute('aria-disabled'), 'true', 'a fresh mix: nothing to reset');
    // 1. One slider moved, nothing else touched.
    const fader = sheet.querySelector('input[aria-label="Bass level"]');
    await dom.act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fader), 'value').set.call(fader, '40');
      fader.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await dom.act(() => fader.dispatchEvent(new dom.window.Event('blur')));
    await dom.nextFrame(); // the Mixer sends a drag on the next animation frame
    assert.equal(reset.getAttribute('aria-disabled'), null, 'a lowered level alone is something to reset');
    calls.length = 0;
    await dom.act(() => reset.click());
    assert.deepEqual(calls, [['gain', 'bass', 1]]);
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    assert.equal(fader.getAttribute('aria-valuetext'), '100 percent');
    // 1b. Still no "%" text once a level is below 100 (the row is name, M, S only).
    await dom.act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fader), 'value').set.call(fader, '40');
      fader.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await dom.nextFrame();
    assert.equal(sheet.querySelector('[data-layout="rows"][data-stem="bass"]').textContent, 'BassMS', 'no % readout below 100 either');
    await dom.act(() => reset.click());
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    // 2. One pill tap (that part to 30%), nothing else touched.
    await dom.act(() => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]').click());
    assert.equal(reset.getAttribute('aria-disabled'), null, 'a pill-lowered level alone is something to reset');
    calls.length = 0;
    await dom.act(() => reset.click());
    assert.deepEqual(calls, [['gain', 'guitar', 1]]);
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): Reset covers the last stem (Other) alone, and ignores a part remembered from before (26B fable N12, N7)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    dom.window.localStorage.setItem('sl.play.part.v1', 'bass'); // phones may still hold one from the old presets
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const sheet = dom.find('[data-testid="mix-sheet"]');
    const reset = dom.find('[data-testid="mix-reset"]');
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    await dom.act(() => sheet.querySelector('button[aria-label="Mute Other"]').click());
    assert.equal(reset.getAttribute('aria-disabled'), null, 'a change on Other alone is something to reset');
    calls.length = 0;
    await dom.act(() => reset.click());
    assert.deepEqual(calls, [['mute', 'other', false]], 'Other is restored; nothing else is touched (no "Solo my part")');
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): an unavailable stem\'s row is its name, M, S and its note; no level readout or dash; M, S and slider disabled (26C fable F1)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls, unavailable: ['keys'] }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const sheet = dom.find('[data-testid="mix-sheet"]');
    const row = sheet.querySelector('[data-layout="rows"][data-stem="keys"]');
    const note = row.querySelector('p');
    assert.match(note.textContent, /^Unavailable — /);
    assert.equal(row.textContent, `KeysMS${note.textContent}`, 'name, M, S, the note; nothing else');
    for (const b of row.querySelectorAll('button')) assert.equal(b.disabled, true, b.getAttribute('aria-label'));
    const slider = row.querySelector('input[type="range"]');
    assert.equal(slider.disabled, true);
    assert.equal(slider.getAttribute('aria-valuetext'), 'Unavailable');
    assert.equal(slider.getAttribute('aria-describedby'), note.id);
    // A ready row next to it is unchanged: name, M, S only.
    const gtr = sheet.querySelector('[data-layout="rows"][data-stem="guitar"]');
    assert.equal(gtr.textContent, 'GuitarMS');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): Reset also undoes what the pills did (a lowered level, a mute)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const pill = (stem) => dom.find(`[data-testid="part-pills"] button[data-stem="${stem}"]`);
    await dom.act(() => pill('guitar').click()); // guitar 30%
    await dom.act(() => pill('keys').click()); // keys 30%
    await dom.act(() => pill('keys').click()); // keys muted
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    calls.length = 0;
    await dom.act(() => dom.find('[data-testid="mix-reset"]').click());
    assert.deepEqual(calls, [['gain', 'guitar', 1], ['gain', 'keys', 1], ['mute', 'keys', false]]);
    for (const st of ['guitar', 'keys']) assert.equal(pill(st).getAttribute('aria-pressed'), 'false', `${st} pill back to full`);
    assert.equal(dom.find('[data-testid="transport-mix"] .mixState').textContent, 'Full song');
    await dom.unmountAll();
  });
});

test('D5 (DOM, desktop column; kept there by design audit #6): presets — "Solo my part" asks once (Guitar pre-selected) then solos; "Mute my part"; "Full song"', async () => {
  await withDom(async (dom) => {
    setMedia(true);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const aside = dom.find('aside[aria-labelledby="mix-h"]');
    const preset = (id) => dom.find(`[data-testid="desk-presets"] button[data-preset="${id}"]`);
    assert.deepEqual(dom.findAll('[data-testid="desk-presets"] button[data-preset]').map((b) => b.textContent), ['Mute my part', 'Solo my part', 'Full song']);
    assert.equal(dom.find('[data-testid="mix-reset"]'), null, 'desktop has its presets, not the phone Reset');
    await dom.act(() => preset('solo').click());
    assert.match(aside.textContent, /Which part do you play\?/);
    await dom.act(() => [...aside.querySelectorAll('button')].find((b) => b.textContent === 'Solo guitar').click());
    assert.deepEqual(calls, [['solo', 'guitar', true]]);
    assert.equal(preset('solo').getAttribute('aria-pressed'), 'true');
    // "Mute my part" sets mutes and clears the solo (P1.3).
    calls.length = 0;
    await dom.act(() => preset('mine').click());
    assert.deepEqual(calls, [['solo', 'guitar', false], ['mute', 'guitar', true]]);
    assert.equal(preset('mine').getAttribute('aria-pressed'), 'true');
    calls.length = 0;
    await dom.act(() => preset('full').click());
    assert.deepEqual(calls, [['mute', 'guitar', false]]);
    assert.equal(preset('full').getAttribute('aria-pressed'), 'true');
    await dom.unmountAll();
  });
});

test('D5 + M3 (DOM): the non-modal Mix sheet makes what it covers inert (no Tab under it), and Escape from outside the sheet closes it', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const mix = dom.find('[data-testid="transport-mix"]');
    mix.focus();
    await dom.act(() => mix.click());
    const backdrop = dom.find('[data-testid="mix-sheet-backdrop"]');
    assert.equal(backdrop.hidden, false);
    assert.equal(dom.find('[data-testid="mix-sheet"]').getAttribute('aria-modal'), null);
    // Tab is not trapped: Tab from the last control is left to the browser.
    const items = [...dom.findAll('[data-testid="mix-sheet"] button, [data-testid="mix-sheet"] input')];
    items.at(-1).focus();
    const ev = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await dom.act(() => items.at(-1).dispatchEvent(ev));
    assert.equal(ev.defaultPrevented, false, 'no focus trap in a non-modal sheet');
    // A tap on the backdrop layer does not close it (it passes through in CSS).
    await dom.pointer('pointerdown', backdrop, {});
    await dom.act(() => backdrop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    assert.equal(backdrop.hidden, false);
    // M3: the player body (stage, pills, chips, transport) is inert while the sheet is open;
    // the header (back, ⋯) and the sheet are not.
    const body = dom.find('[data-testid="player-body"]');
    assert.equal(body.getAttribute('inert'), '', 'covered regions are inert');
    for (const sel of ['[data-testid="part-pills"]', '[data-testid="section-strip"]', '[data-testid="transport"]', '[data-testid="player-harmony-track"]'])
      assert.ok(dom.find(sel).closest('[inert]'), `${sel} is inside the inert region`);
    assert.equal(dom.find('[data-testid="mix-sheet"]').closest('[inert]'), null, 'the sheet itself is live');
    assert.equal(dom.find('[data-testid="player-more"]').closest('[inert]'), null, 'the header is live');
    // Escape with focus outside the sheet (on the page) closes it; focus goes back to Mix.
    dom.document.activeElement.blur();
    await dom.keydown('Escape', { target: dom.document.body });
    assert.equal(backdrop.hidden, true);
    assert.equal(body.getAttribute('inert'), null, 'live again once the sheet closes');
    assert.equal(dom.document.activeElement, mix);
    assert.deepEqual(calls.filter((c) => ['seek', 'play', 'pause'].includes(c[0])), []);
    await dom.unmountAll();
  });
});

test('D5 (DOM): with the ⋯ menu open over the Mix sheet, Escape closes only the menu', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(MixEcho, { calls: [] }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    const first = dom.find('#player-menu button');
    await dom.keydown('Escape', { target: first });
    assert.equal(dom.find('#player-menu'), null, 'the menu closed');
    assert.equal(dom.find('[data-testid="mix-sheet-backdrop"]').hidden, false, 'the Mix sheet stayed open');
    await dom.unmountAll();
  });
});

test('L2 (DOM): with the ⋯ menu open over the Mix sheet and focus on the ⋯ button itself, Escape closes only the menu', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(MixEcho, { calls: [] }));
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const more = dom.find('[data-testid="player-more"]');
    await dom.act(() => more.click());
    more.focus();
    await dom.keydown('Escape', { target: more });
    assert.equal(dom.find('#player-menu'), null, 'the menu closed');
    assert.equal(dom.find('[data-testid="mix-sheet-backdrop"]').hidden, false, 'the Mix sheet stayed open');
    await dom.keydown('Escape', { target: more });
    assert.equal(dom.find('[data-testid="mix-sheet-backdrop"]').hidden, true, 'a second Escape closes the sheet');
    await dom.unmountAll();
  });
});

test('H1/M2 (DOM): while a part is soloed a tap ENDS the solo and never mutes; a "silent" pill keeps its level and shows it once the solo ends', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const pill = (stem) => dom.find(`[data-testid="part-pills"] button[data-stem="${stem}"]`);
    const label = () => dom.find('[data-testid="transport-mix"] .mixState').textContent;
    await dom.act(() => pill('guitar').click()); // 30%
    await dom.act(() => pill('drums').click()); // 30%
    await dom.keydown('s', { target: pill('guitar') }); // solo (to 100%)
    calls.length = 0;
    // H1: a tap on the soloed pill un-solos it; it never mutes it.
    await dom.act(() => pill('guitar').click());
    assert.deepEqual(calls, [['solo', 'guitar', false]]);
    assert.equal(pill('guitar').textContent, 'Gtr 100%');
    // M2: a tap on a pill silenced by another's solo ends that solo and changes nothing else.
    await dom.keydown('s', { target: pill('bass') });
    assert.equal(pill('drums').textContent, 'Drums silent');
    assert.match(pill('drums').getAttribute('aria-label'), /back at 30% when the solo ends\. Tap to end the solo$/);
    calls.length = 0;
    await dom.act(() => pill('drums').click());
    assert.deepEqual(calls, [['solo', 'bass', false]], 'no level or mute change on a part you cannot hear');
    assert.equal(pill('drums').textContent, 'Drums 30%', 'its own level is back on the pill');
    assert.equal(label(), 'Drums 30%', 'the solo brought guitar to 100%, so drums is the one change');
    await dom.unmountAll();
  });
});

test('H1 (DOM): a tap never leaves the song silent — muting the last audible part brings it back to 100%', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const pill = (stem) => dom.find(`[data-testid="part-pills"] button[data-stem="${stem}"]`);
    for (const stem of ['bass', 'keys', 'drums', 'vocals', 'other']) {
      await dom.act(() => pill(stem).click());
      await dom.act(() => pill(stem).click());
    }
    await dom.act(() => pill('guitar').click());
    assert.equal(pill('guitar').textContent, 'Gtr 30%');
    calls.length = 0;
    await dom.act(() => pill('guitar').click());
    assert.deepEqual(calls, [['gain', 'guitar', 1]], 'the last audible part is not muted: it comes back to 100%');
    assert.equal(pill('guitar').textContent, 'Gtr 100%');
    await dom.unmountAll();
  });
});

test('D5 (DOM): a hold shorter than 500 ms is a tap, not a solo (the threshold is 500 ms)', async () => {
  // Deterministic: no wall clock. The pill's timers are captured, so the test reads the
  // delay the long-press asked for and decides itself whether that timer ever fires.
  await withDom(async (dom) => {
    setMedia(false);
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    // 26C fable F3: only a 500 ms request is captured; every other delay goes to the real
    // timer, so a scheduler timer in this window still runs (and shows up in `asked`
    // as an extra delay, failing loudly instead of hanging).
    const timers = new Map();
    const asked = [];
    let nextId = 1;
    globalThis.setTimeout = (fn, ms, ...args) => {
      asked.push(ms);
      if (ms !== 500) return realSet(fn, ms, ...args);
      const id = `pill-${nextId++}`;
      timers.set(id, { fn: () => fn(...args), ms, cleared: false });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const t = timers.get(id);
      if (t) t.cleared = true;
      else realClear(id);
    };
    try {
      const gtr = () => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
      // 1. A press asks for exactly one 500 ms timer; released before it fires, it is cancelled and the release is a tap.
      await dom.pointer('pointerdown', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
      assert.deepEqual(asked, [500], 'the long-press threshold is 500 ms');
      const press = [...timers.entries()];
      assert.deepEqual(calls, [], 'no solo while the press timer is pending');
      await dom.pointer('pointerup', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
      assert.equal(press[0][1].cleared, true, 'release before 500 ms cancels the long-press');
      await dom.act(() => gtr().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
      assert.deepEqual(calls, [['gain', 'guitar', 0.3]], 'released before the threshold: a tap');

      // 2. The same press whose 500 ms timer DOES fire is a solo (so step 1 is about the threshold, not a dead timer).
      calls.length = 0;
      timers.clear();
      asked.length = 0;
      await dom.pointer('pointerdown', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
      const [[, held]] = [...timers.entries()];
      assert.equal(held.ms, 500);
      await dom.act(() => held.fn());
      assert.deepEqual(calls, [['solo', 'guitar', true], ['gain', 'guitar', 1]], 'held to the threshold: a solo (at 100%, from the 30% the tap left)');
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
      await dom.unmountAll();
    }
  });
});

test('L1 (DOM): the Other pill shows only when the song has an Other stem', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(MixEcho, { calls: [], unavailable: ['other'] }));
    assert.equal(dom.find('[data-testid="part-pills"] button[data-stem="other"]'), null, 'never produced: no pill');
    assert.equal(dom.findAll('[data-testid="part-pills"] button').length, 5);
    await dom.unmountAll();
  });
});

test('Phase A: the ⋯ menu and Song info do not link to the loops product, even when a loops URL is passed', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ loopsHref: '/loops?job=job-1' })));
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    const items = dom.findAll('#player-menu button, #player-menu a').map((b) => b.textContent);
    assert.ok(items.includes('See all chords') && items.includes('Song info'), `the menu opened: ${items.join(' | ')}`);
    assert.equal(dom.findAll('#player-menu a[href*="/loops"]').length, 0);
    assert.doesNotMatch(dom.find('#player-menu').textContent, /Download loops/);
    await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
    assert.doesNotMatch(dom.find('[data-testid="player"]').innerHTML, /href="\/loops|Download loops/);
    await dom.unmountAll();
  });
});

// ═══ P1.4 — desktop ═════════════════════════════════════════════════════════

test('P1.4 desktop (DOM): two columns, the mixer always visible with vertical faders; no Mix button, no sheet', async () => {
  await withDom(async (dom) => {
    setMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-testid="player"]').dataset.layout, 'desktop');
    const aside = dom.find('aside[aria-labelledby="mix-h"]');
    assert.ok(aside, 'no mixer column');
    assert.equal(aside.querySelectorAll('input.fader[orient="vertical"]').length, 6, 'vertical faders');
    assert.ok(aside.querySelector('[data-testid="desk-presets"]'));
    assert.equal(dom.find('[data-testid="transport-mix"]'), null);
    assert.equal(dom.find('[data-testid="mix-sheet"]'), null);
    assert.ok([...aside.querySelectorAll('button')].some((b) => b.textContent === 'See all chords'));
    await dom.unmountAll();
  });
});

// ═══ accessibility details from the mockups ═════════════════════════════════

test('44px targets on every new control (CSS)', () => {
  const css = (f) => read(`src/components/play/${f}`);
  const px = (body, prop) => Number((body.match(new RegExp(`(?:^|[;\\s])${prop}:\\s*(\\d+)px`)) || [])[1] ?? NaN);
  const rule = (src, sel) => src.match(new RegExp(`${sel.replace(/[.[\]'=]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))[1];
  const t = css('Transport.module.css');
  for (const sel of ['.restart', '.loop', '.mix']) assert.ok(px(rule(t, sel), 'height') >= 44, sel);
  assert.ok(px(rule(t, '.play'), 'height') >= 44);
  const p = css('Player.module.css');
  for (const sel of ['.back', '.more']) assert.ok(px(rule(p, sel), 'height') >= 44, sel);
  for (const [f, sel] of [['Player.module.css', '.menuItem'], ['Player.module.css', '.retry'], ['Presets.module.css', '.change'], ['SectionLoop.module.css', '.chip'], ['PartPills.module.css', '.pill']])
    assert.match(rule(css(f), sel), /(min-)?height:\s*var\(--touch-min, 44px\)/, `${f} ${sel}`);
  const m = css('MixSheet.module.css');
  assert.ok(px(rule(m, '.round,\n.close'), 'height') >= 44);
  // Story 2.3 (v4.0): the Mix button's state line is text >= 13px.
  assert.ok(px(rule(t, '.mixState'), 'font-size') >= 13, '.mixState font-size >= 13px');
});

test('module-graph refuses a stub that replaces nothing (a typo would silently load the real module)', () => {
  assert.throws(
    () => buildModuleGraph({ name: 'graph-typo', entries: ['lib/play/notation.ts'], overrides: { 'lib/play/notaton.ts': 'export {}' } }),
    /override\(s\) never reached/,
  );
  assert.throws(
    () => buildModuleGraph({ name: 'graph-typo-pkg', entries: ['lib/play/notation.ts'], packages: { 'next/link': 'export {}' } }),
    /package stub\(s\) never imported/,
  );
});

// ═══ review S1 — WCAG 1.4.10: no scroll when it fits, scroll when it does not ═══

test('S1: the screen scrolls only when its content cannot fit (CSS contract; measured in Chromium by player-text-size)', () => {
  const css = read('src/components/play/Player.module.css');
  const root = css.match(/\.root\s*\{([^}]*)\}/)[1];
  assert.match(root, /overflow-y:\s*auto;/, 'the root must be able to scroll');
  assert.doesNotMatch(root, /overflow:\s*hidden/, 'a hidden overflow strands Play/±5/Loop/Mix off-screen at 400% zoom');
  assert.match(css, /\.body\s*\{[^}]*flex:\s*1 0 auto;/, 'the body never shrinks below its content');
  const stage = css.match(/\.stage\s*\{([^}]*)\}/)[1];
  assert.match(stage, /flex-basis:\s*0;/, 'the stage takes the remainder');
  // Next's CSS step drops the 0 from `flex: 1 1 0`; the stage then grows with its content and Play leaves the screen.
  // Every stylesheet of the app goes through that step, so none may use the short form.
  const sheets = readdirSync(join(WEB, 'src'), { recursive: true }).filter((f) => f.endsWith('.css'));
  assert.ok(sheets.includes(join('components', 'play', 'Mixer.module.css')), 'the stylesheets were not found');
  const short = sheets.filter((f) => /flex:\s*[\d.]+\s+[\d.]+\s+0(px|%)?\s*[;!}]/.test(read(join('src', f)).replace(/\/\*[\s\S]*?\*\//g, '')));
  assert.deepEqual(short, [], 'write flex-basis: 0 on its own line here');
  assert.doesNotMatch(stage, /overflow:\s*hidden/, 'the stage must keep its content minimum (notice + chord floor), R2');
  const chords = css.match(/\.chords\s*\{([^}]*)\}/)[1];
  assert.match(chords, /min-height:\s*200px;/, 'the chord area floor (stageChromePx(28) + one 62px line), then the screen scrolls');
  assert.match(chords, /overflow:\s*hidden;/);
  assert.match(css, /@media \(max-height: 499px\) and \(min-width: 560px\)/, 'a 320px-wide zoomed window is a phone column, not two 160px columns');
  assert.match(read('src/components/play/Sheet.module.css'), /\.backdrop\s*\{[^}]*position:\s*fixed;/, 'the sheet covers the viewport even when the screen is scrolled');
});

test('stage growth: the ladder and the bars grow only into spare height, never past their caps', async () => {
  const H = await import('../src/components/ChordPhone.helpers.ts');
  assert.equal(H.TALL_NOW_PX, 96);
  assert.equal(H.GROWN_BAR_PX, 104);
  const line = { h: 62, rows: 1 };
  assert.equal(H.growScale(0, line, line), 1);
  assert.equal(H.growScale(-50, line, line), 1, 'never shrinks');
  assert.equal(H.growScale(1000, line, line), 104 / 62, 'capped');
  assert.ok(Math.abs(H.growScale(31, line, line) - (124 + 31) / 124) < 1e-9);
  assert.equal(H.growScale(100, line, null), 104 / 62 > (62 + 100) / 62 ? (62 + 100) / 62 : 104 / 62);
  assert.equal(H.growScale(100, null, null), 1);
  assert.ok(H.stageChromePx(96) > H.stageChromePx(28));
  // A name grows with its bar only as far as its slot is wide.
  assert.equal(H.grownFontPx('G', 20, 80, false, 1), 20);
  assert.ok(H.grownFontPx('G', 20, 80, false, 1.6) <= Math.floor(20 * H.GROWN_NAME_MAX));
  assert.ok(H.grownFontPx('G', 20, 80, false, 1.6) > 20);
  assert.equal(H.grownFontPx('C♯m7♭5/G♯', 14, 60, false, 1.6), 14, 'no room: unchanged');
  assert.equal(H.grownFontPx('Am', 20, 80, true, 1.6), 20, 'a wrapped name keeps its size');
  assert.ok(H.nameWidth('G', H.grownFontPx('G', 20, 40, false, 1.6)) <= 40);
});


// ═══ Phase A (2026-11-21) ═════════════════════════════════════════════════════

test('C4: ⋯ → Capo / transpose steps -6..+6, shows a badge, reaches both chord views, is remembered per job', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const open = async () => {
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
    };
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '0');
    assert.equal(dom.find('[data-testid="capo-indicator"]'), null, 'no badge at 0');
    await open();
    const group = dom.find('[data-testid="transpose-group"]');
    assert.equal(group.getAttribute('aria-labelledby'), 'player-transpose');
    assert.equal(dom.find('[data-testid="transpose-value"]').textContent, 'Off');
    assert.equal(dom.find('[data-testid="transpose-reset"]'), null);
    // Capo 2 = two steps down
    await dom.act(() => dom.find('[data-testid="transpose-down"]').click());
    await dom.act(() => dom.find('[data-testid="transpose-down"]').click());
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '-2');
    assert.equal(dom.find('[data-view="stage"]').dataset.key, 'A# major', 'the song key is passed for spelling');
    assert.equal(dom.find('[data-testid="transpose-value"]').textContent, 'Capo 2');
    assert.equal(dom.find('[data-testid="capo-indicator"]').textContent, 'Capo 2');
    assert.equal(dom.window.localStorage.getItem('sl.play.transpose.v1.job-1'), '-2');
    // the "See all chords" sheet gets the same shift
    await dom.act(() => dom.findAll('button').find((b) => b.textContent === 'See all chords').click());
    assert.equal(dom.find('[data-view="chart"]').dataset.transpose, '-2');
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    // clamp at both ends
    for (let i = 0; i < 12; i++) await dom.act(() => dom.find('[data-testid="transpose-down"]').click());
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '-6');
    // at the limit it stays focusable, so the focus (and Escape) stay in the menu
    assert.equal(dom.find('[data-testid="transpose-down"]').getAttribute('aria-disabled'), 'true');
    assert.equal(dom.find('[data-testid="transpose-down"]').disabled, false);
    assert.equal(dom.find('[data-testid="transpose-up"]').getAttribute('aria-disabled'), null);
    for (let i = 0; i < 12; i++) await dom.act(() => dom.find('[data-testid="transpose-up"]').click());
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '6');
    assert.equal(dom.find('[data-testid="transpose-up"]').getAttribute('aria-disabled'), 'true');
    assert.equal(dom.find('[data-testid="transpose-up"]').disabled, false);
    assert.equal(dom.find('[data-testid="capo-indicator"]').textContent, '+6');
    await dom.act(() => dom.find('[data-testid="transpose-down"]').click());
    assert.equal(dom.find('[data-testid="transpose-value"]').textContent, '+5 semitones');
    await dom.unmountAll();
    // a new visit to this job reads it back; another job is untouched
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '5');
    assert.equal(dom.find('[data-testid="capo-indicator"]').textContent, '+5');
    await dom.unmountAll();
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ jobId: 'job-2' })));
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '0');
    await dom.unmountAll();
    // reset
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    await open();
    await dom.act(() => {
      dom.find('[data-testid="transpose-reset"]').focus();
      dom.find('[data-testid="transpose-reset"]').click();
    });
    assert.equal(dom.find('[data-testid="transpose-reset"]'), null);
    assert.equal(dom.window.document.activeElement, dom.find('[data-testid="transpose-group"]'), 'Reset hands the focus to its group');
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '0');
    assert.equal(dom.window.localStorage.getItem('sl.play.transpose.v1.job-1'), null);
    await dom.act(() => dom.window.document.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    assert.equal(dom.find('[data-testid="transpose-group"]'), null, 'Escape still closes the menu');
    await dom.unmountAll();
    // a garbage stored value is 0
    dom.window.localStorage.setItem('sl.play.transpose.v1.job-1', 'junk');
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-view="stage"]').dataset.transpose, '0');
    await dom.unmountAll();
  });
  const css = read('src/components/play/Player.module.css');
  assert.match(css.match(/\.capoBadge\s*\{([^}]*)\}/)[1], /border-radius:\s*22px;/);
  assert.doesNotMatch(css.match(/\.capoBadge\s*\{([^}]*)\}/)[1], /accent|chord-now/);
});

test('C4: a song with no chords has no Capo / transpose control and no badge', async () => {
  globalThis.__noChords = true;
  try {
    await withDom(async (dom) => {
      setMedia(false);
      dom.window.localStorage.setItem('sl.play.transpose.v1.job-1', '-2');
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      assert.equal(dom.find('[data-testid="transpose-group"]'), null);
      assert.equal(dom.find('[data-testid="capo-indicator"]'), null);
      await dom.unmountAll();
    });
  } finally {
    delete globalThis.__noChords;
  }
});

test('#496: a song with no chords has no "See all chords" and no Capo in the ⋯ menu (Simple / Detailed is never in it, D6)', async () => {
  globalThis.__noChords = true;
  try {
    await withDom(async (dom) => {
      setMedia(false);
      await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop })));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      const items = dom.findAll('#player-menu button').map((b) => b.textContent);
      assert.ok(!items.includes('See all chords'), items.join(' | '));
      assert.equal(dom.find('[data-testid="chord-mode-simple"]'), null);
      assert.equal(dom.find('[data-testid="chord-mode-detailed"]'), null);
      assert.equal(dom.find('#player-chord-mode'), null);
      assert.ok(items.includes('Song info'), 'the rest of the menu is still there');
      assert.ok(dom.find('[data-testid="speed-group"]'));
      assert.ok(dom.find('[data-testid="count-in-toggle"]'));
      // QA S8: the ⋯ name does not promise chords that are not there.
      assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: speed, count-in, add to set list, song info, send feedback');
      await dom.unmountAll();
    });
  } finally {
    delete globalThis.__noChords;
  }
  // …and with chords, all of it is back, and the name says so.
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop })));
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    const items = dom.findAll('#player-menu button').map((b) => b.textContent);
    assert.ok(items.includes('See all chords'), items.join(' | '));
    assert.equal(dom.find('[data-testid="chord-mode-simple"]'), null, 'D6: the chord view is in the All chords sheet, not the menu');
    assert.ok(dom.find('[data-testid="transpose-group"]'));
    assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, speed, capo, count-in, add to set list, song info, send feedback');
    await dom.unmountAll();
  });
});

test('#498: the desktop aside "See all chords" shows only when the song has chords (same gate as the ⋯ items, #496)', async () => {
  const asideButtons = (dom) => [...dom.find('aside[aria-labelledby="mix-h"]').querySelectorAll('button')].map((b) => b.textContent);
  globalThis.__noChords = true;
  try {
    await withDom(async (dom) => {
      setMedia(true);
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      assert.equal(dom.find('[data-testid="player"]').dataset.layout, 'desktop');
      assert.ok(!asideButtons(dom).includes('See all chords'), asideButtons(dom).join(' | '));
      assert.ok(dom.find('aside[aria-labelledby="mix-h"] [data-testid="desk-presets"]'), 'the rest of the aside is still there');
      await dom.unmountAll();
    });
  } finally {
    delete globalThis.__noChords;
  }
  // …and with chords it is there and opens the chord sheet.
  await withDom(async (dom) => {
    setMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    const btn = [...dom.find('aside[aria-labelledby="mix-h"]').querySelectorAll('button')].find((b) => b.textContent === 'See all chords');
    assert.ok(btn, 'with chords the aside offers the chord sheet');
    await dom.act(() => btn.click());
    assert.ok(dom.find('[data-testid="chart-sheet"]'), 'the chord sheet opened');
    await dom.unmountAll();
  });
});

test('#498 + D6: with no sections Song info has no Rename parts; the ⋯ name never names it (mounted, not only the helper)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ sections: [], onSpeed: noop })));
    assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, speed, capo, count-in, add to set list, song info, send feedback');
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    assert.ok(!dom.find('#player-menu').textContent.includes('Rename parts'));
    await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
    assert.ok(dom.find('[data-testid="info-sheet"]'), 'Song info opened');
    assert.equal(dom.find('[data-testid="info-rename-parts"]'), null, 'no parts, nothing to rename');
    await dom.unmountAll();
  });
  // Server render: no overlay report yet (no chords), no sections.
  assert.match(ssr({ sections: [] }), /aria-label="More: count-in, add to set list, song info, send feedback"/);
});

test('D6: Rename parts is a button in Song info (not the ⋯ menu); it closes Song info, opens the Rename parts sheet, and focus returns to ⋯', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    assert.ok(!dom.find('#player-menu').textContent.includes('Rename parts'), 'not a ⋯ menu entry');
    await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
    const btn = dom.find('[data-testid="info-sheet"] [data-testid="info-rename-parts"]');
    assert.ok(btn, 'Song info offers Rename parts');
    assert.equal(btn.tagName, 'BUTTON');
    assert.equal(btn.textContent, 'Rename parts');
    await dom.act(() => btn.click());
    assert.equal(dom.find('[data-testid="info-sheet"]'), null, 'Song info closed');
    assert.ok(dom.find('[data-testid="rename-parts-sheet"]'), 'the Rename parts sheet opened');
    await dom.act(() => dom.find('[data-testid="rename-parts-cancel"]').click());
    await dom.act();
    assert.equal(dom.find('[data-testid="rename-parts-sheet"]'), null, 'Cancel closes it');
    assert.equal(dom.window.document.activeElement, dom.find('[data-testid="player-more"]'), 'focus back on ⋯');
    await dom.unmountAll();
  });
});

test('D6 (audit #2): the ⋯ menu is exactly All chords, Speed, Capo, Count-in, Add to set list, Song info, Send feedback, in that order', async () => {
  const entry = (el) => {
    const id = el.getAttribute('data-testid');
    if (id === 'speed-group') return 'Speed';
    if (id === 'transpose-group') return 'Capo';
    if (id === 'count-in-item') return 'Count-in';
    if (id === 'player-add-to-set') return 'Add to set list';
    if (id === 'menu-send-feedback') return 'Send feedback';
    if (el.textContent === 'See all chords') return 'All chords';
    if (el.textContent === 'Song info') return 'Song info';
    return `?${el.tagName}:${el.textContent}`;
  };
  await withDom(async (dom) => {
    setMedia(false);
    dom.window.document.cookie = 'sb-test-auth-token=x'; // signed in: the set-list item must still be one entry
    const f = stubFetch((url) => (url.startsWith('/api/set-lists?job=')
      ? [200, { lists: [{ id: LIST_ID, name: 'JAMS', song_count: 2, updated_at: 'x', has_job: false }] }] : [404, {}]));
    try {
      await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop })));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act();
      const menu = dom.find('#player-menu');
      assert.deepEqual([...menu.children].map(entry), ['All chords', 'Speed', 'Capo', 'Count-in', 'Add to set list', 'Song info', 'Send feedback']);
      assert.equal(dom.find('[data-testid="player-add-to-set"]').textContent, 'Add to set list…');
      assert.match(dom.find('#player-speed').textContent, /Beta/, 'Speed keeps its Beta tag');
      for (const gone of ['Simple', 'Detailed', 'Rename parts', 'Add to JAMS', 'One bar of clicks']) {
        assert.ok(!menu.textContent.includes(gone), `"${gone}" is not in the ⋯ menu`);
      }
      assert.equal(menu.querySelector('[data-testid="player-add-last"]'), null);
      assert.equal(f.calls.length, 0, 'opening ⋯ reads no set lists (the picker does)');
      assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, speed, capo, count-in, add to set list, song info, send feedback');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('QA S8: moreMenuLabel lists what the ⋯ menu holds, in menu order', async () => {
  const { moreMenuLabel: L } = await import(graph.url('components/play/PlayerScreen.tsx'));
  assert.equal(L({ hasChords: false, speed: false }), 'More: count-in, add to set list, song info, send feedback');
  assert.equal(L({ hasChords: true, speed: true }), 'More: all chords, speed, capo, count-in, add to set list, song info, send feedback');
  assert.equal(L({ hasChords: true, speed: false }), 'More: all chords, capo, count-in, add to set list, song info, send feedback');
  assert.equal(L({ hasChords: false, speed: true }), 'More: speed, count-in, add to set list, song info, send feedback');
});

test('#487: ⋯ → Send feedback is the beta feedback mailto (same as /account), last in the menu, and the ⋯ name says so', async () => {
  const { FEEDBACK_URL } = await import(graph.url('components/landing/legal.ts'));
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop })));
    assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, speed, capo, count-in, add to set list, song info, send feedback');
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    const link = dom.find('#player-menu [data-testid="menu-send-feedback"]');
    assert.ok(link, 'the menu offers Send feedback');
    assert.equal(link.tagName, 'A');
    assert.equal(link.textContent, 'Send feedback');
    assert.equal(link.getAttribute('href'), FEEDBACK_URL);
    assert.match(link.getAttribute('href'), /^mailto:[^?]+\?subject=stem-loops%20beta%20feedback$/);
    const menu = dom.find('#player-menu');
    assert.equal(menu.lastElementChild, link, 'Send feedback is the last menu item (menu order = label order)');
    assert.match(link.className, /menuItem/);
    // Closing the menu would step back in history and could cancel the link (lib/ui/back-to-close.ts).
    await dom.act(() => link.click());
    assert.ok(dom.find('#player-menu'), 'choosing it leaves the menu open');
    await dom.unmountAll();
  });
  // Server render and the no-chords menu name end with it too.
  assert.match(ssr({ sections: [] }), /aria-label="More: count-in, add to set list, song info, send feedback"/);
});

test('D6: chords are Simple by default; All chords sheet → Chords: Simple / Detailed switches both chord views and is remembered', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const open = async () => {
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'See all chords').click());
      assert.ok(dom.find('[data-testid="chart-sheet"] [data-testid="chord-mode-simple"]'), 'the toggle is in the All chords sheet');
    };
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-view="stage"]').dataset.simplify, 'true', 'Simple by default');
    await open();
    const simple = dom.find('[data-testid="chord-mode-simple"]');
    const detailed = dom.find('[data-testid="chord-mode-detailed"]');
    assert.equal(simple.getAttribute('aria-pressed'), 'true');
    assert.equal(detailed.getAttribute('aria-pressed'), 'false');
    assert.equal(simple.closest('[role="group"]').getAttribute('aria-labelledby'), 'player-chord-mode');
    await dom.act(() => detailed.click());
    assert.equal(dom.find('[data-view="stage"]').dataset.simplify, 'false');
    assert.equal(dom.find('[data-testid="chord-mode-detailed"]').getAttribute('aria-pressed'), 'true');
    assert.equal(dom.window.localStorage.getItem('sl.play.chordMode.v1'), 'detailed');
    await dom.unmountAll();
    // A new visit reads the choice back.
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-view="stage"]').dataset.simplify, 'false', 'remembered');
    await dom.unmountAll();
    // A broken localStorage is the default, never an error.
    dom.window.localStorage.setItem('sl.play.chordMode.v1', 'garbage');
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-view="stage"]').dataset.simplify, 'true');
    await dom.unmountAll();
  });
  const css = read('src/components/play/Player.module.css');
  const seg = css.match(/\n\.segment\s*\{([^}]*)\}/)[1];
  assert.match(seg, /min-height:\s*var\(--touch-min, 44px\);/);
  assert.match(seg, /border-radius:\s*22px;/);
  const on = css.match(/\.segment\[aria-pressed='true'\]\s*\{([^}]*)\}/)[1];
  assert.match(on, /background:\s*var\(--bg-selected\);/);
  assert.match(on, /border-color:\s*var\(--text-primary\);/);
  assert.doesNotMatch(on, /accent|chord-now/);
});

test('J4: the stage knows when audio is playing (cells are never interactive under a strumming hand)', () => {
  assert.match(ssr({ snapshot: snap({ status: 'playing' }) }), /data-view="stage"[^>]*data-playing="true"/);
  assert.match(ssr(), /data-view="stage"[^>]*data-playing="false"/);
});

// ═══ Set lists (#322; Phase B, B2) ══════════════════════════════════════════
// The ⋯ menu's "Add to <last-used list>" / "Add to set list…", and with ?set=<id> the
// "Next song ›" row and "Back to <set name>". fetch is stubbed per test and restored.

function stubFetch(handler) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = handler(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { if (had) globalThis.fetch = real; else delete globalThis.fetch; } };
}
const LIST_ID = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const DEMO_LIST = (items) => ({ list: { id: 'demo', name: 'Demo set', is_demo: true, items } });
const item = (i, state, job) => ({ item_id: `i${i}`, position: i, source: 'demo', title: `Song ${i}`, state, job_id: job });

test('B2 + D6: the ⋯ menu has ONE "Add to set list…"; its sheet offers "Add to <last-used list>" first (one tap adds, closes)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    dom.window.document.cookie = 'sb-test-auth-token=x'; // signed in: QA-04 (#555) reads set lists only with a session cookie
    const f = stubFetch((url, init) =>
      url.startsWith('/api/set-lists?job=') ? [200, { lists: [{ id: LIST_ID, name: 'JAMS', song_count: 2, updated_at: '2026-11-22T00:00:00Z', has_job: false }] }]
        : init.method === 'POST' ? [201, { item_id: 'x', added: true }] : [404, {}]);
    try {
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act();
      const labels = [...dom.findAll('#player-menu button')].map((b) => b.textContent);
      assert.ok(!labels.includes('Add to JAMS'), labels.join(' | '));
      assert.deepEqual(labels.filter((l) => /set list/i.test(l)), ['Add to set list…'], labels.join(' | '));
      await dom.act(() => dom.find('[data-testid="player-add-to-set"]').click());
      await dom.act();
      assert.equal(dom.find('#player-menu'), null, 'the menu closed');
      assert.equal(f.calls[0].url, '/api/set-lists?job=job-1');
      const quick = dom.find('[data-testid="player-add-last"]');
      assert.equal(quick.textContent, 'Add to JAMS');
      const sheetButtons = [...quick.parentElement.querySelectorAll('button, input, label')];
      assert.equal(sheetButtons[0], quick, 'the quick add is the first thing in the sheet');
      await dom.act(() => quick.click());
      await dom.act();
      const post = f.calls.find((c) => c.method === 'POST');
      assert.deepEqual([post.url, post.body], [`/api/set-lists/${LIST_ID}/songs`, { job_id: 'job-1' }]);
      assert.equal(dom.find('[data-testid="add-set-row"]'), null, 'the sheet closed');
      assert.equal(dom.find('[data-testid="set-toast"]').textContent, 'Added to JAMS.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('D6: the sheet\'s quick add: a failure says so, keeps the sheet open and re-reads the lists; a second tap while saving sends nothing', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    dom.window.document.cookie = 'sb-test-auth-token=x';
    const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
    const real = globalThis.fetch;
    const calls = [];
    let release = null;
    let postStatus = 500;
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'POST') {
        if (postStatus === 'hold') await new Promise((r) => { release = r; });
        const st = postStatus === 'hold' ? 201 : postStatus;
        return { ok: st < 300, status: st, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ lists: [{ id: LIST_ID, name: 'JAMS', song_count: 2, updated_at: 'x', has_job: false }] }) };
    };
    try {
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act(() => dom.find('[data-testid="player-add-to-set"]').click());
      await dom.act();
      const gets = () => calls.filter((c) => c.startsWith('GET')).length;
      const before = gets();
      await dom.act(() => dom.find('[data-testid="player-add-last"]').click());
      await dom.act();
      assert.equal(dom.find('[data-testid="set-toast"]').textContent, 'Could not add to JAMS. Try again.');
      assert.ok(dom.find('[data-testid="player-add-last"]'), 'a failure keeps the sheet open');
      assert.equal(gets(), before + 1, 'and re-reads the lists');
      postStatus = 'hold';
      await dom.act(() => dom.find('[data-testid="player-add-last"]').click());
      assert.equal(dom.find('[data-testid="player-add-last"]').getAttribute('aria-disabled'), 'true', 'saving');
      await dom.act(() => dom.find('[data-testid="player-add-last"]').click());
      assert.equal(calls.filter((c) => c.startsWith('POST')).length, 2, 'the tap while saving sent nothing');
      await dom.act(() => release());
      await dom.act();
      assert.equal(dom.find('[data-testid="add-set-row"]'), null, 'success closes the sheet');
    } finally {
      if (had) globalThis.fetch = real; else delete globalThis.fetch;
      await dom.unmountAll();
    }
  });
});

test('B2: "Add to set list…" opens a checklist (ticked where the song already is); signed out it says to sign in', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    dom.window.document.cookie = 'sb-test-auth-token=x'; // signed in: QA-04 (#555) reads set lists only with a session cookie
    let signedIn = true;
    const f = stubFetch((url) => (!signedIn ? [401, {}] : url.startsWith('/api/set-lists?job=')
      ? [200, { lists: [{ id: LIST_ID, name: 'JAMS', song_count: 1, updated_at: 'x', has_job: true }, { id: 'b', name: 'Gig', song_count: 0, updated_at: 'x', has_job: false }] }]
      : [200, {}]));
    try {
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act();
      await dom.act(() => dom.find('[data-testid="player-add-to-set"]').click());
      await dom.act();
      const rows = dom.findAll('[data-testid="add-set-row"]');
      assert.deepEqual([...rows].map((r) => [r.textContent, r.querySelector('input').checked]), [['JAMS', true], ['Gig', false]]);
      assert.equal(dom.find('#add-set-new').value, 'Set list 1');
      assert.equal(dom.find('[data-testid="player-add-last"]'), null, 'D6: no quick add when the song is already in the last list (its row is ticked)');
      await dom.unmountAll();
      signedIn = false;
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act();
      assert.equal(dom.find('[data-testid="player-add-last"]'), null);
      await dom.act(() => dom.find('[data-testid="player-add-to-set"]').click());
      await dom.act();
      assert.match(dom.find('[data-testid="add-set-sign-in"]').textContent, /Sign in/);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('B2: without ?set= there is no set row and the back link is the library', async () => {
  const h = decode(ssr());
  assert.doesNotMatch(h, /set-next/);
  await withDom(async (dom) => {
    setMedia(false);
    const f = stubFetch(() => [500, {}]);
    try {
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      await dom.act();
      assert.equal(dom.find('[data-testid="set-next-row"]'), null);
      assert.equal(f.calls.length, 0, 'nothing fetched for a set');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('B2: ?set=demo -> "Next song ›" (1 tap) to the next PLAYABLE song, skipping an unavailable one with a one-line notice; back goes to the set', async () => {
  await withDom(
    async (dom) => {
      setMedia(false);
      const f = stubFetch((url) => (url === '/api/set-lists/demo'
        ? [200, DEMO_LIST([item(0, 'ready', 'job-0'), item(1, 'ready', 'job-1'), item(2, 'unavailable', null), item(3, 'ready', 'job-3')])]
        : [404, {}]));
      try {
        await dom.mount(React.createElement(Player.PlayerView, viewProps()));
        await dom.act();
        await dom.act();
        const next = dom.find('[data-testid="set-next"]');
        assert.ok(next, 'Next song is shown');
        assert.equal(next.textContent, 'Next song ›');
        assert.equal(next.getAttribute('href'), '/jobs/job-3?set=demo');
        assert.equal(next.getAttribute('aria-label'), 'Next song: Song 3');
        assert.equal(dom.find('[data-testid="set-next-text"]').textContent, 'Skipped 1 song that can’t play now.');
        const back = dom.find('header a');
        assert.equal(back.getAttribute('href'), '/sets/demo');
        assert.equal(back.getAttribute('aria-label'), 'Back to Demo set');
        assert.equal(f.calls.filter((c) => c.url === '/api/set-lists/demo').length, 1);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    },
    { url: 'http://localhost:3000/jobs/job-1?set=demo' },
  );
});

test('B2: the next song has chords and no audio: the row says so and opens its chords inside the set; a skipped song is still named', async () => {
  const chart = { ...item(2, 'expired', null), chart: true };
  for (const [items, text] of [
    [[item(1, 'ready', 'job-1'), chart], 'Next: Song 2 (chords only)'],
    [[item(1, 'ready', 'job-1'), item(0, 'expired', null), chart], 'Skipped 1 song that can’t play now. Next: Song 2 (chords only)'],
  ]) {
    await withDom(
      async (dom) => {
        setMedia(false);
        const f = stubFetch(() => [200, { list: { id: LIST_ID, name: 'JAMS', is_demo: false, from_share: true, items } }]);
        try {
          await dom.mount(React.createElement(Player.PlayerView, viewProps()));
          await dom.act();
          await dom.act();
          const next = dom.find('[data-testid="set-next"]');
          assert.equal(next.getAttribute('href'), `/sets/${LIST_ID}?song=${chart.item_id}`);
          assert.equal(next.getAttribute('aria-label'), 'Next song: Song 2 (chords only)');
          assert.equal(dom.find('[data-testid="set-next-text"]').textContent, text);
        } finally {
          f.restore();
          await dom.unmountAll();
        }
      },
      { url: `http://localhost:3000/jobs/job-1?set=${LIST_ID}` },
    );
  }
});

test('B2: at the last playable song there is no Next (it never runs past the end or wraps)', async () => {
  await withDom(
    async (dom) => {
      setMedia(false);
      const f = stubFetch(() => [200, { list: { id: LIST_ID, name: 'JAMS', is_demo: false, items: [item(0, 'ready', 'job-0'), item(1, 'ready', 'job-1'), item(2, 'expired', null)] } }]);
      try {
        await dom.mount(React.createElement(Player.PlayerView, viewProps()));
        await dom.act();
        await dom.act();
        assert.equal(dom.find('[data-testid="set-next"]'), null);
        assert.equal(dom.find('[data-testid="set-next-text"]').textContent, 'Skipped 1 song that can’t play now.');
        assert.equal(f.calls[0].url, `/api/set-lists/${LIST_ID}`);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    },
    { url: `http://localhost:3000/jobs/job-1?set=${LIST_ID}` },
  );
});

test('B2: "Next song ›" is a >= 44px pill, neutral (the Play button stays the one lime fill)', () => {
  const css = read('src/components/setlists/SetLists.module.css');
  const btn = css.match(/\n\.nextBtn\s*\{([^}]*)\}/)[1];
  assert.match(btn, /min-height:\s*var\(--touch-min\);/);
  assert.match(btn, /border-radius:\s*22px;/);
  assert.match(css.match(/\n\.nextText\s*\{([^}]*)\}/)[1], /margin:\s*0;/, 'two lines of text still fit the 44px row');
  assert.doesNotMatch(css, /--accent|#a3e635|chord-now/i);
  const row = css.match(/\n\.nextRow\s*\{([^}]*)\}/)[1];
  assert.match(row, /flex-shrink:\s*0;/, 'the header row never squeezes the stage into a scroll');
});

// ── 27C PR-3 (review I3): the pills say what a tap does, once a session ─────
const PILL_HINT_KEY = 'sl.play.pillHintSeen.v1';
const clearPillHint = () => { try { globalThis.sessionStorage?.removeItem(PILL_HINT_KEY); } catch { /* none */ } };

test('PR-3 (DOM): "Tap a part: quieter, then mute · hold to solo" shows under the pills until the first tap, then stays gone for the session', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    clearPillHint();
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const hint = () => dom.find('[data-testid="part-pills-hint"]');
    assert.equal(dom.find('[data-testid="transport-loop-text"]').textContent, '', 'the readout line under the pills is free');
    assert.ok(hint(), 'first visit: the hint shows');
    assert.equal(hint().textContent, 'Tap a part: quieter, then mute \u00b7 hold to solo');
    assert.equal(hint().getAttribute('aria-hidden'), 'true', 'the legend already says it to assistive tech');
    assert.ok(hint().closest('[data-testid="part-pills"]'), 'it belongs to the pills row');
    const html = dom.find('[data-testid="part-pills"]').innerHTML;
    assert.ok(html.indexOf('data-stem="other"') < html.indexOf('data-testid="part-pills-hint"'), 'after the pills, not between them');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), null, 'nothing written before a tap');

    // A real finger or mouse tap (click detail 1), not el.click() (detail 0, the keyboard path).
    await pointerTap(dom, dom.find('[data-testid="part-pills"] button[data-stem="guitar"]'));
    assert.deepEqual(calls, [['gain', 'guitar', 0.3]], 'the tap still does its job');
    assert.equal(hint(), null, 'gone after the first tap');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), '1', 'remembered for the session');

    // A fresh screen in the same session: no hint, not even for a frame.
    await dom.unmountAll();
    await dom.mount(React.createElement(MixEcho, { calls: [] }));
    assert.equal(hint(), null, 'remembered across screens in this session');
    await dom.unmountAll();

    // Enter / Space on a pill (click detail 0) is a first tap too.
    clearPillHint();
    const kcalls = [];
    await dom.mount(React.createElement(MixEcho, { calls: kcalls }));
    assert.ok(hint(), 'a new session: the hint is back');
    await dom.act(() => dom.find('[data-testid="part-pills"] button[data-stem="bass"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 })));
    assert.deepEqual(kcalls.at(-1), ['gain', 'bass', 0.3], 'the tap does its job (the mix memory may replay Guitar 30% on mount first)');
    assert.equal(hint(), null, 'a keyboard activation clears it');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), '1');
    await dom.unmountAll();
  });
});

test('PR-3 (DOM): a hold-to-solo is not the first tap: its swallowed release click leaves the hint up and writes nothing', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    clearPillHint();
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    const gtr = () => dom.find('[data-testid="part-pills"] button[data-stem="guitar"]');
    const hint = () => dom.find('[data-testid="part-pills-hint"]');
    assert.ok(hint());
    calls.length = 0; // only what the gestures below do
    await dom.pointer('pointerdown', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await dom.advance(550); // PILL_LONG_PRESS_MS is 500
    await dom.pointer('pointerup', gtr(), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await pointerTap(dom, gtr());
    assert.deepEqual(calls, [['solo', 'guitar', true]], 'the hold soloed; its release click was swallowed');
    // The hint teaches the TAP (quieter, then mute); a hold has not shown that yet.
    assert.ok(hint(), 'the hint still shows after a hold');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), null, 'nothing remembered for a hold');
    // The next real tap (it ends the solo) is the first tap.
    await dom.advance(800);
    await pointerTap(dom, gtr());
    assert.deepEqual(calls.at(-1), ['solo', 'guitar', false]);
    assert.equal(hint(), null);
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), '1');
    await dom.unmountAll();
  });
});

test('PR-3 (DOM): no hint when no part can be tapped (every stem missing)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    clearPillHint();
    await dom.mount(React.createElement(MixEcho, { calls: [], unavailable: [...STEMS] }));
    const pills = dom.find('[data-testid="part-pills"]');
    assert.ok(pills, 'the pills row is there (all "n/a")');
    assert.equal(pills.querySelectorAll('button[aria-disabled="true"]').length, pills.querySelectorAll('button').length);
    assert.ok(pills.querySelectorAll('button').length >= 5);
    assert.equal(dom.find('[data-testid="part-pills-hint"]'), null, 'a hint about tapping parts that cannot be tapped would be untrue');
    await dom.unmountAll();
  });
});

test('PR-3 (DOM): a tap on a missing stem ("n/a", disabled) does nothing and does not count as the first tap', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    clearPillHint();
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls, unavailable: ['keys'] }));
    const keys = dom.find('[data-testid="part-pills"] button[data-stem="keys"]');
    assert.equal(keys.textContent, 'Keys n/a', 'the existing missing-stem wording, never "0%" or "muted"');
    assert.doesNotMatch(keys.textContent, /0%|muted/);
    assert.equal(keys.getAttribute('aria-disabled'), 'true');
    assert.equal(keys.getAttribute('aria-pressed'), 'false');
    assert.equal(keys.getAttribute('aria-label'), 'Keys, not available');
    await dom.act(() => keys.click());
    await dom.keydown('Enter', { target: keys });
    await dom.keydown('s', { target: keys });
    assert.deepEqual(calls, [], 'no gain, mute or solo for a stem that is not in the song');
    assert.equal(keys.textContent, 'Keys n/a');
    assert.ok(dom.find('[data-testid="part-pills-hint"]'), 'the hint is still there: nothing was learned');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), null);
    await dom.unmountAll();
  });
});

test('PR-3 (DOM): the hint steps aside while the readout line under the pills has text (a loop), and never shows on a revisit', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    clearPillHint();
    await dom.mount(React.createElement(EngineEcho, { calls: [] }));
    const hint = () => dom.find('[data-testid="part-pills-hint"]');
    const readout = () => dom.find('[data-testid="transport-loop-text"]').textContent;
    assert.ok(hint());
    // The section hint stays on the strip's top edge (addendum B5), never inside the pills.
    assert.equal(dom.find('[data-testid="section-first-hint"]').closest('[data-testid="part-pills"]'), null);
    // The Loop button loops the section under the playhead: the line now reads "Looping …".
    await dom.act(() => dom.find('[data-testid="transport-loop"]').click());
    assert.match(readout(), /^Looping /);
    assert.equal(dom.find('[data-testid="transport-loop"]').getAttribute('aria-pressed'), 'true');
    assert.equal(hint(), null, 'never drawn over "Looping …"');
    await dom.act(() => dom.find('[data-testid="transport-loop"]').click());
    assert.equal(dom.find('[data-testid="transport-loop"]').getAttribute('aria-pressed'), 'false');
    assert.equal(readout(), 'Loop off');
    assert.equal(hint(), null, 'nor over "Loop off"');
    await dom.unmountAll();
  });
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage.setItem(PILL_HINT_KEY, '1');
    await dom.mount(React.createElement(MixEcho, { calls: [] }));
    assert.equal(dom.find('[data-testid="part-pills-hint"]'), null, 'already tapped this session');
    await dom.unmountAll();
    clearPillHint();
  });
});

// 27C N3 (Jon 2026-12-13): a tap while the hint is NOT drawn still counts as the
// first tap. In landscape the CSS hides it (real Chromium: web-browser-gate
// part-pills-hint-landscape.test.mjs); here the same path is driven with the
// hint stepped aside for the loop readout (hintRoom false), so nothing is drawn.
test('N3 (DOM): a pill tap while the hint is not drawn marks it seen; the next screen shows no hint', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    clearPillHint();
    const ops = [];
    // EngineEcho's stems sit at 80% (a fader level), so the tap is the "lowered -> muted" step.
    await dom.mount(React.createElement(EngineEcho, { calls: [], onGain: (s, g) => ops.push(['gain', s, g]), onMute: (s, m) => ops.push(['mute', s, m]) }));
    const hint = () => dom.find('[data-testid="part-pills-hint"]');
    assert.ok(hint(), 'a fresh session: the hint is drawn');
    await dom.act(() => dom.find('[data-testid="transport-loop"]').click());
    assert.match(dom.find('[data-testid="transport-loop-text"]').textContent, /^Looping /);
    assert.equal(hint(), null, 'not drawn while the readout has text');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), null, 'a Loop tap is not a pill tap');
    await pointerTap(dom, dom.find('[data-testid="part-pills"] button[data-stem="guitar"]'));
    assert.deepEqual(ops, [['mute', 'guitar', true]], 'the tap still does its usual job (the 100% -> 30% first step is pinned in the real-Chromium gate)');
    assert.equal(globalThis.sessionStorage.getItem(PILL_HINT_KEY), '1', 'the tap is remembered although the hint was not drawn');
    await dom.unmountAll();
    // The next screen in this session (a rotation that remounts, a revisit): no hint.
    await dom.mount(React.createElement(MixEcho, { calls: [] }));
    assert.equal(dom.find('[data-testid="transport-loop-text"]').textContent, '', 'the readout line is free again');
    assert.equal(hint(), null, 'the hint does not come back');
    await dom.unmountAll();
    clearPillHint();
  });
});

test('N3 (DOM): a sessionStorage that throws never crashes a pill tap; the hint goes for this screen', async () => {
  // blocked: the sessionStorage getter throws; full: setItem throws (quota);
  // readThrows: the getter works but getItem throws (R1 B1: pins
  // readPillHintSeen's own try/catch, which sessionStore() does not cover).
  for (const mode of ['blocked', 'full', 'readThrows']) {
    await withDom(async (dom) => {
      setMedia(false);
      clearPillHint();
      const real = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
      const boom = () => { throw new Error(`storage ${mode}`); };
      const full = { getItem: () => null, setItem: boom, removeItem: boom, clear: boom, key: () => null, length: 0 };
      const readThrows = { getItem: boom, setItem: () => {}, removeItem: boom, clear: boom, key: () => null, length: 0 };
      const store = { full, readThrows };
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, enumerable: true, get: () => (mode === 'blocked' ? boom() : store[mode]) });
      try {
        const calls = [];
        await dom.mount(React.createElement(MixEcho, { calls }));
        const hint = () => dom.find('[data-testid="part-pills-hint"]');
        assert.ok(hint(), `${mode}: unreadable storage counts as not seen (the hint shows)`);
        calls.length = 0;
        await pointerTap(dom, dom.find('[data-testid="part-pills"] button[data-stem="guitar"]'));
        assert.deepEqual(calls, [['gain', 'guitar', 0.3]], `${mode}: the tap still does its job`);
        assert.equal(hint(), null, `${mode}: gone for this screen`);
        await dom.unmountAll();
      } finally {
        Object.defineProperty(globalThis, 'sessionStorage', real);
      }
    });
  }
});

test('PR-3: the hint is not in the server-rendered first paint (no flash before sessionStorage is read)', () => {
  assert.doesNotMatch(ssr(), /part-pills-hint/);
});
