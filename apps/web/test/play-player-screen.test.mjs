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
        return createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view), 'data-position': String(props.positionSec), 'data-simplify': String(props.simplify), 'data-transpose': String(props.transpose), 'data-key': String(props.musicalKey), 'data-playing': String(props.playing), 'data-held': String(!props.beatGrid && !props.sections?.length) });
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
/** The mixer's order: the parts a player may pick first, Other last. */
const MIX = ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other'];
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
  assert.match(h, /<h1[^>]*data-testid="player-title"[^>]*><button[^>]*>Lucky Ticket<\/button><\/h1>/);
  assert.match(h, /<span class="facts" data-testid="player-facts"><span class="sr">Detected: <\/span>102 BPM · B♭ major<\/span>/);
  assert.match(h, /<a class="back" href="\/history" aria-label="Back to song library">/);
  // QA S8: the server render has not heard from the overlay yet (no chords), and no onSpeed here.
  // D6: Rename parts is in Song info now, so the 4-part fixture does not name it on ⋯.
  assert.match(h, /<button[^>]*aria-label="More: count-in, add to set list, song info, send feedback"[^>]*aria-expanded="false"/);
  // The artist comes before the facts (a computer; a phone leaves it to Song info), with a drawn dot between.
  assert.match(decode(ssr({ artist: 'The Royal Sundowners' })), /<span class="artist">The Royal Sundowners<\/span><span class="facts" data-testid="player-facts"><span class="sr">Detected: <\/span>102 BPM · B♭ major<\/span>/);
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

test('27C PR-2 header: the title h1 comes FIRST, then the one meta line "<artist> · <BPM> BPM · <key>"', () => {
  const h = decode(ssr({ artist: 'The Royal Sundowners' }));
  const titleAt = h.search(/<h1[^>]*data-testid="player-title"/);
  const metaAt = h.search(/data-testid="player-meta"/);
  const factsAt = h.search(/data-testid="player-facts"/);
  assert.ok(titleAt >= 0 && metaAt >= 0 && factsAt >= 0, JSON.stringify({ titleAt, metaAt, factsAt }));
  assert.ok(titleAt < metaAt && metaAt < factsAt, `title ${titleAt} must precede the meta line ${metaAt} (facts ${factsAt})`);
  // The meta line is a SIBLING after the h1, never inside it.
  assert.match(h, /<h1[^>]*><button[^>]*>Lucky Ticket<\/button><\/h1><span class="sub" data-testid="player-meta"><span class="artist">The Royal Sundowners<\/span><span class="facts" data-testid="player-facts"><span class="sr">Detected: <\/span>102 BPM · B♭ major<\/span><\/span>/);
  // A title that carries its artist ("Artist - Song (Official Video)"): the song is the h1, the artist the small line;
  // the whole title stays one hover, or one tap on Song info, away.
  assert.match(decode(ssr({ title: 'Loretta Lynn - Fist City (Official Video)' })), /<h1[^>]*title="Loretta Lynn - Fist City \(Official Video\)"><button[^>]*>Fist City<\/button><\/h1><span class="sub" data-testid="player-meta"><span class="artist">Loretta Lynn<\/span>/);
  // Text format unchanged: "<BPM> BPM · <key>".
  assert.match(h, />102 BPM · B♭ major<\/span>/);
});

test('27C PR-2 header: a long title is one line cut with an ellipsis at every width (R6, Jon 12-13), and the h1 names it in full (title attribute + text)', () => {
  const long = 'A Very Long Song Title That Will Never Fit On A 320 Pixel Phone Header';
  const h = decode(ssr({ title: long }));
  // QA F1 (12-24): the text sits in a button that opens Song info; the h1 and its title stay.
  assert.match(h, new RegExp(`<h1 class="title" data-testid="player-title" title="${long}"><button type="button" class="titleButton" aria-haspopup="dialog" aria-describedby="player-title-hint" data-testid="player-title-open">${long}</button></h1>`));
  assert.match(decode(ssr()), /<h1 class="title" data-testid="player-title" title="Lucky Ticket"><button type="button" class="titleButton" aria-haspopup="dialog" aria-describedby="player-title-hint" data-testid="player-title-open">Lucky Ticket<\/button><\/h1>/);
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

test('27C PR-2 header CSS: the title is larger and heavier than BPM · key (which stays 20px and white on a phone, B3)', () => {
  const css = read('src/components/play/Player.module.css');
  const title = cssBlock(css, '.title');
  const sub = cssBlock(css, '.sub');
  const facts = cssBlock(css, '.facts');
  // Addendum v2.4 B3: BPM and key 20px, white (readable from a music stand at 70 cm). Never smaller on a phone.
  assert.equal(px(sub), 20, `BPM · key ${px(sub)}px`);
  assert.match(sub, /color:\s*var\(--text-primary\);/);
  assert.match(facts, /font-variant-numeric:\s*tabular-nums;/);
  assert.doesNotMatch(facts, /font-size|color|font-weight/, 'BPM · key are the line, not a size of their own');
  // The hierarchy comes from the TITLE.
  assert.ok(px(title) > px(sub), `phone title ${px(title)} vs line ${px(sub)}`);
  assert.equal(weight(title), 700);
  assert.equal(weight(sub), 500, `BPM · key weight ${weight(sub)}`);
  // One line, never cut: BPM · key neither grow nor shrink; the artist gives way first (ellipsis).
  assert.match(sub, /white-space:\s*nowrap;/);
  assert.match(facts, /flex:\s*0 0 auto;/);
  const oneLine = css.match(/\n\.artist \{([^}]*)\}/)?.[1] ?? '';
  for (const re of [/flex:\s*0 1 auto;/, /min-width:\s*0;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/]) assert.match(oneLine, re);
  // A phone leaves the artist out (it is in Song info); a computer shows it with a drawn, silent dot.
  assert.match(css, /@media \(max-width: 1023px\), \(max-height: 499px\) \{ \.artist \{ display: none; \} \}/);
  const dot = css.match(/\.artist \+ \.facts::before \{([^}]*)\}/)?.[1] ?? '';
  assert.match(dot, /content:\s*'\\00b7';/, 'the plain content fallback (Safari < 17.4, Firefox < 128 drop the alt-text form)');
  assert.match(dot, /content:\s*'\\00b7'\s*\/\s*'';/, 'the dot has empty alt text: not read aloud');
  assert.match(title, /color:\s*var\(--text-primary\);/);
  assert.match(title, /line-height:\s*26px;/);
  for (const b of [title, sub, facts]) assert.doesNotMatch(b, /accent|chord-now|#f59e0b|text-subtle/i);
  assert.doesNotMatch(sub + facts, /background|border/, 'no chip');
  assert.match(cssBlock(css, '.capoBadge'), /flex:\s*0 0 auto;/, 'the capo badge is never cut either');
  // Desktop (>= 1024): the same order of size; the line is quiet there.
  const desk = css.slice(css.indexOf('@media (min-width: 1024px) and (min-height: 500px) {\n  .head,'));
  const dTitle = cssBlock(desk, '.title') ?? desk.match(/\n  \.title \{([^}]*)\}/)[1];
  const dSub = desk.match(/\n  \.sub \{([^}]*)\}/)[1];
  assert.equal(px(dTitle), 24, `desktop title ${px(dTitle)}px`);
  assert.equal(px(dSub), 16, `desktop line ${px(dSub)}px`);
  assert.equal(weight(dTitle), 700);
  // Back and ⋯ stay 44x44.
  for (const sel of ['.back', '.more']) {
    const b = cssBlock(css, sel);
    assert.match(b, /width:\s*44px;/);
    assert.match(b, /height:\s*44px;/);
  }
});

