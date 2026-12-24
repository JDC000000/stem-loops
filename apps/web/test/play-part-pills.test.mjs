// "My part" pills (Phase A D5): src/lib/play/part-pills.ts. The DOM behaviour
// (tap, long-press, S, disabled, the Mix label) is in play-player-screen.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOW_GAIN, PILL_LONG_PRESS_MS, PILL_SLOP_PX, PILL_SHORT, PILL_STEMS, PILLS_HINT, PILLS_HINT_SEEN_KEY, applyOps, audible, longPressOps, pillStems, pillView,
  readPillHintSeen, tapOps, writePillHintSeen,
} from '../src/lib/play/part-pills.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const stem = (name, over = {}) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false, ...over });
const NAMES = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const mix = (over = {}) => NAMES.map((n) => stem(n, over[n]));

test('Jon\'s order: Guitar · Bass · Keys · Drums · Vocals, then Other; short visible names', () => {
  assert.deepEqual([...PILL_STEMS], ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other']);
  assert.deepEqual(PILL_STEMS.map((s) => PILL_SHORT[s]), ['Gtr', 'Bass', 'Keys', 'Drums', 'Vox', 'Other']);
  assert.equal(LOW_GAIN, 0.3);
});

test('the long-press is 500 ms and a 10 px move cancels it (pinned)', () => {
  assert.equal(PILL_LONG_PRESS_MS, 500);
  assert.equal(PILL_SLOP_PX, 10);
});

test('a tap cycles 100% -> 30% -> muted -> 100%, and comes home in three taps from anywhere', () => {
  let m = mix();
  const seen = [];
  for (let i = 0; i < 6; i += 1) {
    const g = m.find((x) => x.name === 'guitar');
    m = applyOps(m, tapOps(g, m));
    seen.push(pillView(m.find((x) => x.name === 'guitar'), false).state);
  }
  assert.deepEqual(seen, ['30%', 'muted', '100%', '30%', 'muted', '100%']);
  // A fader level in between counts as lowered: the next tap mutes.
  assert.deepEqual(tapOps(stem('bass', { gain: 0.55 }), mix()), [{ stem: 'bass', muted: true }]);
  // Unmuting from a low level goes straight to 100%: ONE op, applied gain then unmute.
  assert.deepEqual(tapOps(stem('bass', { gain: 0.3, muted: true }), mix()), [{ stem: 'bass', gain: 1, muted: false }]);
  assert.deepEqual(tapOps(stem('bass', { gain: 1, muted: true }), mix()), [{ stem: 'bass', muted: false }]);
  // 99.6% rounds to 100%, as the fader shows it: it is full.
  assert.deepEqual(tapOps(stem('bass', { gain: 0.996 }), mix()), [{ stem: 'bass', gain: 0.3 }]);
});

test('no op is ever a seek, a play or a restart: only gain, mute and solo', () => {
  for (const s of [stem('guitar'), stem('guitar', { gain: 0.3 }), stem('guitar', { muted: true }), stem('guitar', { soloed: true })]) {
    for (const op of [...tapOps(s), ...longPressOps(s)]) {
      assert.deepEqual(Object.keys(op).filter((k) => k !== 'stem').every((k) => ['gain', 'muted', 'soloed'].includes(k)), true, JSON.stringify(op));
    }
  }
});

test('a long-press solos; again un-solos; a solo is unmuted and at 100%', () => {
  assert.deepEqual(longPressOps(stem('guitar')), [{ stem: 'guitar', soloed: true }]);
  assert.deepEqual(longPressOps(stem('guitar', { soloed: true })), [{ stem: 'guitar', soloed: false }]);
  assert.deepEqual(longPressOps(stem('guitar', { muted: true, gain: 0.3 })), [{ stem: 'guitar', soloed: true, gain: 1, muted: false }]);
});

test('H1/M2: while a solo is on, a tap ends it and changes no level or mute', () => {
  const m = mix({ guitar: { soloed: true }, drums: { gain: 0.3 } });
  assert.deepEqual(tapOps(m[2], m), [{ stem: 'guitar', soloed: false }], 'soloed pill: un-solo, never mute');
  assert.deepEqual(tapOps(m[2], mix({ guitar: { soloed: true, gain: 0.3 } })), [{ stem: 'guitar', soloed: false }], 'even below 100%');
  assert.deepEqual(tapOps(m[0], m), [{ stem: 'guitar', soloed: false }], 'silent pill: ends the solo, drums stay at 30%');
  const two = mix({ guitar: { soloed: true }, bass: { soloed: true } });
  assert.deepEqual(tapOps(two[0], two), [{ stem: 'bass', soloed: false }, { stem: 'guitar', soloed: false }]);
  assert.deepEqual(tapOps(two[2], two), [{ stem: 'guitar', soloed: false }], 'a soloed pill un-solos only itself; the other solo stays');
});

test('H1: never total silence — 20 000 random tap/long-press sequences from the full song always leave something audible', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  for (let run = 0; run < 2000; run += 1) {
    let m = mix(rnd() < 0.3 ? { other: { availability: 'unavailable' } } : {});
    for (let step = 0; step < 10; step += 1) {
      const s = m[Math.floor(rnd() * m.length)];
      m = applyOps(m, rnd() < 0.7 ? tapOps(s, m) : longPressOps(s, m));
      assert.ok(audible(m), `silent after step ${step} of run ${run}: ${JSON.stringify(m.map((x) => [x.name, x.gain, x.muted, x.soloed]))}`);
    }
  }
  // And the guard itself: muting the last audible part brings it back to 100%.
  const last = mix({ drums: { muted: true }, bass: { muted: true }, keys: { muted: true }, vocals: { muted: true }, other: { muted: true }, guitar: { gain: 0.3 } });
  assert.deepEqual(tapOps(last[2], last), [{ stem: 'guitar', gain: 1 }]);
});

