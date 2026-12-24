// Slice 2a — the home page's live play-along demo (design v1.5 P4.1 item 2, P4.2).
//
// Rendered through the same real-page helper landing-copy uses (the whole module graph
// from app/(landing)/page.tsx, transpiled by the TypeScript compiler).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { landingPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(WEB, 'src/components/landing/HomeDemo.tsx'), 'utf8');
const LOADER = readFileSync(join(WEB, 'src/components/landing/demo-loader.ts'), 'utf8');
const page = await landingPage();
const html = page.html;

test('A4: the paste box comes first, then the demo — both in the hero, after the H1', () => {
  // Jon's J1 story (2026-11-20): on a phone the link box must be on the first screen, so the
  // tool now sits ABOVE the demo (it used to sit under it, with its button at y=958 on 844).
  const h1 = html.indexOf('id="h1"');
  const demo = html.indexOf('data-testid="home-demo"');
  const tool = html.indexOf('id="tool"');
  assert.ok(h1 > -1 && demo > -1 && tool > -1, 'h1, demo and tool must all render');
  assert.ok(h1 < tool && tool < demo, `order h1=${h1} tool=${tool} demo=${demo}`);
  assert.equal((html.match(/data-testid="home-demo"/g) ?? []).length, 1, 'the demo is shown once');
});

test('the card: the full song on the button, the other two demo songs as small choices, each opening on its own tap', () => {
  const start = html.indexOf('data-testid="home-demo"');
  const card = html.slice(start, html.indexOf('</section>', start));
  assert.match(card, /data-testid="home-demo-play"[^>]*>Play the full song</);
  assert.match(card, /role="group" aria-label="Play another demo song"/);
  const small = [...card.matchAll(/<button[^>]*class="demo-song"[^>]*data-testid="home-demo-song-([^"]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(small, [['im-asking-you', '“I’m Asking You”'], ['offline', '“Offline”']]);
  // A4: the demo is shown once, so the card does not link its stand-alone page (that page
  // stays in the sitemap and llms.txt).
  assert.doesNotMatch(html, /href="\/demo\/lucky-ticket"/, 'the stand-alone demo link is back');
});

test('a returning player with a last song (html.pick-up-expected, set before paint) gets one line, not the card', () => {
  assert.match(html, /<button[^>]*class="demo-line"[^>]*data-testid="home-demo-line"[^>]*>[\s\S]*?Try a demo song<\/button>/);
  const css = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8');
  assert.match(css, /^\.demo-line \{ display: none;/m, 'hidden for everybody else');
  assert.match(css, /^\.demo-line \{[^}]*min-height: 44px;/m);
  assert.match(css, /^\.pick-up-expected \.demo-card \{ display: none; \}$/m);
  assert.match(css, /^\.pick-up-expected \.demo-line \{ display: inline-flex; \}$/m);
});

test('P4.2: no player, no fetch and no audio in the server render; the player is a separate chunk', () => {
  assert.doesNotMatch(html, /data-testid="player"/);
  assert.doesNotMatch(html, /data-testid="home-demo-layer"/);
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /^import[^;]*DemoPlayerLayer/m, 'the player layer is statically imported');
  assert.doesNotMatch(code, /^import[^;]*(components\/play|jobs\/\[id\])/m, 'the player is statically imported');
  // The player's code and the demo ids are asked for in ONE place, and nothing asks for audio. Since
  // 30B's package E that place is demo-loader.ts (shared with the waiting page); this card only calls it.
  const loader = LOADER.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(code, /from '\.\/demo-loader'/);
  assert.equal((code.match(/fetch\(|import\(/g) ?? []).length, 0, 'the card asks for something itself again');
  const warm = /function warmUp\([\s\S]*?\n\}/.exec(loader)?.[0] ?? '';
  assert.match(warm, /import\('\.\/DemoPlayerLayer'\)/);
  assert.match(warm, /fetch\('\/api\/demos'[,)]/);
  assert.equal((loader.match(/fetch\(/g) ?? []).length, 1, 'a second fetch crept in');
  assert.equal((loader.match(/import\(/g) ?? []).length, 1);
  assert.doesNotMatch(loader, /^import(?!\s+type)[^;]*from/m, 'the loader statically imports something');
  for (const c of [code, loader]) assert.doesNotMatch(c, /\/stems|loadStems|requestManifestEarly/, 'the home page asks for audio before the tap');
});

test('one lime action per view (brand v2.3 A3): the demo Play is not btn-primary', () => {
  assert.match(html, /class="btn btn-secondary btn-play demo-play"/);
  const start = html.indexOf('data-testid="home-demo"');
  const demo = html.slice(start, html.indexOf('</section>', start));
  assert.doesNotMatch(demo, /btn-primary/);
});

const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;

test('pickDemoJob: the chosen song when the API has it; else the first playable demo; else null', async () => {
  const { pickDemoJob } = await import(
    'data:text/javascript;base64,' +
      Buffer.from(
        `export ${/export function pickDemoJob[\s\S]*?\n\}/.exec(toJs(LOADER))[0].replace(/^export /, '')}`,
      ).toString('base64')
  );
  const demos = [
    { id: 'a', slug: 'lucky-ticket' },
    { id: 'b', slug: 'offline' },
  ];
  assert.equal(pickDemoJob(demos, 'offline'), 'b');
  assert.equal(pickDemoJob(demos, 'im-asking-you'), 'a');
  assert.equal(pickDemoJob([{ id: 'z', slug: null }], 'lucky-ticket'), 'z');
  assert.equal(pickDemoJob([], 'lucky-ticket'), null);
});

test('the layer is portalled out of the page main and makes the rest of the page inert', () => {
  const layer = readFileSync(join(WEB, 'src/components/landing/DemoPlayerLayer.tsx'), 'utf8');
  assert.match(layer, /createPortal\(/);
  assert.match(layer, /setAttribute\('inert', ''\)/);
  // Signed out unless the opener says otherwise: the home card does not (main's behaviour), so its
  // back arrow says "Back to home"; only the waiting page (WaitDemo.tsx) opens it signed in.
  assert.match(layer, /\{ jobId, onClose, signedIn = false, backLabel, bar \}: DemoLayerProps/, 'the layer must say "Back to home"');
  assert.match(layer, /<JobView id=\{jobId\} signedIn=\{signedIn\}/);
  assert.match(SRC, /<Layer jobId=\{state\.jobId\} onClose=\{close\} \/>/, 'the home card opens the demo signed in');
  // Both pages that open a demo tell JobView so: it asks for the stem list at once.
  assert.match(layer, /<JobView [^>]*\sdemo\s*\/>/);
  assert.match(readFileSync(join(WEB, 'src/app/demo/[slug]/page.tsx'), 'utf8'), /<JobView [^>]*\sdemo\s*\/>/);
  assert.match(layer, /onBack=\{onClose\}/, 'the back arrow must close the layer in place');
});

test('the demo layer renders the bar it is handed', () => {
  const layer = readFileSync(join(WEB, 'src/components/landing/DemoPlayerLayer.tsx'), 'utf8');
  assert.match(layer, /\{hasBar \? <div className=\{styles\.bar\}>\{bar\}<\/div> : null\}/);
});