test('27C PR-2 (R01 I7): the "Loading the parts…" notice is neutral, never amber', () => {
  const h = ssr({ phase: { kind: 'loading' }, snapshot: snap({ status: 'loading' }) });
  assert.match(h, /<div class="loading" data-testid="player-notice"><p class="noticeText" role="status" data-testid="player-loading"[^>]*>Loading the parts…<\/p>/);
  const css = read('src/components/play/Player.module.css');
  const notice = cssBlock(css, '.notice');
  const shared = cssBlock(css, '.notice,\n.error');
  assert.ok(notice && shared, 'the .notice blocks are where this test expects them');
  const loading = cssBlock(css, '.loading');
  for (const b of [notice, shared, loading, css.match(/\n\.noticeText \{([^}]*)\}/)[1]]) {
    assert.doesNotMatch(b, /chord-now|#f59e0b|245,\s*158|accent|status-expiry/i);
  }
  assert.match(notice, /border:\s*1px solid var\(--border-default\);/);
});

// 27C PR-2 (Jon 12-12, via 27A on #414): while the stems load, a song whose chords are on the
// stage says "Chords ready · loading audio…" in the same notice slot (role=status, the neutral
// .notice class); a song with no chords keeps "Loading the parts…". Mounted, so the overlay
// stub's onHasChords effect runs (SSR has no effects: it shows the no-chords text, above).
test('27C PR-2: loading + chords -> "Chords ready · loading audio…" in the neutral status slot; no chords -> "Loading the parts…"; no count without numbers', async () => {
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
  assert.equal(withChords.barClass, 'loading', 'the neutral loading line, never the error bar');
  assert.doesNotMatch(withChords.html, /\(\d+ of \d+\)|undefined|null|NaN/, 'no stem count until the phase carries both numbers');
  assert.doesNotMatch(withChords.html, /chord-now|#f59e0b|accent|style=/i, 'no amber, no lime, no inline colour');
  const noChords = await loadingNotice(true);
  assert.equal(noChords.text, 'Loading the parts…', 'without chords: today\'s notice');
  assert.equal(noChords.role, 'status');
  assert.equal(noChords.barClass, 'loading');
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
        assert.doesNotMatch(bar.textContent, /Chords ready|Loading the parts/, `${tag}: no loading words`);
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
test('27C PR-2 R6: the stem count is only for screen readers, OUTSIDE the role=status node, as a non-live progressbar (loaded of total); the live text is only the words', async () => {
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
  assert.equal(withChords.count.text, '', 'no counter on screen: only the value, for screen readers');
  assert.equal(withChords.barText, 'Chords ready · loading audio…', 'one line of words');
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
  assert.equal(withChords.barClass, 'loading');
  const noChords = await mountLoading({ kind: 'loading', loaded: 0, total: 6 }, true);
  assert.equal(noChords.live, 'Loading the parts…');
  assert.equal(noChords.barText, 'Loading the parts…');
  assert.deepEqual([noChords.count?.min, noChords.count?.now, noChords.count?.max], ['0', '0', '6']);
  assert.equal(noChords.count?.inLive, false);
  const five = await mountLoading({ kind: 'loading', loaded: 5, total: 6 });
  assert.deepEqual([five.barText, five.count?.now, five.count?.max], ['Chords ready · loading audio…', '5', '6'], 'valuenow follows loaded');
  // R7 (Fable R6 A15): valuemax follows the real total from the manifest (27A #920), never a fixed 6.
  for (const [loaded, total] of [[0, 4], [2, 4], [4, 4], [1, 3], [7, 9]]) {
    const r = await mountLoading({ kind: 'loading', loaded, total });
    assert.ok(r.count, `${loaded}/${total}: the count is rendered`);
    assert.deepEqual([r.count.min, r.count.now, r.count.max], ['0', String(loaded), String(total)], `${loaded}/${total}: valuemin 0, valuenow loaded, valuemax total`);
    assert.equal(r.count.text, '');
    assert.equal(r.count.valuetext, `${loaded} of ${total}`);
  }
  // Nonsense or missing counts: no count node at all (and nothing leaks into the bar).
  for (const phase of [{ kind: 'loading' }, { kind: 'loading', loaded: 0, total: 0 }, { kind: 'loading', loaded: 3, total: 6.5 }, { kind: 'loading', loaded: 7, total: 6 }, { kind: 'loading', loaded: 3 }]) {
    const r = await mountLoading(phase);
    assert.equal(r.count, null, JSON.stringify(phase));
    assert.equal(r.barText, 'Chords ready · loading audio…', JSON.stringify(phase));
  }
  // The count's CSS: out of sight, still in the accessibility tree; no colour of its own.
  const nc = cssBlock(read('src/components/play/Player.module.css'), '.noticeCount');
  assert.ok(nc, '.noticeCount rule present');
  assert.match(nc, /clip-path:\s*inset\(50%\);/);
  assert.doesNotMatch(nc, /display:\s*none|visibility/);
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
  assert.match(page, /<JobView id=\{params\.id\} signedIn signInHref=\{signInHref\} \/>/);
});

test('P1.1: the notice bar sits at the top of the stage; error > degraded > loading; errors are alerts', () => {
  const err = ssr({ phase: { kind: 'load-error', message: 'Boom.', retryable: true }, onRetry: noop });
  assert.match(err, /data-testid="player-notice"><p class="noticeText" role="alert" data-testid="player-banner" id="player-notice-text">Boom\.<\/p><button[^>]*data-testid="player-retry"/);
  assert.ok(err.indexOf('player-notice') < err.indexOf('data-view="stage"'));
  const deg = ssr({ snapshot: snap({ degraded: { missing: ['other'] } }) });
  assert.match(deg, /role="status" data-testid="player-degraded" id="player-notice-text">Other is not available/);
  assert.match(ssr({ phase: { kind: 'loading' }, snapshot: snap({ status: 'loading' }) }), /role="status" data-testid="player-loading" id="player-notice-text">Loading the parts/);
  assert.doesNotMatch(ssr(), /player-notice/, 'nothing to say, no bar');
});

// #951 (28C PR-18): the missing-stem notice's second sentence is wrapped so short portrait
// phones can hide it visually (Player.module.css .noticeMore); the text is unchanged.
test('#951 noticeParts: only the missing-stem notice splits, at its first ". "', async () => {
  const { noticeParts } = await import(graph.url('components/play/PlayerScreen.tsx'));
  const deg = { tone: 'notice', testId: 'player-degraded', text: Player.degradedMessage(['other']) };
  assert.deepEqual(noticeParts(deg), ['Other is not available for this song.', 'Every other part still plays.']);
  assert.deepEqual(noticeParts({ ...deg, text: Player.degradedMessage(['keys', 'other']) }), ['Keys and Other are not available for this song.', 'Every other part still plays.']);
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
  assert.match(deg, /id="player-notice-text">Other is not available for this song\. <span class="noticeMore" data-testid="player-notice-more">Every other part still plays\.<\/span><\/p>/);
  const text = deg.match(/id="player-notice-text">(.*?)<\/p>/)[1].replace(/<[^>]+>/g, '');
  assert.equal(text, Player.degradedMessage(['other']), 'the text (the status read-out) is unchanged');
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

// The computer's transport row (Transport.module.css; 29C UI audit, Speed and Loop as named buttons), verbatim: the one other place a 72px .buttons row may be.
const AUDIT_29C_TRANSPORT = [
  '@media (min-width: 1024px) and (min-height: 500px) {',
  '  .root { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 0 24px; }',
  '  .buttons { order: -1; height: 72px; flex: 0 0 auto; gap: 12px; padding: 0; }',
  '  .tool { flex: none; width: 100px; }',
  '  .loop { width: 116px; }',
  '  .seek { flex: 1 1; flex-basis: 0; min-width: 0; padding-left: 12px; }',
  '  .hint { flex: 0 0 100%; padding: 0 0 4px; }',
  '  .times { margin-top: 0; font-family: inherit; font-weight: 500; color: var(--text-muted); }',
  '}',
].join('\n');

test('#951 CSS: .noticeMore is hidden (sr-only clip, never display/visibility) ONLY inside (max-width: 559px) and (max-height: 600px) and the #961 landscape block; the stage gives room only while a notice shows; the buttons row is 72px on every short phone', () => {
  const QUERY = '@media (max-width: 559px) and (max-height: 600px) {';
  const block = (css) => mediaBlock(css, QUERY, '#951');
  const p = block(read('src/components/play/Player.module.css'));
  // Outside the #951 block .noticeMore has exactly one more rule: #961's, in the landscape-phone query.
  const rest = p.outside.split(LANDSCAPE_961);
  assert.equal(rest.length, 2, 'one #961 landscape .noticeMore rule outside the #951 block');
  assert.doesNotMatch(rest[0] + rest[1].slice(rest[1].indexOf('}')), /\.noticeMore/, '.noticeMore has no other rule outside the #951 block');
  assertNoticeMoreClip(p.inner, '#951');
  assert.match(p.inner, /^\s*\.stage:has\(> \[data-testid='player-notice'\]:not\(\.loading\)\) \{ padding-top: 6px; padding-bottom: 6px; gap: 6px; \}/m);
  // Without a notice the stage is v3/main's (more height there can make Now smaller, s3 R6).
  assert.doesNotMatch(p.inner, /^\s*\.stage \{/m, 'no unconditional .stage rule in the #951 block');
  const t = block(read('src/components/play/Transport.module.css'));
  assert.match(t.inner, /^\s*\.buttons \{ height: var\(--buttons-h, 72px\); \}\s*$/);
  // The one place that lowers it further: 64px in the same block, only while a real notice shows.
  const screenCss = read('src/components/play/Player.module.css');
  assert.deepEqual(screenCss.match(/--buttons-h:[^;]+;/g), ['--buttons-h: 64px;']);
  assert.match(p.inner, /^\s*\.root:not\(\[data-large-text\]\):has\(\.stage > \[data-testid='player-notice'\]:not\(\.loading\)\) \{ --buttons-h: 64px; \}/m);
  // 29C UI audit: the computer's one-row transport (buttons, then the timeline) is 72px tall too.
  // Exactly that one block is cut out (verbatim, once); the rest of the file is held to the
  // original rule, so a 72px row anywhere else (unconditional, phone-wide, or the audit block
  // split around one) fails here.
  // The other exact block: a tablet window 500 to 540px tall (gate: player-text-size S1, 600x500).
  const TABLET = '@media (min-width: 560px) and (max-width: 1023px) and (min-height: 500px) and (max-height: 540px) {\n  .buttons { height: 72px; }\n}\n';
  const short = t.outside.split(TABLET);
  assert.equal(short.length, 2, 'the short tablet block is there once, verbatim');
  const parts = short.join('\n').split(AUDIT_29C_TRANSPORT);
  assert.equal(parts.length, 2, 'the 29C computer transport block is in Transport.module.css once, verbatim');
  assert.doesNotMatch(parts.join('\n'), /\.buttons \{[^}]*height: 72px/, 'the 72px row is only in the #951 block (and the two named blocks)');
});

test('#961 CSS: on landscape phones .noticeMore is hidden (sr-only clip) and nothing else changes there', () => {
  const css = read('src/components/play/Player.module.css');
  const QUERY = '@media (max-height: 499px) and (min-width: 560px) {\n  .noticeMore {';
  const i = css.indexOf(QUERY);
  assert.ok(i >= 0, 'the #961 block sits in exactly (max-height: 499px) and (min-width: 560px)');
  const body = css.slice(i + QUERY.length - '.noticeMore {'.length - 2, css.indexOf('\n}\n', i));
  assertNoticeMoreClip(body, '#961');
  assert.equal((body.match(/\{/g) ?? []).length, 1, 'the #961 block holds the .noticeMore rule only (no stage, chord or notice-bar change, so Now cannot move)');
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
          const rest = sheet.textContent.replace('Song info', '').replace('Close', '').replace('Rename Section 2', '').replace('Rename all sections', '').replace('Lucky Ticket', '').replace(first, '').replace(trimmed ? TRIM : '', '');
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
  // Under a bar (a demo on the waiting page) it starts below it and is that much shorter; elsewhere both are 0.
  assert.match(root, /inset:\s*var\(--player-top, 0px\) 0 0;/);
  assert.match(root, /height:\s*calc\(100svh - var\(--player-top, 0px\)\);/);
  assert.match(root, /padding:\s*var\(--player-safe-top, env\(safe-area-inset-top, 0px\)\) env\(safe-area-inset-right, 0px\) env\(safe-area-inset-bottom, 0px\) env\(safe-area-inset-left, 0px\)/);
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
    assert.match(h, /data-testid="no-chords-section">Section 2<\/span>/, 'D2: neutral section names');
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
    // QA R10 (12-24): the chords could not be fetched: the stage does not claim the song has none.
    globalThis.__noChordsReason = 'We couldn\u2019t load the chords. Refresh the page to try again.';
    const lf = decode(ssr());
    assert.match(lf, /<p class="noChordsLine">The chords didn’t load\.<\/p>/);
    assert.doesNotMatch(lf, /No chords for this song\./);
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

test('the strip\'s spoken legend says click where the pointer is a mouse; no hint is drawn', async () => {
  for (const [mouse, word] of [[true, 'Click'], [false, 'Tap']])
    await withDom(async (dom) => {
      globalThis.matchMedia = (q) => ({ matches: mouse && /pointer: fine/.test(q), addEventListener() {}, removeEventListener() {} });
      await dom.mount(React.createElement(EngineEcho, { calls: [] }));
      const strip = dom.find('[data-testid="section-strip"]');
      assert.match(strip.querySelector('legend').textContent, new RegExp(`^Sections\\. ${word} to jump, hold or Shift\\+Enter to loop\\.`));
      assert.deepEqual([...strip.querySelectorAll('button')].length, 4);
      assert.doesNotMatch(strip.textContent.replace(strip.querySelector('legend').textContent, ''), /jump|hold/i);
      await dom.unmountAll();
    });
});



test('D4 through the screen: tap jumps and plays, hold loops, hold another extends, tap the loop stops it, Loop button resumes, ⟲ restarts', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    const seeks = [];
    let plays = 0;
    await dom.mount(React.createElement(EngineEcho, { calls: loops, onSeek: (t) => seeks.push(t), onPlay: () => { plays += 1; } }));
    const chip = (i) => dom.findAll('[data-testid="section-strip"] button')[i];
    const loopBtn = () => dom.find('[data-testid="transport-loop"]');
    const restart = () => dom.find('[data-testid="transport-restart"]');
    const said = () => loopBtn().textContent;
    assert.equal(said(), 'Loop Off');
    assert.equal(chip(2).textContent, 'Section 3 \u00b7 0:47');

    // TAP: jump + play, nothing looped.
    await pointerTap(dom, chip(2));
    assert.deepEqual(seeks, [47]);
    assert.equal(plays, 1);
    assert.deepEqual(loops, [], 'a tap never loops');

    // HOLD (long-press): loop that section; the release click is swallowed.
    await dom.pointer('pointerdown', chip(2), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await dom.advance(550);
    await dom.pointer('pointerup', chip(2), { pointerType: 'touch', clientX: 5, clientY: 5 });
    await pointerTap(dom, chip(2));
    assert.deepEqual(loops.at(-1), { startSec: 47, endSec: 66 }, 'hold: loop Section 3');
    assert.equal(said(), 'Loop Section 3');
    assert.equal(chip(2).getAttribute('aria-pressed'), 'true');
    assert.equal(plays, 2, 'a hold while paused starts playback (review L3/M23 on #330)');
    assert.deepEqual(seeks, [47], 'the swallowed release click did not jump');

    // HOLD another while looping: extend (P2).
    await keyHold(dom, chip(1));
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 66 }, 'Shift+Enter on Section 2 extends the run');
    assert.equal(said(), 'Loop Section 2 \u2192 Section 3');
    const band = dom.find('[data-testid="transport-loop-band"]').style;
    assert.deepEqual([band.left, band.width].map((v) => Math.round(Number.parseFloat(v) * 10) / 10), [7.5, 47.5], 'the band on the bar is that run (0:09 to 1:06 of 2:00)');
    assert.equal(dom.findAll('[data-testid="section-strip"] button[aria-pressed="true"]').length, 2);
    assert.match(dom.find('[data-testid="section-strip"] legend').textContent, /Tap to jump, hold or Shift\+Enter to loop\. Looping Section 2 to Section 3\./);

    // ⟲ in a loop: back to the loop's start, play state kept.
    await dom.act(() => restart().click());
    assert.deepEqual(seeks.at(-1), 9);

    // TAP a chip of the running loop: the loop stops, no jump, the run is remembered.
    const nSeeks = seeks.length;
    await pointerTap(dom, chip(2));
    assert.equal(loops.at(-1), null, 'tap the looping chip: stop');
    assert.equal(seeks.length, nSeeks, 'no jump');
    assert.equal(said(), 'Loop Off');
    assert.equal(loopBtn().getAttribute('aria-pressed'), 'false');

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

    // ⟲ with no loop: the start of the section under the playhead (0:20 -> Section 2 at 0:09).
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
    // The playhead at 0:50 is in Section 3 (0:47-1:06), 3 s past its start.
    await dom.mount(React.createElement(EngineEcho, { calls: loops, positionSec: 50, onSeek: (t) => seeks.push(t) }));
    const chip = (i) => dom.findAll('[data-testid="section-strip"] button')[i];
    const restart = () => dom.find('[data-testid="transport-restart"]');
    await dom.act(() => restart().click());
    assert.deepEqual(seeks, [47], 'no loop: the start of Section 3');
    await keyHold(dom, chip(1));
    await keyHold(dom, chip(2));
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 66 }, 'looping Section 2 -> Section 3');
    await dom.act(() => restart().click());
    assert.deepEqual(seeks.at(-1), 9, 'looping: the start of the loop (Section 2), not of Section 3');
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
    assert.equal(loopBtn().getAttribute('title'), 'Loop this section');
    assert.equal(loopBtn().textContent, 'Loop Off');
    await dom.act(() => loopBtn().click());
    assert.deepEqual(loops.at(-1), { startSec: 9, endSec: 47 }, 'the playhead is at 0:20, in Section 2');
    assert.equal(loopBtn().textContent, 'Loop Section 2');
    assert.equal(loopBtn().getAttribute('aria-pressed'), 'true');
    await dom.unmountAll();
  });
});

test('D4: with no sections there is no Loop button and ⟲ goes to the top of the song', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const loops = [];
    const seeks = [];
    await dom.mount(React.createElement(EngineEcho, { calls: loops, sections: [], onSeek: (t) => seeks.push(t) }));
    assert.equal(dom.find('[data-testid="section-strip"]'), null);
    assert.equal(dom.find('[data-testid="transport-loop"]'), null, 'nothing to loop, no button that does nothing');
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
      assert.deepEqual(loops, [{ startSec: 47, endSec: 66 }], 'held to the threshold without leaving: loop Section 3');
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
    assert.equal(dom.find('[data-testid="transport-loop"]').textContent, 'Loop Off');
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
  assert.match(h, /data-testid="transport-loop"[^>]*>(?:(?!<\/button>).)*Section 2 \u2192 Section 3/);
  assert.match(h, /aria-label="Loop Section 2 to Section 3"[^>]*data-testid="transport-loop"/);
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
  assert.deepEqual([...sheet.matchAll(/data-stem="(\w+)" role="group"/g)].map((m) => m[1]), MIX);
  assert.equal((sheet.match(/<input id="mixer-fader-\w+" class="hfader" type="range"/g) || []).length, 6);
  const css = read('src/components/play/MixSheet.module.css');
  assert.match(css, /\.list\s*\{[^}]*overflow-y:\s*auto/, 'the stem list scrolls');
  assert.match(css, /\.head\s*\{[^}]*flex-shrink:\s*0/, 'the header is pinned');
  assert.match(css, /\.reset\s*\{[^}]*flex-shrink:\s*0/, 'Reset is pinned in the header');
  assert.ok(sheet.indexOf('data-testid="mix-reset"') < sheet.indexOf('</div>', sheet.indexOf('id="mix-title"')), 'on the title line, so the rows get its room');
  // Design audit #6: in the sheet, Reset comes after the title and before the rows; no presets.
  assert.ok(sheet.indexOf('id="mix-title"') < sheet.indexOf('data-testid="mix-reset"'));
  assert.ok(sheet.indexOf('data-testid="mix-reset"') < sheet.indexOf('class="list"'));
  assert.doesNotMatch(sheet, /data-preset=|mix-presets|Practice presets/);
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

// ═══ The mix through the screen ═════════════════════════════════════════════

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
    assert.deepEqual(rows.map((r) => r.dataset.stem), MIX);
    for (const r of rows) {
      assert.deepEqual([...r.querySelectorAll('button')].map((b) => b.textContent), ['Mute', 'Solo'], r.dataset.stem);
      assert.equal(r.querySelectorAll('input[type="range"]').length, 1, r.dataset.stem);
      assert.equal(r.textContent, `${r.getAttribute('aria-label')}MuteSolo`, `${r.dataset.stem}: name, Mute, Solo and nothing else visible`);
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
    assert.equal(dom.find('[data-testid="part-line-text"]').textContent, 'Only vocals', 'the line by Play says it');
    calls.length = 0;
    reset.focus();
    await dom.act(() => reset.click());
    // Reset = the old "Full song": solos off, levels to 100%, mutes off; stem by stem in mixer order.
    assert.deepEqual(calls, [['mute', 'drums', false], ['gain', 'bass', 1], ['solo', 'vocals', false]]);
    assert.equal(dom.find('[data-testid="part-line-text"]').textContent, 'Whole song');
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
    assert.equal(dom.find('[data-testid="part-line-text"]').textContent, 'Whole song');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): a lowered level alone (no mute, no solo) makes Reset available, and Reset brings it back to 100% (26C fable B1)', async () => {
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
    assert.equal(sheet.querySelector('[data-layout="rows"][data-stem="bass"]').textContent, 'BassMuteSolo', 'no % readout below 100 either');
    await dom.act(() => reset.click());
    assert.equal(reset.getAttribute('aria-disabled'), 'true');
    await dom.unmountAll();
  });
});