test('the view: label and aria state the level; pressed means changed from the full song', () => {
  const v = (s, any = false) => { const x = pillView(s, any); return [x.state, x.ariaLabel, x.pressed, x.level]; };
  assert.deepEqual(v(stem('guitar')), ['100%', 'Guitar, 100%', false, 'full']);
  assert.deepEqual(v(stem('guitar', { gain: 0.3 })), ['30%', 'Guitar, 30%', true, 'partial']);
  assert.deepEqual(v(stem('guitar', { muted: true, gain: 0.3 })), ['muted', 'Guitar, muted', true, 'muted']);
  assert.deepEqual(v(stem('guitar', { soloed: true }), true), ['solo', 'Guitar, solo. Tap to end the solo', true, 'full']);
  assert.deepEqual(v(stem('guitar', { soloed: true, gain: 0.3 }), true), ['solo', 'Guitar, solo, 30%. Tap to end the solo', true, 'partial']);
  assert.deepEqual(v(stem('bass'), true), ['silent', 'Bass, silent while another part is soloed, back at 100% when the solo ends. Tap to end the solo', false, 'full']);
  assert.deepEqual(v(stem('bass', { gain: 0.3 }), true)[1], 'Bass, silent while another part is soloed, back at 30% when the solo ends. Tap to end the solo');
  assert.deepEqual(v(stem('bass', { muted: true }), true), ['muted', 'Bass, muted', true, 'muted'], 'muted says muted, not silent');
  assert.deepEqual(v(stem('guitar', { soloed: true, muted: true }), true), ['muted', 'Guitar, muted', true, 'muted'], 'a muted solo is silent: never "solo"');
  assert.deepEqual(v(stem('keys', { availability: 'encode_failed' })), ['n/a', 'Keys, not available: this stem failed to encode', false, 'full'], 'PR-3: the cause it knows');
  assert.deepEqual(v(stem('keys', { availability: 'unavailable' })), ['n/a', 'Keys, not available', false, 'full'], 'not one cause: no claim; the notice says more');
});

test('missing stems: the five named parts always show (disabled when missing); Other only when the song has it', () => {
  assert.deepEqual(pillStems([stem('drums'), stem('guitar')]).map((s) => [s.name, s.availability]), [
    ['guitar', 'ready'], ['bass', 'unavailable'], ['keys', 'unavailable'], ['drums', 'ready'], ['vocals', 'unavailable'],
  ]);
  // L1: the engine reports all six slots; 'unavailable' = the manifest never offered it.
  assert.equal(pillStems(mix({ other: { availability: 'unavailable' } })).some((s) => s.name === 'other'), false);
  assert.equal(pillStems([stem('other', { availability: 'encode_failed' })]).map((s) => s.name).at(-1), 'other', 'produced but undecodable: shown disabled');
  assert.equal(pillStems(mix()).at(-1).name, 'other');
  assert.deepEqual(tapOps(stem('keys', { availability: 'unavailable' })), []);
  assert.deepEqual(longPressOps(stem('keys', { availability: 'encode_failed' })), []);
});

