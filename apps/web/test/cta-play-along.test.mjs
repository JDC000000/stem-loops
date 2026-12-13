// 27C PR-4 (review R01 C04 / I6): the home form's submit button says "Play along", the verb of
// the H1 "Paste a song. Play along.", and it stays the only BUTTON on the page with that
// accessible name. The demo card's own Play button shows the same short text, so its name
// carries the song ("Play along to Lucky Ticket") through a visually hidden span.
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

test('the demo Play button shows "Play along" but is named for its song', () => {
  assert.ok(demo, 'no demo Play button in the landing render');
  assert.equal(demo.visible, 'Play along');
  assert.equal(demo.name, 'Play along to Lucky Ticket');
  assert.match(html, /data-testid="home-demo-play"[^>]*>[\s\S]*?Play along<span class="sr-only"> to Lucky Ticket<\/span><\/button>/);
});

test('exactly one button on the home page is named "Play along", and that is the form submit', () => {
  const named = all.filter((b) => b.name.toLowerCase() === 'play along');
  assert.deepEqual(named.map((b) => b.id ?? b.testid), ['cta']);
  assert.notEqual(cta.name.toLowerCase(), demo.name.toLowerCase());
});

test('the demo button name follows the chosen song (not a fixed title)', async () => {
  const variant = await renderPage('app/(landing)/page.tsx', {
    patch: (rel, src) => (rel.endsWith('components/landing/HomeDemo.tsx') ? src.replace('useState<DemoSong>(DEMO_SONGS[0])', 'useState<DemoSong>(DEMO_SONGS[2])') : src),
  });
  assert.notEqual(variant.html, html, 'the patch did not apply');
  const d = buttons(variant.html).find((b) => b.testid === 'home-demo-play');
  assert.equal(d.name, 'Play along to Offline');
  assert.equal(d.visible, 'Play along');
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