test('design audit #6 (DOM, phone): Reset covers the last stem (Other) alone, and ignores a part remembered from before (26B fable N12, N7)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    dom.window.localStorage.setItem('sl.play.part.v1', 'bass');
    const calls = [];
    await dom.mount(React.createElement(MixEcho, { calls }));
    assert.deepEqual(calls, [['mute', 'bass', true]], 'the remembered part is out from the start');
    await dom.act(() => dom.find('[data-testid="transport-mix"]').click());
    const sheet = dom.find('[data-testid="mix-sheet"]');
    const reset = dom.find('[data-testid="mix-reset"]');
    assert.equal(reset.getAttribute('aria-disabled'), null, 'and Reset can put it back');
    await dom.act(() => reset.click());
    assert.deepEqual(calls.at(-1), ['mute', 'bass', false]);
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
    assert.match(note.textContent, /^Unavailable: this song has no such part\.$/);
    assert.equal(row.textContent, `KeysMuteSolo${note.textContent}`, 'name, M, S, the note; nothing else');
    for (const b of row.querySelectorAll('button')) assert.equal(b.disabled, true, b.getAttribute('aria-label'));
    const slider = row.querySelector('input[type="range"]');
    assert.equal(slider.disabled, true);
    assert.equal(slider.getAttribute('aria-valuetext'), 'Unavailable');
    assert.equal(slider.getAttribute('aria-describedby'), note.id);
    // A ready row next to it is unchanged: name, M, S only.
    const gtr = sheet.querySelector('[data-layout="rows"][data-stem="guitar"]');
    assert.equal(gtr.textContent, 'GuitarMuteSolo');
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
    // M3: the player body (stage, chips, transport) is inert while the sheet is open;
    // the header (back, ⋯) and the sheet are not.
    const body = dom.find('[data-testid="player-body"]');
    assert.equal(body.getAttribute('inert'), '', 'covered regions are inert');
    for (const sel of ['[data-testid="part-change"]', '[data-testid="section-strip"]', '[data-testid="transport"]', '[data-testid="player-harmony-track"]'])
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
    assert.deepEqual([...aside.querySelectorAll('[role="group"][data-stem]')].map((r) => r.dataset.stem), MIX);
    assert.equal(aside.querySelector('fieldset, [data-preset]'), null, 'no presets: the line by Play has them');
    assert.equal(dom.find('[data-testid="transport"] [data-testid="part-change"]').textContent, 'Your own mix\u00b7Pick your part');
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
  for (const sel of ['.restart', '.tool']) assert.ok(px(rule(t, sel), 'height') >= 44, sel);
  assert.ok(px(rule(t, '.play'), 'height') >= 44);
  const p = css('Player.module.css');
  for (const sel of ['.back', '.more']) assert.ok(px(rule(p, sel), 'height') >= 44, sel);
  for (const [f, sel] of [['Player.module.css', '.menuItem'], ['Player.module.css', '.retry'], ['Player.module.css', '.mixButton'], ['Player.module.css', '.fromStart'], ['SectionLoop.module.css', '.chip']])
    assert.match(rule(css(f), sel), /(min-)?height:\s*var\(--touch-min, 44px\)/, `${f} ${sel}`);
  const m = css('MixSheet.module.css');
  assert.ok(px(rule(m, '.round,\n.close'), 'height') >= 44);
  // Story 2.3 (v4.0): what the Loop and Speed buttons say is text >= 13px.
  assert.ok(px(rule(t, '.toolState'), 'font-size') >= 13, '.toolState font-size >= 13px');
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
  assert.equal(H.GROWN_BAR_PX, 150);
  const line = { h: 62, rows: 1 };
  assert.equal(H.growScale(0, line, line), 1);
  assert.equal(H.growScale(-50, line, line), 1, 'never shrinks');
  assert.equal(H.growScale(1000, line, line), 150 / 62, 'capped');
  assert.ok(Math.abs(H.growScale(31, line, line) - (124 + 31) / 124) < 1e-9);
  assert.equal(H.growScale(100, line, null), Math.min((62 + 100) / 62, 150 / 62));
  assert.equal(H.growScale(100, null, null), 1);
  assert.ok(H.stageChromePx(96) > H.stageChromePx(28));
  // Up to four lines, and a third or fourth only where every line still gets 80px and the gaps between.
  const four = [line, line, line, line, line];
  assert.equal(H.linesThatFit(four, 0, 8), 2, 'two is the floor: the caller has fitted them');
  assert.equal(H.linesThatFit(four, 3 * 80 + 2 * 8 - 1, 8), 2);
  assert.equal(H.linesThatFit(four, 3 * 80 + 2 * 8, 8), 3);
  assert.equal(H.linesThatFit(four, 4 * 80 + 3 * 8 - 1, 8), 3);
  assert.equal(H.linesThatFit(four, 4 * 80 + 3 * 8, 8), 4);
  assert.equal(H.linesThatFit(four, 9999, 8), 4, 'never a fifth');
  assert.equal(H.linesThatFit([line], 9999, 8), 1, 'the last line of a song');
  assert.equal(H.linesThatFit([], 9999, 8), 0);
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
      assert.equal(dom.find('#player-menu [data-testid="speed-group"]'), null, 'Speed is by Play');
      assert.equal(dom.find('[data-testid="transport-speed"]').textContent, 'Speed 100%');
      assert.ok(dom.find('[data-testid="count-in-toggle"]'));
      // QA S8: the ⋯ name does not promise chords that are not there.
      assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: count-in, add to set list, song info, send feedback');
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
    assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, capo, count-in, add to set list, song info, send feedback');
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
      assert.equal(dom.findAll('aside[aria-labelledby="mix-h"] [role="group"][data-stem]').length, 6, 'the rest of the aside is still there');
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
    assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, capo, count-in, add to set list, song info, send feedback');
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
    assert.equal(btn.textContent, 'Rename all sections');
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

test('D6 (audit #2): the ⋯ menu is exactly All chords, Capo, Count-in, Add to set list, Song info, Send feedback, in that order', async () => {
  const entry = (el) => {
    const id = el.getAttribute('data-testid');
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
      assert.deepEqual([...menu.children].map(entry), ['All chords', 'Capo', 'Count-in', 'Add to set list', 'Song info', 'Send feedback']);
      assert.equal(dom.find('[data-testid="player-add-to-set"]').textContent, 'Add to set list…');
      for (const gone of ['Simple', 'Detailed', 'Rename parts', 'Add to JAMS', 'One bar of clicks']) {
        assert.ok(!menu.textContent.includes(gone), `"${gone}" is not in the ⋯ menu`);
      }
      assert.equal(menu.querySelector('[data-testid="player-add-last"]'), null);
      assert.equal(f.calls.length, 0, 'opening ⋯ reads no set lists (the picker does)');
      assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, capo, count-in, add to set list, song info, send feedback');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('QA S8: moreMenuLabel lists what the ⋯ menu holds, in menu order', async () => {
  const { moreMenuLabel: L } = await import(graph.url('components/play/PlayerScreen.tsx'));
  assert.equal(L({ hasChords: false }), 'More: count-in, add to set list, song info, send feedback');
  assert.equal(L({ hasChords: true }), 'More: all chords, capo, count-in, add to set list, song info, send feedback');
  assert.equal(L({ hasChords: true, countIn: false }), 'More: all chords, capo, add to set list, song info, send feedback');
});

test('#487: ⋯ → Send feedback is the beta feedback mailto (same as /account), last in the menu, and the ⋯ name says so', async () => {
  const { FEEDBACK_URL } = await import(graph.url('components/landing/legal.ts'));
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop })));
    assert.equal(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), 'More: all chords, capo, count-in, add to set list, song info, send feedback');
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

