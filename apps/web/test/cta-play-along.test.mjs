// 27C PR-4 (review R01 C04 / I6): the home form's submit button says "Play along", the verb of
// the H1 "Paste a song. Play along.", and it stays the only BUTTON on the page with that
// accessible name. 27C PR-13 (Jon, 12-12): it is also the only button that SHOWS "Play along" (two
// buttons with one visible label leave a voice-control user saying "click Play along" with no way
// to pick). The demo card's button shows "Play the full song", and its accessible name starts with that
// label (WCAG 2.5.3, label in name) and names the song through a visually hidden span:
// "Play the full song — Lucky Ticket".
//
// Read from the server-rendered landing page (helpers/render-landing-page.mjs), so what is
// checked is what the page puts out, not a source string.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { landingPage, renderPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const page = await landingPage();
const html = page.html;

const decode = (s) =>
  s.replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;| /g, ' ');

/** Drop every element marked aria-hidden="true" (balanced tags of the same name). */
function dropHidden(inner) {
  let out = inner;
  for (;;) {
    const m = /<([a-z][a-z0-9]*)\b[^>]*\baria-hidden="true"[^>]*>/i.exec(out);
    if (!m) return out;
    const tag = m[1];
    if (m[0].endsWith('/>')) { out = out.slice(0, m.index) + out.slice(m.index + m[0].length); continue; }
    let depth = 1;
    const re = new RegExp(`<(/?)${tag}\\b[^>]*?(/?)>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let end = out.length;
    for (let t; (t = re.exec(out)); ) {
      if (t[2] === '/') continue;
      depth += t[1] ? -1 : 1;
      if (depth === 0) { end = re.lastIndex; break; }
    }
    out = out.slice(0, m.index) + out.slice(end);
  }
}

/** Every <button> in the render: its open tag, inner HTML, accessible name and visible text. */
function buttons(src) {
  const out = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
  for (let m; (m = re.exec(src)); ) {
    const attrs = m[1];
    const inner = m[2];
    const label = /\baria-label="([^"]*)"/.exec(attrs)?.[1];
    const text = (s) => decode(dropHidden(s).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const visibleInner = inner.replace(/<span class="sr-only">[\s\S]*?<\/span>/g, '');
    out.push({
      attrs,
      id: /\bid="([^"]*)"/.exec(attrs)?.[1] ?? null,
      testid: /\bdata-testid="([^"]*)"/.exec(attrs)?.[1] ?? null,
      hidden: /\shidden=""/.test(attrs),
      name: label !== undefined ? decode(label).trim() : text(inner),
      visible: text(visibleInner),
    });
  }
  return out;
}

const all = buttons(html);
const cta = all.find((b) => b.id === 'cta');
const demo = all.find((b) => b.testid === 'home-demo-play');

test('the home submit button says "Play along" (its name and its visible label)', () => {
  assert.ok(cta, 'no #cta button in the landing render');
  assert.equal(cta.name, 'Play along');
  assert.equal(cta.visible, 'Play along');
  assert.match(html, /<span class="cta-label" id="cta-label">Play along<\/span>/);
  assert.doesNotMatch(cta.attrs, /aria-label=/, 'an aria-label would freeze the name while the label shows progress');
  assert.doesNotMatch(page.textSpaced, /Separate and play/i, 'the old verb is back on the home page');
});

test('the CTA verb matches the H1 "Paste a song. Play along."', () => {
  assert.match(page.textSpaced, /Paste a song\. Play along\./);
  assert.ok(page.textSpaced.includes(`${cta.visible}.`));
});

test('the demo button shows "Play the full song" and is named "Play the full song — <song>"', () => {
  assert.ok(demo, 'no demo Play button in the landing render');
  assert.equal(demo.visible, 'Play the full song');
  assert.equal(demo.name, 'Play the full song — Lucky Ticket');
  assert.match(html, /data-testid="home-demo-play"[^>]*>[\s\S]*?Play the full song<span class="sr-only"> — Lucky Ticket<\/span><\/button>/);
  assert.doesNotMatch(demo.attrs, /aria-label=/, 'an aria-label would hide the visible label from the name source');
});

test('the demo button name starts with its visible label (WCAG 2.5.3 label in name)', () => {
  assert.ok(demo.visible.length > 0);
  assert.ok(demo.name.startsWith(demo.visible), `name "${demo.name}" does not start with the visible "${demo.visible}"`);
  assert.ok(demo.name.length > demo.visible.length, 'the name adds nothing beyond the visible label (no song)');
});

test('the hidden song text starts with a space, so a browser cannot split the label from its separator', () => {
  // Chromium puts a space before the absolutely positioned .sr-only span when it builds the name;
  // ": Lucky Ticket" became "Play the full song : Lucky Ticket" in j8 (CI, #921 first head). A span
  // that already starts with a space reads the same in the browser as in this render.
  const span = /data-testid="home-demo-play"[^>]*>[\s\S]*?<span class="sr-only">([\s\S]*?)<\/span><\/button>/.exec(html);
  assert.ok(span, 'no sr-only span in the demo button');
  assert.match(decode(span[1]), /^ \S/);
});

test('exactly one button on the home page is named "Play along", and that is the form submit', () => {
  const named = all.filter((b) => b.name.toLowerCase() === 'play along');
  assert.deepEqual(named.map((b) => b.id ?? b.testid), ['cta']);
  assert.notEqual(cta.name.toLowerCase(), demo.name.toLowerCase());
});

test('exactly one button SHOWS "Play along" (the form submit) and exactly one is named "Play the full song…" (the demo)', () => {
  // Voice control matches the visible label: no second button may show the CTA's words.
  const shown = all.filter((b) => /^play along\b/i.test(b.visible));
  assert.deepEqual(shown.map((b) => b.id ?? b.testid), ['cta']);
  const demoNamed = all.filter((b) => /^play the full song\b/i.test(b.name));
  assert.deepEqual(demoNamed.map((b) => b.id ?? b.testid), ['home-demo-play']);
});

test('the demo button keeps its busy text "Opening the player…" while the player loads', () => {
  const src = readFileSync(join(WEB, 'src/components/landing/HomeDemo.tsx'), 'utf8');
  assert.match(src, /\{busy \? 'Opening the player…' : <>Play the full song<span className="sr-only"> — \{MAIN_SONG\.title\}<\/span><\/>\}/);
});

test('the demo button name follows the song it opens (not a fixed title)', async () => {
  const variant = await renderPage('app/(landing)/page.tsx', {
    patch: (rel, src) => (rel.endsWith('components/landing/HomeDemo.tsx') ? src.replace('MAIN_SONG = DEMO_SONGS[0]', 'MAIN_SONG = DEMO_SONGS[2]') : src),
  });
  assert.notEqual(variant.html, html, 'the patch did not apply');
  const d = buttons(variant.html).find((b) => b.testid === 'home-demo-play');
  assert.equal(d.name, 'Play the full song — Offline');
  assert.equal(d.visible, 'Play the full song');
});

test('every "tap …" instruction on the home form names the button by its current label', () => {
  const sources = [
    readFileSync(join(WEB, 'src/components/landing/ToolForm.tsx'), 'utf8'),
    readFileSync(join(WEB, 'src/lib/upload-auth.ts'), 'utf8'),
  ].join('\n');
  const taps = [...sources.matchAll(/\b[Tt]ap ([A-Z][a-z]+(?: [a-z]+)*)\./g)].map((m) => m[1]);
  assert.ok(taps.length >= 3, `expected the 3 "tap Play along" sentences, found ${taps.length}`);
  // The form's buttons: the submit (Play along / Try again) and Paste ("tap Paste again").
  // ("Tap Try again to sign in." reads on past the button name, hence a prefix match.)
  for (const t of taps) assert.match(t, /^(Play along|Try again|Paste again)\b/, `"tap ${t}" names no button on the form`);
  assert.equal(taps.filter((t) => t === 'Play along').length, 3);
});
