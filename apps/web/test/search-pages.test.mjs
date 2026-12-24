// Search-only pages (/compare/moises, /compare/chordify, /practice/bass; Jon 2026-12-22: use them
// for search, "Don't show any of those pages"). Rendered for real (test/helpers/render-landing-page.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPage } from './helpers/render-landing-page.mjs';
import { PUBLIC_PAGES } from '../src/lib/seo/pages.ts';
import { compile, toMarkup } from './helpers/render-chrome.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src');
const PAGES = {
  moises: 'app/(landing)/compare/moises/page.tsx',
  chordify: 'app/(landing)/compare/chordify/page.tsx',
  bass: 'app/(landing)/practice/bass/page.tsx',
};
const PATHS = ['/compare/moises', '/compare/chordify', '/practice/bass'];
const ON = { CHORDS_CLAIMS: undefined };
const OFF = { CHORDS_CLAIMS: 'off' };
const BANNED = [/youtube downloader/i, /stem separator/i, /\brip\b/i, /\bunlimited\b/i, /\$\s?\d/, /C\$/, /US\$/,
  // plan numbers without a currency sign (pricing copy is money class; it lives on /pricing)
  /\b\d+\s+songs?\b/i, /\b(?:a|per)\s+(?:month|year)\b/i, /\/mo\b/i];

const on = {};
for (const [k, f] of Object.entries(PAGES)) on[k] = await renderPage(f, { env: ON });

test('each page: one h1, the demo link and Create account, top and bottom, and no lime button', () => {
  for (const [k, r] of Object.entries(on)) {
    assert.equal((r.html.match(/<h1[\s>]/g) ?? []).length, 1, k);
    for (const id of ['sp-cta-top', 'sp-cta-bottom']) {
      const block = r.html.split(`data-testid="${id}"`)[1]?.split('</p>')[0] ?? '';
      assert.match(block, /href="\/demo\/lucky-ticket"[^>]*>[\s\S]*Play the demo/, `${k} ${id}`);
      assert.match(block, /href="\/signup"[^>]*>Create account/, `${k} ${id}`);
    }
    assert.doesNotMatch(r.html, /btn-primary/, `${k}: lime is for Play only, and these are links`);
  }
});

test('each page: brand words, no prices (pricing copy lives on /pricing), stem-loops written lower case', () => {
  for (const [k, r] of Object.entries(on)) {
    const text = `${r.textSpaced} ${r.metaSpaced}`;
    for (const re of BANNED) assert.doesNotMatch(text, re, `${k} matches ${re}`);
    assert.doesNotMatch(text, /Stem[- ]Loops|STEM-LOOPS|stemloops/, k);
    assert.match(r.html, /href="\/pricing"/, `${k}: the free question points to /pricing`);
  }
});

test('comparison pages: every competitor fact is sourced to its listing, with the date checked', () => {
  for (const [k, url] of [['moises', 'https://apps.apple.com/us/app/id1515796612'], ['chordify', 'https://apps.apple.com/us/app/id1073624757']]) {
    const r = on[k];
    assert.match(r.html, /data-testid="sp-table"/, k);
    const src = r.html.split('data-testid="sp-source"')[1]?.split('</p>')[0] ?? '';
    assert.ok(src.includes(`href="${url}"`), `${k}: source link`);
    assert.match(src, /checked December 2026/, k);
  }
  assert.doesNotMatch(on.bass.html, /sp-table|Moises|Chordify/, 'the bass page names no competitor');
});

test('DB-17 switch off: no chord claim on Moises or bass, and Chordify is unpublished', async () => {
  for (const k of ['moises', 'bass']) {
    const r = await renderPage(PAGES[k], { env: OFF });
    assert.doesNotMatch(`${r.textSpaced} ${r.metaSpaced}`, /chord/i, k);
  }
  const saved = process.env.CHORDS_CLAIMS;
  try {
    process.env.CHORDS_CLAIMS = 'off';
    const p = PUBLIC_PAGES.find((x) => x.path === '/compare/chordify');
    assert.equal(p.published, false);
    for (const x of PUBLIC_PAGES.filter((y) => y.path === '/compare/moises' || y.path === '/practice/bass')) assert.doesNotMatch(x.description, /chord/i, x.path);
  } finally {
    if (saved === undefined) delete process.env.CHORDS_CLAIMS; else process.env.CHORDS_CLAIMS = saved;
  }
});

test('registry: in the sitemap list, out of /llms.txt', () => {
  for (const path of PATHS) {
    const p = PUBLIC_PAGES.find((x) => x.path === path);
    assert.ok(p, path);
    assert.equal(p.published, true, path);
    assert.equal(p.llms, false, path);
  }
});