test('B2: "Next song ›" is a >= 44px button, neutral (the Play button stays the one lime fill)', () => {
  const css = read('src/components/setlists/SetLists.module.css');
  const btn = css.match(/\n\.nextBtn\s*\{([^}]*)\}/)[1];
  assert.match(btn, /min-height:\s*var\(--touch-min\);/);
  assert.match(btn, /border-radius:\s*var\(--radius-md\);/);
  assert.match(css.match(/\n\.nextText\s*\{([^}]*)\}/)[1], /margin:\s*0;/, 'two lines of text still fit the 44px row');
  assert.doesNotMatch(css, /--accent|#a3e635|chord-now/i);
  const row = css.match(/\n\.nextRow\s*\{([^}]*)\}/)[1];
  assert.match(row, /flex-shrink:\s*0;/, 'the header row never squeezes the stage into a scroll');
});

test('QA F2 (29C 12-24): the ⋯ menu closes when keyboard focus leaves it, and stays open while focus is in it or back on ⋯', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    const more = dom.find('[data-testid="player-more"]');
    await dom.act(() => more.click());
    await dom.act();
    const menu = dom.find('#player-menu');
    assert.ok(menu, 'open');
    const items = [...menu.querySelectorAll('button, a')];
    assert.ok(items.length > 1);
    await dom.act(() => items[1].focus());
    assert.ok(dom.find('#player-menu'), 'moving inside the menu keeps it open');
    await dom.act(() => more.focus());
    assert.ok(dom.find('#player-menu'), 'Shift+Tab back to ⋯ keeps it open');
    const outside = dom.window.document.createElement('button');
    dom.window.document.body.appendChild(outside);
    await dom.act(() => outside.focus());
    await dom.act();
    assert.equal(dom.find('#player-menu'), null, 'Tab past the last item closes it');
    assert.equal(more.getAttribute('aria-expanded'), 'false');
    assert.equal(dom.window.document.activeElement, outside, 'focus stays where it went');
    outside.remove();
    // Escape inside the menu still closes it and puts focus back on ⋯ (kept from the tests F2 changed).
    await dom.act(() => more.click());
    await dom.act();
    await dom.keydown('Escape', { target: dom.find('#player-menu button') });
    assert.equal(dom.find('#player-menu'), null);
    assert.equal(dom.window.document.activeElement, more, 'focus back on ⋯');
    // A press on the menu's own blank space focuses the menu (tabindex -1), never <main> behind it.
    await dom.act(() => more.click());
    await dom.act();
    assert.equal(dom.find('#player-menu').getAttribute('tabindex'), '-1');
    await dom.act(() => dom.find('#player-menu').focus());
    assert.ok(dom.find('#player-menu'), 'still open');
    await dom.unmountAll();
  });
});

