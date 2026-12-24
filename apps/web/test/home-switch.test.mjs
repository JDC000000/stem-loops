// 29C home switch (components/landing/HomeSwitch.tsx, lib/home-switch.ts): Jon approved the mockup
// 2026-12-22 (/mnt/project-files/29C/what-do-you-play-2026-12-22/, frames B0 and B1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { landingPage, renderPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const lib = await import('../src/lib/home-switch.ts');
const { chordAscii } = await import('../src/lib/play/notation.ts');
const SRC = readFileSync(join(WEB, 'src/components/landing/HomeSwitch.tsx'), 'utf8');
const page = await landingPage();
const html = page.html;
const off = await renderPage('app/(landing)/page.tsx', { env: { CHORDS_CLAIMS: 'off' } });

/** The switch's own markup: from its element to the button for the full song. */
const card = (h) => {
  const a = h.indexOf('data-testid="home-switch"');
  assert.ok(a > -1, 'the switch renders');
  return h.slice(a, h.indexOf('data-testid="home-demo-play"', a));
};

test('order on a phone: H1, the paste form, then the one demo card with the switch in it', () => {
  const at = (s) => html.indexOf(s);
  const [h1, tool, demo, sw, full] = [at('id="h1"'), at('id="tool"'), at('data-testid="home-demo"'), at('data-testid="home-switch"'), at('data-testid="home-demo-play"')];
  assert.ok(h1 > -1 && h1 < tool && tool < demo && demo < sw && sw < full, `h1=${h1} tool=${tool} demo=${demo} switch=${sw} full=${full}`);
  assert.equal((html.match(/data-testid="home-switch"/g) ?? []).length, 1);
  assert.equal((html.match(/data-testid="home-demo"/g) ?? []).length, 1);
});

test('the card: kicker, song, what it is, and the switch with vocals ON first', () => {
  const c = card(html);
  assert.match(c, /Try it · no account needed/);
  assert.match(c, />Lucky Ticket</);
  assert.match(c, /The Royal Sundowners · the chorus, on repeat/);
  assert.match(c, /role="group" aria-label="Vocals"/);
  assert.match(c, /aria-pressed="true" data-testid="home-switch-vocals-on"[^>]*>Vocals on</);
  assert.match(c, /aria-pressed="false" data-testid="home-switch-vocals-off"[^>]*>Vocals off</);
  assert.doesNotMatch(c, /role="radio/, 'two pressed buttons, not a radiogroup without arrow keys');
  assert.match(c, /aria-label="Play the chorus"/);
  assert.match(c, /<span aria-live="polite">Press play, then flip the switch\.<\/span>/);
  assert.doesNotMatch(c, /<a\b/, 'no link: the button for the full song is right under it');
});

test('nothing loads until Play: no audio element, no clip URL in the page, the clips are fetched in the tap', () => {
  const c = card(html);
  assert.doesNotMatch(html, /audio\/home-switch|<audio/);
  assert.doesNotMatch(c, /\.m4a/);
  assert.match(SRC, /const play = useCallback\(async \(\) => \{/);
  assert.match(SRC, /new AC\(\)/);
  // The AudioContext is created in the tap handler only, never at render or in an effect.
  assert.equal((SRC.match(/new AC\(\)/g) ?? []).length, 1);
  assert.doesNotMatch(c, /aria-busy/);
});

test('brand: lime stays with the paste button, amber only on the sounding chord (none before Play)', () => {
  const c = card(html);
  assert.doesNotMatch(c, /btn-primary|accent/);
  assert.doesNotMatch(c, /aria-current/, 'no chord is "now" before Play');
  const css = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8');
  const block = css.slice(css.indexOf('/* 29C home switch'));
  for (const [, sel, body] of block.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/--accent\b(?!-)/.test(body)) assert.match(sel, /focus-visible/, `${sel.trim()} uses lime`);
    if (/--chord-now/.test(body)) assert.equal(sel.trim(), '.switch-chords li[aria-current="true"]');
  }
  assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ''), /transition|animation/, 'no motion');
});

test('chords ON: the strip shows the first four chords of the loop; chords OFF: no strip and no chord word', () => {
  assert.match(card(html), /data-testid="home-switch-chords"[^>]*>\s*<li>A<\/li><li>Em7<\/li><li>A<\/li><li>Em7<\/li>/);
  const c = card(off.html);
  assert.doesNotMatch(c, /home-switch-chords|chord/i);
  assert.doesNotMatch(c, /Em7|Gmaj7|Dmaj7/);
});