test('brand: pills are 44px tall, 22px round, selected #222 + 2px white edge, never lime or amber; no animation', () => {
  const css = readFileSync(join(WEB, 'src/components/play/PartPills.module.css'), 'utf8');
  const rule = (sel) => css.match(new RegExp(`${sel.replace(/[.[\]'=]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))[1];
  assert.match(rule('.pill'), /height:\s*var\(--touch-min, 44px\)/);
  assert.match(rule('.pill'), /border-radius:\s*22px/);
  assert.match(rule('.pill'), /min-width:\s*44px/);
  assert.match(rule(".pill[aria-pressed='true']"), /background:\s*var\(--bg-selected\);[^}]*border:\s*2px solid var\(--text-primary\)/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /--accent(?!\))|#a3e635|--chord-now|#f59e0b|--status-expiry/, 'lime only for the focus ring; never amber');
  assert.match(rule('.pill:focus-visible'), /outline:\s*2px solid var\(--accent\)/, 'the focus ring is the one lime use');
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /transition|animation/, 'no motion, so reduced motion has nothing to stop');
  // The row is exactly the 44px target (compact fit), and it steps aside on short
  // windows (500-559px), and below 600px when a notice bar shows (review M1).
  assert.match(rule('.row'), /height:\s*var\(--touch-min, 44px\)/);
  assert.match(css, /@media \(min-height: 500px\) and \(max-height: 559px\) \{\s*\.root \{ display: none; \}/);
  assert.match(css, /@media \(min-height: 500px\) and \(max-height: 599px\) \{\s*:global\(\[data-testid='player'\]:has\(\[data-testid='player-notice'\]\)\) \.root \{ display: none; \}/);
});

// ── PR #331 r2 M-2: Mixer-made states ──────────────────────────────────────
// The Mix sheet's faders, M and S buttons reach states pills never make: a
// fader at 0%, a stem soloed AND muted, several solos at odd levels. The oracle
// here is INDEPENDENT of the module's own `audible()` (it is the engine rule,
// engine.ts: silent = muted || (anySoloed && !soloed), plus a ~0 gain), so a bug
// in `audible()` cannot hide itself.
const heard = (st) => {
  const r = st.filter((x) => x.availability === 'ready');
  const any = r.some((x) => x.soloed);
  return r.some((x) => !(x.muted || (any && !x.soloed)) && x.gain > 0.004);
};
const show = (st) => st.map((x) => `${x.name}:${x.gain}${x.muted ? 'M' : ''}${x.soloed ? 'S' : ''}`).join(' ');

test('M-2: EVERY Mixer-reachable state of 3 stems (gain 0/.3/.55/1 × mute × solo), every tap and hold: never silent after the gesture', () => {
  const names = ['guitar', 'bass', 'drums'];
  const vals = [];
  for (const g of [0, 0.3, 0.55, 1]) for (const m of [false, true]) for (const so of [false, true]) vals.push({ g, m, so });
  let gestures = 0;
  let rescued = 0;
  for (const a of vals) for (const b of vals) for (const c of vals) {
    const st = [a, b, c].map((v, i) => stem(names[i], { gain: v.g, muted: v.m, soloed: v.so }));
    for (const x of st)
      for (const [kind, f] of [['tap', tapOps], ['hold', longPressOps]]) {
        const ops = f(x, st);
        if (ops.length === 0) continue;
        gestures += 1;
        const after = applyOps(st, ops);
        if (!heard(st)) rescued += 1;
        assert.ok(heard(after), `${kind} ${x.name}: silent. before ${show(st)} -> after ${show(after)}`);
      }
  }
  assert.equal(gestures, 24576, 'every state and gesture was tried');
  assert.ok(rescued > 0, 'already-silent Mixer states were among them (the guard rescues them)');
});

test('M-2: a seeded random walk mixing Mixer changes (faders to 0, M, S) with pill gestures, over all six stems, is never silent after a pill gesture', () => {
  let seed = 9331;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  for (let run = 0; run < 1500; run += 1) {
    let m = mix();
    for (let step = 0; step < 14; step += 1) {
      const s = pick(m);
      if (rnd() < 0.5) {
        // A Mixer change: anything, including total silence.
        const r = rnd();
        const patch = r < 0.34 ? { gain: pick([0, 0.3, 0.55, 1]) } : r < 0.67 ? { muted: !s.muted } : { soloed: !s.soloed };
        m = m.map((x) => (x.name === s.name ? { ...x, ...patch } : x));
        continue;
      }
      const ops = rnd() < 0.7 ? tapOps(s, m) : longPressOps(s, m);
      const before = show(m);
      m = applyOps(m, ops);
      assert.ok(heard(m), `run ${run} step ${step}: silent after a pill gesture on ${s.name}. before ${before} -> after ${show(m)}`);
    }
  }
});

test('M-2: the guard\'s pieces, one case each', () => {
  // Other solos are ended (N2): bass soloed at 0%, drums soloed at 30%; tap drums.
  const a = mix({ bass: { soloed: true, gain: 0 }, drums: { soloed: true, gain: 0.3 } });
  let after = applyOps(a, tapOps(a[0], a));
  assert.ok(heard(after), show(after));
  // audible() honours solo (N3) and a 0% fader (N4).
  assert.equal(audible(mix({ guitar: { soloed: true, muted: true } }).map((x) => (x.name === 'guitar' ? x : { ...x, muted: false }))), false, 'a soloed muted stem silences everything');
  assert.equal(audible([stem('guitar', { gain: 0 })]), false, 'a 0% fader is silent');
  assert.equal(audible([stem('guitar', { gain: 0 }), stem('bass', { soloed: true, gain: 0 })]), false);
  // The net unmutes (N6): a soloed, muted stem with everything else muted; tap it.
  const b = mix({ guitar: { soloed: true, muted: true }, drums: { muted: true }, bass: { muted: true }, keys: { muted: true }, vocals: { muted: true }, other: { muted: true } });
  after = applyOps(b, tapOps(b[2], b));
  assert.ok(heard(after), `tap the soloed muted guitar: ${show(after)}`);
  assert.equal(after[2].muted, false);
  // The net fires for any silencing op, not only a mute (N8): un-soloing the only
  // audible solo while every other stem is at 0%.
  const c = mix({ guitar: { soloed: true }, drums: { gain: 0 }, bass: { gain: 0 }, keys: { gain: 0 }, vocals: { gain: 0 }, other: { gain: 0 } });
  after = applyOps(c, longPressOps(c[2], c));
  assert.ok(heard(after), `un-solo the only audible stem: ${show(after)}`);
});

// ── 27C PR-3 (review I3): the first-use hint and its session memory ─────────
test('PR-3: the hint copy and key are pinned; it describes the real tap cycle (lower, then mute) and the hold (solo, not loop)', () => {
  assert.equal(PILLS_HINT, 'Tap a part: quieter, then mute \u00b7 hold to solo');
  assert.match(PILLS_HINT, /hold to solo/);
  assert.doesNotMatch(PILLS_HINT, /loop/i, 'holding a section loops; holding a part solos');
  assert.deepEqual(longPressOps(stem('guitar')), [{ stem: 'guitar', soloed: true }], 'what the hint promises for a hold');
  assert.equal(PILLS_HINT_SEEN_KEY, 'sl.play.pillHintSeen.v1');
  // What it promises is what a tap does: 100% -> lower (30%) -> muted.
  let m = mix();
  m = applyOps(m, tapOps(m[2], m));
  assert.ok(m[2].gain < 1 && !m[2].muted, 'first tap: quieter');
  m = applyOps(m, tapOps(m[2], m));
  assert.equal(m[2].muted, true, 'second tap: mute');
});

test('PR-3: read/write the "seen" flag in sessionStorage; a missing, empty or throwing store never throws and shows the hint', () => {
  const mem = () => { const d = new Map(); return { getItem: (k) => (d.has(k) ? d.get(k) : null), setItem: (k, v) => d.set(k, String(v)), d }; };
  const s = mem();
  assert.equal(readPillHintSeen({ sessionStorage: s }), false, 'never tapped');
  writePillHintSeen({ sessionStorage: s });
  assert.equal(s.d.get('sl.play.pillHintSeen.v1'), '1');
  assert.equal(readPillHintSeen({ sessionStorage: s }), true);
  // Only "1" counts.
  s.setItem('sl.play.pillHintSeen.v1', 'true');
  assert.equal(readPillHintSeen({ sessionStorage: s }), false);
  // localStorage is not the store: the hint comes back in a new session.
  const local = mem();
  local.setItem('sl.play.pillHintSeen.v1', '1');
  assert.equal(readPillHintSeen({ localStorage: local }), false);
  // Private mode / sandboxed frames: every failure is swallowed.
  const boom = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.equal(readPillHintSeen({ sessionStorage: boom }), false);
  assert.doesNotThrow(() => writePillHintSeen({ sessionStorage: boom }));
  const getterThrows = Object.defineProperty({}, 'sessionStorage', { get() { throw new Error('SecurityError'); } });
  assert.equal(readPillHintSeen(getterThrows), false);
  assert.doesNotThrow(() => writePillHintSeen(getterThrows));
  for (const scope of [null, undefined, {}, { sessionStorage: null }, { sessionStorage: {} }]) {
    assert.equal(readPillHintSeen(scope), false);
    assert.doesNotThrow(() => writePillHintSeen(scope));
  }
});

test('PR-3 CSS: the hint hangs under the row (absolute, no height), small --text-label text, lets taps through, never lime or amber', () => {
  const css = readFileSync(join(WEB, 'src/components/play/PartPills.module.css'), 'utf8');
  const rule = (sel) => css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.[\]'=]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`))[1];
  assert.match(rule('.root'), /position:\s*relative/);
  const h = rule('.hint');
  assert.match(h, /position:\s*absolute/, 'out of flow: the chord stage keeps its height');
  assert.match(h, /top:\s*100%/, 'just under the pills');
  assert.match(h, /color:\s*var\(--text-label\)/, 'a small label uses --text-label (brand)');
  assert.match(h, /font-size:\s*12px/);
  assert.match(h, /line-height:\s*16px/, 'fits the 18px readout line it sits on');
  assert.match(h, /pointer-events:\s*none/);
  assert.match(h, /white-space:\s*nowrap/);
  // Same x as the loop readout it sits on (Transport .seek: padding 0 20px), so the line never jumps sideways.
  assert.match(h, /left:\s*20px;\s*right:\s*20px;/);
  assert.match(readFileSync(join(WEB, 'src/components/play/Transport.module.css'), 'utf8'), /\n\.seek \{\s*padding: 0 20px;/);
  // Landscape phones: no hint (review B1, it lay over the strip's hint, "+N more" and chips).
  const land = css.match(/@media \(max-height: 499px\) and \(min-width: 560px\) \{([\s\S]*?)\n\}/)[1];
  assert.match(land, /\.hint \{ display: none; \}/);
  assert.doesNotMatch(css.match(/@media \(max-width: 340px\) \{([\s\S]*?)\n\}/)[1], /\.hint/, 'no narrower inset at 320: 20px leaves 280px for 243px of text');
  assert.doesNotMatch(h, /--accent|--chord-now|#a3e635|#f59e0b|background/);
});

test('PR-3 CSS: six pills fit a 320px phone: at <= 340px the gutter is 12px and the gap 4px (6x44 + 5x4 + 2x12 = 308 <= 320), targets stay 44px', () => {
  const css = readFileSync(join(WEB, 'src/components/play/PartPills.module.css'), 'utf8');
  const block = css.match(/@media \(max-width: 340px\) \{([\s\S]*?)\n\}/);
  assert.ok(block, 'the <= 340px block exists');
  const pad = Number(block[1].match(/\.root \{ padding: 0 (\d+)px; \}/)[1]);
  const gap = Number(block[1].match(/\.row \{ gap: (\d+)px; \}/)[1]);
  assert.ok(6 * 44 + 5 * gap + 2 * pad <= 320, `six pills need ${6 * 44 + 5 * gap + 2 * pad}px`);
  // Pinned separately (review N2): 12px gutter, 4px gap.
  assert.equal(pad, 12, 'gutter 12px at <= 340px');
  assert.equal(gap, 4, 'gap 4px at <= 340px');
  assert.doesNotMatch(block[1], /min-width|height/, 'the 44x44 target is not touched');
  // Above 340px the wider spacing stays (6x44 + 5x6 + 2x16 = 326 <= 341).
  assert.ok(6 * 44 + 5 * 6 + 2 * 16 <= 341);
  // "Drums" clipped in a 46px pill at 13px (real Chromium): 12px (>= the 11px floor), no side padding.
  assert.match(block[1], /\.pill \{ padding: 0; \}/);
  assert.match(block[1], /\.name \{ font-size: 12px; \}/);
  // Landscape phones: the ~300px column at 667x375 holds six pills (6x44 + 5x4 + 2x4 = 292).
  const land = css.match(/@media \(max-height: 499px\) and \(min-width: 560px\) \{([\s\S]*?)\n\}/)[1];
  assert.match(land, /padding-left: 4px;\s*padding-right: 4px;/);
  assert.match(land, /\.row \{ gap: 4px; \}/);
  assert.match(land, /\.name \{ font-size: 12px; \}/);
});

test('#922 part 2 (option A\'): under 640px in landscape the right column is the six pills (274px) and the chord area pads 4px; nowhere else', () => {
  const Q = '@media (max-height: 499px) and (min-width: 560px) and (max-width: 639px)';
  const BLOCK = /@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g;
  const rulesIn = (block) => [...block.slice(block.indexOf('{') + 1, -1).matchAll(/([^{}]+)\{([^}]*)\}/g)].map((r) => [r[1].trim(), r[2].trim()]);
  const narrow = (css) => [...css.matchAll(BLOCK)].map((b) => b[0]).filter((b) => b.startsWith(`${Q} {`));
  // Player.module.css: one such block, the grid column and the chord padding only.
  const player = readFileSync(join(WEB, 'src/components/play/Player.module.css'), 'utf8');
  const p = narrow(player);
  assert.equal(p.length, 1, 'one <640 landscape block in Player.module.css');
  assert.deepEqual(rulesIn(p[0]), [
    ['.main', 'grid-template-columns: minmax(0, 1fr) 274px;'],
    ['.chords', 'padding-left: 4px; padding-right: 4px;'],
  ]);
  // It comes after the landscape block it narrows (same specificity: order wins).
  assert.ok(player.indexOf(p[0]) > player.indexOf('@media (max-height: 499px) and (min-width: 560px) {'));
  // PartPills.module.css: no side gutter and 2px gaps: 6 x 44 + 5 x 2 = 274.
  const pills = readFileSync(join(WEB, 'src/components/play/PartPills.module.css'), 'utf8');
  const q = narrow(pills);
  assert.equal(q.length, 1, 'one <640 landscape block in PartPills.module.css');
  assert.deepEqual(rulesIn(q[0]), [
    ['.root.root', 'padding-left: 0; padding-right: 0;'],
    ['.row', 'gap: 2px;'],
  ]);
  assert.ok(pills.indexOf(q[0]) > pills.indexOf('@media (max-height: 499px) and (min-width: 560px) {'));
  assert.equal(6 * 44 + 5 * 2, 274);
  // Outside that query the column split and the 16px chord padding are v3/main's.
  const pOut = player.replace(p[0], '');
  assert.match(pOut, /grid-template-columns: minmax\(0, 55fr\) minmax\(0, 45fr\);/);
  assert.doesNotMatch(pOut, /grid-template-columns:[^;]*274px/);
  assert.match(pOut, /padding: 6px 16px;\n\s*overflow-x: hidden;/);
  assert.doesNotMatch(pills.replace(q[0], ''), /gap:\s*2px/);
});

// Review R2 of #1109: on touch a tapped pill (or start-card part) must not stay lit, so every
// :hover rule in these files sits inside an @media block that requires (hover: hover).
for (const file of ['PartPills.module.css', 'StartCard.module.css']) {
  test(`${file}: every :hover rule is inside @media (hover: hover)`, () => {
    const css = readFileSync(join(WEB, 'src/components/play', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    let outside = '';
    let depth = 0;
    const stack = [];
    for (let i = 0; i < css.length; i++) {
      const ch = css[i];
      if (ch === '{') {
        const head = css.slice(Math.max(css.lastIndexOf('}', i - 1), css.lastIndexOf(';', i - 1), css.lastIndexOf('{', i - 1)) + 1, i);
        stack.push(/@media[^{]*\(hover:\s*hover\)/.test(head));
        depth++;
      } else if (ch === '}') {
        stack.pop();
        depth--;
      }
      if (!stack.includes(true)) outside += ch;
    }
    assert.equal(depth, 0, `${file}: unbalanced braces`);
    assert.ok(css.includes(':hover'), `${file}: no :hover rule at all`);
    assert.doesNotMatch(outside, /:hover/, `${file}: a :hover rule outside @media (hover: hover)`);
  });
}