test('linked from nowhere: no file under src/ other than the pages and the registry names these paths', () => {
  const allowed = new Set([
    'lib/seo/pages.ts',
    'components/search/SearchPage.tsx', // names them in comments only; the rendered check below covers its links
    ...Object.values(PAGES).map((f) => f),
  ]);
  const hits = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { walk(full); continue; }
      if (!/\.(tsx?|mjs|css|md)$/.test(name)) continue;
      const rel = relative(SRC, full);
      if (allowed.has(rel)) continue;
      const s = readFileSync(full, 'utf8');
      for (const path of PATHS) if (s.includes(path)) hits.push(`${rel}: ${path}`);
    }
  })(SRC);
  assert.deepEqual(hits, []);
  for (const [k, r] of Object.entries(on)) for (const path of PATHS) assert.ok(!r.html.includes(`href="${path}"`), `${k} links to ${path}`);
});

test('DB-17 switch off: /compare/chordify is not served (notFound), not only unpublished', async () => {
  await assert.rejects(renderPage(PAGES.chordify, { env: OFF }), (e) => /NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/.test(String(e?.digest ?? e?.message ?? e)));
});

test('every branch of the copy: links FAQ on and off, chords on and off, all free of banned words and prices', async () => {
  const [url] = compile(['components/search/SearchPage.tsx']);
  const mod = await import(url);
  const { FaqItem } = await import(compile(['components/landing/faq.tsx'])[0]);
  const React = (await import('react')).default;
  for (const key of ['moises', 'chordify', 'bass']) {
    for (const chords of [true, false]) {
      for (const links of [true, false]) {
        const c = mod.searchPageContent(key, { chords, links });
        const faq = await Promise.all(c.faq.map((e) => toMarkup(React.createElement(FaqItem, { entry: e }))));
        const text = [c.h1, c.lead, ...(c.table?.rows.flat() ?? []), ...(c.whoFor ?? []), ...c.steps.items, faq.join(' ')].join(' ');
        const where = `${key} chords=${chords} links=${links}`;
        for (const re of BANNED) assert.doesNotMatch(text, re, `${where} matches ${re}`);
        if (!chords && key !== 'chordify') assert.doesNotMatch(text, /chord/i, where);
        assert.equal(c.faq.some((e) => e.id === 'sp-links'), links, `${where}: the song-link question follows the flag`);
        // Speed is Beta everywhere else on the site (what-you-get.ts, faq.tsx): say so here too.
        for (const m of text.matchAll(/75%[^.]*/g)) assert.match(m[0], /Beta/, `${where}: ${m[0]}`);
        // Fairness: never a bare "No" for the other app; "Not listed" when its listing is silent.
        for (const row of c.table?.rows ?? []) assert.notEqual(row[2].trim().toLowerCase(), 'no', `${where}: ${row[0]}`);
      }
    }
  }
});

test('linked from nowhere, rendered: the home page, /help, /privacy and /terms (and the shared header and footer) emit no link to these pages', async () => {
  for (const f of ['app/(landing)/page.tsx', 'app/(landing)/help/page.tsx', 'app/(landing)/privacy/page.tsx', 'app/(landing)/terms/page.tsx']) {
    // (/pricing is an async server component that reads the DB: the helper cannot render it; the header and footer it shares are covered here.)
    const r = await renderPage(f);
    assert.doesNotMatch(r.html, /href="(?:https?:\/\/[^"]*)?\/(?:compare|practice)\//, f);
  }
});

test('competitor columns are pinned to what 29G checked on the listings (December 2026): any edit needs a recheck', async () => {
  const mod = await import(compile(['components/search/SearchPage.tsx'])[0]);
  const col = (k) => mod.searchPageContent(k, { chords: true, links: true }).table.rows.map((r) => `${r[0]}: ${r[2]}`);
  // Our own column too: each cell was checked against the player (the Mix sheet's Mute and slider, the Speed button's Beta).
  const ours = (k) => mod.searchPageContent(k, { chords: true, links: true }).table.rows.map((r) => `${r[0]}: ${r[1]}`);
  assert.deepEqual(ours('moises'), ['Made for: Practicing one song at a time', 'Chords in time: Yes, with the next chord shown', 'Loop a section: Hold a section to loop it', 'Turn your instrument down: Yes: mute it, or lower its volume']);
  assert.deepEqual(ours('chordify'), ['Chords in time: Yes', 'Mute guitar, keep the band: Yes', 'Slow down, same pitch: Yes, 90% or 75% (Beta)', 'Loop the tricky section: Yes']);
  for (const k of ['moises', 'chordify', 'bass']) assert.doesNotMatch(JSON.stringify(mod.searchPageContent(k, { chords: true, links: true })), /in a minute|instantly|seconds/i, `${k}: no speed promise (/help: "usually a few minutes")`);
  assert.deepEqual(col('moises'), [
    'Made for: Musicians',
    'Chords in time: Yes, chord detection',
    'Loop a section: Yes, loops detected song sections',
    'Turn your instrument down: Yes, separates many instruments',
  ]);
  assert.deepEqual(col('chordify'), [
    'Chords in time: Yes, animated for guitar, piano and ukulele',
    'Mute guitar, keep the band: Not listed',
    'Slow down, same pitch: Premium',
    'Loop the tricky section: Premium',
  ]);
  assert.equal(mod.COMPETITOR_FACTS_CHECKED, 'December 2026');
});