test('the loop is eight bars at 102 bpm, and the chord timeline is the demo song\'s own', () => {
  assert.ok(Math.abs(lib.SWITCH_LOOP_SEC - 18.8235) < 0.001);
  const seq = lib.SWITCH_CHORDS;
  assert.equal(seq[0][0], 0);
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i][0] > seq[i - 1][0] && seq[i][0] < lib.SWITCH_LOOP_SEC);
  for (const [, h] of seq) assert.ok(chordAscii(h), `${h} spells`);
  // Each chord matches the demo's chord track at that point of the chorus (110.885 s on).
  const fx = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords/lucky-ticket.json'), 'utf8'));
  const at = (t) => fx.segments.find((s) => s.start_sec <= t && t < s.end_sec)?.label;
  for (const [t, h] of seq.slice(1)) assert.equal(at(110.885229433112 + t + 0.1), h, `chord at ${t}s`);
});

test('chordIndexAt follows the loop and wraps', () => {
  assert.equal(lib.chordIndexAt(0), 0);
  assert.equal(lib.chordIndexAt(2.5), 1);
  assert.equal(lib.chordIndexAt(18), lib.SWITCH_CHORDS.length - 1);
  assert.equal(lib.chordIndexAt(lib.SWITCH_LOOP_SEC + 2.5), 1);
  assert.equal(lib.chordIndexAt(-0.01), lib.SWITCH_CHORDS.length - 1);
});

test('the line under the switch says what you hear, in plain words, with no banned phrase', () => {
  assert.equal(lib.switchLine('idle', 'off'), 'Press play, then flip the switch.');
  assert.equal(lib.switchLine('paused', 'on'), 'Press play, then flip the switch.');
  assert.match(lib.switchLine('playing', 'off'), /^Vocals off: that’s the band without the singer\. Sing along with them\./);
  assert.match(lib.switchLine('playing', 'on'), /^Vocals on: the whole band\./);
  const all = [lib.SWITCH_KICKER, lib.SWITCH_KICKER_SIGNED_IN, lib.SWITCH_FACTS, lib.SWITCH_ERROR, ...['idle', 'playing'].flatMap((p) => ['on', 'off'].map((g) => lib.switchLine(p, g)))].join(' ');
  assert.doesNotMatch(all, /downloader|stem separator|\brip\b|unlimited|stem loops|Stem Loops/i);
});

test('the switch changes gain on one clock (no restart), and a hidden tab pauses', () => {
  assert.match(SRC, /linearRampToValueAtTime\(v, t \+ FADE_SEC\)/);
  assert.match(SRC, /s\.loop = true/);
  assert.match(SRC, /s\.start\(startAt, SWITCH_PAD_SEC\)/, 'both clips start at the same audio time, past the pad');
  assert.match(SRC, /s\.loopStart = SWITCH_PAD_SEC;/);
  assert.match(SRC, /s\.loopEnd = Math\.min\(buf\.duration, SWITCH_PAD_SEC \+ SWITCH_LOOP_SEC\);/);
  assert.match(SRC, /visibilitychange/);
});

test('the two clips ship, cut from the same stems, small enough for a phone', () => {
  for (const url of Object.values(lib.SWITCH_CLIPS)) {
    const f = join(WEB, 'public', url);
    assert.ok(existsSync(f), `${url} is missing`);
    const kb = statSync(f).size / 1024;
    assert.ok(kb > 50 && kb < 450, `${url} is ${kb.toFixed(0)} KB`);
  }
  assert.ok(existsSync(join(WEB, 'public/audio/home-switch/README.md')), 'how the clips were cut');
});

test('the demo card tells the switch it is opening the full player, first thing in its open()', () => {
  const demo = readFileSync(join(WEB, 'src/components/landing/HomeDemo.tsx'), 'utf8');
  assert.match(demo, /const open = useCallback\(async \(song: DemoSong, from: HTMLButtonElement\) => \{\s*(\/\/[^\n]*\n\s*)*window\.dispatchEvent\(new Event\(DEMO_OPEN_EVENT\)\);/);
  assert.match(demo, /import \{ DEMO_OPEN_EVENT \} from '@\/lib\/home-switch';/);
  assert.equal(lib.DEMO_OPEN_EVENT, 'stem-loops:demo-open');
});