test('QA F1 (29C 12-24): a tap on the title opens Song info with the whole name, and closing it returns focus to the title', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const long = 'An Extremely Long YouTube Title (Official Live Video) Remastered 2026';
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ title: long })));
    const open = dom.find('[data-testid="player-title-open"]');
    assert.equal(open.tagName, 'BUTTON');
    assert.equal(open.closest('h1').getAttribute('title'), long, 'the heading keeps its full name');
    assert.equal(open.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(dom.find(`#${open.getAttribute('aria-describedby')}`)?.textContent, 'Opens Song info');
    // Open the ⋯ menu first: a tap on the title closes it as Song info opens.
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    assert.ok(dom.find('#player-menu'), 'the menu is open');
    // A click with no focus move or pointerdown (assistive tech) still closes the menu.
    await dom.act(() => open.click());
    await dom.act();
    assert.equal(dom.find('#player-menu'), null, 'the menu closes');
    const sheet = dom.find('[data-testid="info-sheet"]');
    assert.ok(sheet, 'Song info opens');
    assert.equal(dom.find('[data-testid="song-info-title"]').textContent, long, 'the whole name');
    // The second half of a double tap lands on the backdrop at once: the sheet stays open.
    const backdrop = dom.find('[data-testid="info-sheet-backdrop"]');
    await dom.act(() => { backdrop.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true })); backdrop.click(); });
    assert.ok(dom.find('[data-testid="info-sheet"]') && !dom.find('[data-testid="info-sheet-backdrop"]').hidden, 'a double tap does not close Song info');
    const close = [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Close');
    await dom.act(() => close.click());
    await dom.act();
    assert.equal(dom.find('[data-testid="info-sheet"]'), null);
    assert.equal(dom.window.document.activeElement, open, 'focus back on the title');
    // From the ⋯ menu, focus still goes back to ⋯.
    await dom.act(() => dom.find('[data-testid="player-more"]').click());
    await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
    await dom.act();
    const close2 = [...dom.find('[data-testid="info-sheet"]').querySelectorAll('button')].find((b) => b.textContent === 'Close');
    await dom.act(() => close2.click());
    await dom.act();
    assert.equal(dom.window.document.activeElement, dom.find('[data-testid="player-more"]'));
    await dom.unmountAll();
  });
});

test('QA F1 (29C 12-24 R3): a rename opened from Song info returns focus to the title when the title opened Song info, else to ⋯', async () => {
  for (const [opener, renameId] of [['title', 'name-part'], ['title', 'info-rename-parts'], ['menu', 'name-part'], ['menu', 'info-rename-parts']]) {
    await withDom(async (dom) => {
      setMedia(false);
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      const ctx = `${opener} -> ${renameId}`;
      if (opener === 'title') await dom.act(() => dom.find('[data-testid="player-title-open"]').click());
      else {
        await dom.act(() => dom.find('[data-testid="player-more"]').click());
        await dom.act(() => [...dom.findAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
      }
      await dom.act();
      await dom.act(() => dom.find(`[data-testid="${renameId}"]`).click());
      await dom.act();
      const open = [...dom.findAll('[role="dialog"]')].filter((d) => !d.closest('[hidden]'));
      assert.equal(open.length, 1, `${ctx}: one sheet open`);
      const close = [...open[0].querySelectorAll('button')].find((b) => /^(Close|Cancel)$/.test(b.textContent.trim()));
      assert.ok(close, `${ctx}: a Close or Cancel button`);
      await dom.act(() => close.click());
      await dom.act();
      const want = dom.find(opener === 'title' ? '[data-testid="player-title-open"]' : '[data-testid="player-more"]');
      assert.equal(dom.window.document.activeElement, want, `${ctx}: focus back on the ${opener === 'title' ? 'title' : '⋯ button'}`);
      await dom.unmountAll();
    });
  }
});

test('QA F1 (29C 12-24 R3): the title button CSS: 44px box over the BPM line, the h1 lets it show, a focus mark, the landscape row clips sideways only', () => {
  const css = read('src/components/play/Player.module.css');
  const b = cssBlock(css, '.titleButton');
  for (const re of [/position:\s*relative;/, /z-index:\s*1;/, /min-width:\s*44px;/, /max-width:\s*calc\(100% \+ 8px\);/, /margin:\s*-2px -4px -16px;/, /padding:\s*2px 4px 16px;/, /white-space:\s*nowrap;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/]) assert.match(b, re, `.titleButton ${re}`);
  assert.match(css, /\.title:has\(> \.titleButton\)\s*\{\s*overflow:\s*visible;\s*min-width:\s*0;\s*\}/);
  // Focus: the accent ring round the title's own line (j8 counts outlines), the reach over the BPM line dropped on both sides.
  const fv = cssBlock(css, '.titleButton:focus-visible');
  for (const re of [/margin-bottom:\s*0;/, /padding-bottom:\s*0;/, /outline:\s*2px solid var\(--accent\);/, /outline-offset:\s*-2px;/]) assert.match(fv, re, `focus ${re}`);
  // 1166 follow-up: the ring stands off the letters, the landscape row leaves it room on the clipped left side,
  // and a press shows.
  {
    // In the landscape block that holds the 44px title row (the one with the static title button).
    const blocks = css.split(/\n(?=@media )/).filter((x) => x.startsWith('@media (max-height: 499px) and (min-width: 560px) {'));
    const land = blocks.find((x) => /\.titleButton\s*\{\s*position:\s*static;/.test(x)) ?? '';
    assert.match(land, /\.titles\s*\{\s*padding-left:\s*4px;\s*margin-left:\s*-4px;\s*\}/);
  }
  assert.match(cssBlock(css, '.titleButton:active'), /opacity:\s*0\.6;/);
  // Landscape row: centred 9px reach, not lifted over the chords.
  assert.match(css, /\.titleButton\s*\{\s*position:\s*static;\s*margin:\s*-9px -4px;\s*padding:\s*9px 4px;\s*\}/);
  assert.match(css, /\.titles\s*\{[^}]*overflow:\s*clip visible;/);
  // The hint is announced, never drawn.
  const h = decode(ssr());
  assert.match(h, /<span id="player-title-hint" hidden="">Opens Song info<\/span>/);
});

// ═══ "Play sooner": a song that opened before it was done ════════════════════

const GRID = { beatsSec: [0, 1, 2, 3, 4], downbeatsSec: [0, 4], timeSignature: 4 };
const NOTE = { text: 'Tempo and song parts are on the way.' };
const UNFINISHED = { finishing: NOTE, bpm: null, musicalKey: null, sections: [], beatGrid: null };
const DONE = { finishing: null, beatGrid: GRID };

test('play sooner: one quiet line where the strip will be, nothing that needs what is missing, and no dead button', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(EngineEcho, { calls: [], ...UNFINISHED }));
    const line = dom.find('[data-testid="player-finishing"]');
    assert.equal(line.textContent, NOTE.text);
    assert.equal(line.closest('[aria-live], [role="status"], [role="alert"]'), null, 'JobView announces it, once');
    assert.equal(line.nextElementSibling.getAttribute('data-testid'), 'transport', 'not in the strip\'s place');
    assert.equal(dom.find('[data-testid="section-strip"]'), null);
    assert.equal(dom.find('[data-testid="transport-loop"]'), null, 'a Loop button with nothing to loop');
    // Its room is kept, so Play does not move; it is nothing to a screen reader or a finger.
    const room = dom.find('.toolRoom');
    assert.ok(room, 'Play will move when Loop comes');
    assert.equal(room.getAttribute('aria-hidden'), 'true');
    assert.equal(room.tagName, 'SPAN');
    assert.equal(dom.find('[data-testid="player-facts"]'), null);
    assert.equal(dom.find('[data-testid="player-meta"]').textContent, '\u00a0', 'the title will move when the tempo comes');
    const more = dom.find('[data-testid="player-more"]');
    assert.doesNotMatch(more.getAttribute('aria-label'), /count-in/);
    await dom.act(() => more.click());
    assert.equal(dom.find('[data-testid="count-in-item"]'), null, 'the menu says there is no tempo while it is on its way');
    await dom.unmountAll();
  });
});

test('play sooner: a song without the note is as before: no line, no room, count-in in the menu', () => {
  const h = ssr({ sections: [], bpm: null, musicalKey: null });
  assert.doesNotMatch(h, /player-finishing|toolRoom|player-meta/);
  assert.match(h, /aria-label="More: count-in/);
  assert.equal(ssr({ finishing: null }), ssr(), 'a finished song reads differently');
});

test('play sooner: at done the header and strip come at once, but the chords wait until the music stops or jumps', async () => {
  const held = (dom) => [...dom.window.document.querySelectorAll('[data-testid="chord-overlay"]')].map((e) => `${e.dataset.held} ${e.dataset.key}`);
  const HELD = 'true null';
  const FREE = 'false A# major';
  const show = (over) => React.createElement(EngineEcho, { calls: [], status: 'playing', ...over });
  const all = (dom, want, why) => {
    const got = held(dom);
    assert.ok(got.length > 0);
    for (const g of got) assert.equal(g, want, why);
  };
  for (const [what, release] of [
    ['a pause', async (dom, host) => dom.rerender(host, show({ ...DONE, positionSec: 22, status: 'paused' }))],
    ['a loop starting over', async (dom, host) => dom.rerender(host, show({ ...DONE, positionSec: 10 }))],
    ['a tap on a section', async (dom) => dom.act(() => dom.find('[data-testid="section-strip"] button').click())],
  ]) {
    await withDom(async (dom) => {
      setMedia(false);
      // It opens paused, and is played.
      const host = await dom.mount(show({ ...UNFINISHED, positionSec: 20, status: 'ready' }));
      await dom.rerender(host, show({ ...UNFINISHED, positionSec: 20 }));
      // The tempo is known a moment early: still held.
      await dom.rerender(host, show({ ...UNFINISHED, beatGrid: GRID, musicalKey: 'A# major', positionSec: 20.5 }));
      all(dom, HELD, 'changed before the song was done');
      await dom.rerender(host, show({ ...DONE, positionSec: 21 }));
      assert.equal(dom.find('[data-testid="player-finishing"]'), null, 'the line stayed');
      assert.ok(dom.find('[data-testid="section-strip"]'));
      assert.ok(dom.find('[data-testid="transport-loop"]'));
      assert.match(dom.find('[data-testid="player-facts"]').textContent, /102 BPM/);
      all(dom, HELD, 'the chords changed under someone reading them');
      await dom.rerender(host, show({ ...DONE, positionSec: 22 }));
      all(dom, HELD, 'the chords changed under someone reading them');
      await release(dom, host);
      all(dom, FREE, `still without bars after ${what}`);
      await dom.rerender(host, show({ ...DONE, positionSec: 23 }));
      all(dom, FREE, 'held again');
      await dom.unmountAll();
    });
  }
});

test('play sooner: a song that is done while paused, or opened when done and playing, has its bars at once', async () => {
  const held = (dom) => dom.find('[data-testid="chord-overlay"]').getAttribute('data-held');
  await withDom(async (dom) => {
    setMedia(false);
    const host = await dom.mount(React.createElement(EngineEcho, { calls: [], ...UNFINISHED }));
    assert.equal(held(dom), 'true');
    await dom.rerender(host, React.createElement(EngineEcho, { calls: [], ...DONE }));
    assert.equal(held(dom), 'false');
    await dom.unmountAll();
  });
  await withDom(async (dom) => {
    setMedia(false);
    await dom.mount(React.createElement(EngineEcho, { calls: [], ...DONE, status: 'playing' }));
    assert.equal(held(dom), 'false');
    await dom.unmountAll();
  });
});

test('play sooner: a failure is an alert in the player with one way on, also when the audio did not load', async () => {
  for (const phase of [{ kind: 'ready' }, { kind: 'load-error', message: 'x', retryable: false }]) {
    await withDom(async (dom) => {
      setMedia(false);
      let asked = 0;
      const failed = { heading: 'We couldn’t finish “Lucky Ticket”', action: 'What you can do', onAction: () => { asked += 1; } };
      await dom.mount(React.createElement(EngineEcho, { calls: [], ...UNFINISHED, phase, finishing: { text: 'Something broke.', failed } }));
      const box = dom.find('[data-testid="player-finishing"]');
      assert.ok(box, `nothing says it failed (${phase.kind})`);
      assert.equal(box.querySelector('[role="alert"]').textContent, `${failed.heading} Something broke.`);
      await dom.act(() => dom.find('[data-testid="player-finishing-next"]').click());
      assert.equal(asked, 1);
      await dom.unmountAll();
    });
  }
});

test('play sooner: signed out, the line has the way back in', () => {
  const h = decode(ssr({ ...UNFINISHED, finishing: { text: 'You\'ve been signed out.', link: { href: '/login?return_to=%2Fjobs%2F1', label: 'Sign in again' } } }));
  assert.match(h, /You've been signed out\. <a[^>]*href="\/login\?return_to=%2Fjobs%2F1"[^>]*>Sign in again<\/a>/);
});
