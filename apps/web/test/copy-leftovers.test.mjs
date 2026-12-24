// Copy audit v1.3.1 leftovers (2026-11-14): CA-3 (F23), CA-7 (A-02), CA-8 (A-05/A-07),
// CA-9 (D-03), CA-11 (F72) and CA-15 (StartTrialButton). Each test pins one item so that
// reverting it goes red. The landing items read the RENDERED page, for the reasons given in
// test/helpers/render-landing-page.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { landingPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = (p) => join(WEB, 'src', p);
const read = (p) => readFileSync(SRC(p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    .outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
// lib/loops/availability.ts imports three names from ../retention.ts; the two hour/day numbers are
// read from the real file so the stub cannot drift (29C round 4).
const retentionStub = () => {
  const num = (name) => read('lib/retention.ts').match(new RegExp(`export const ${name} = (\\d+);`))[1];
  return `export const RETENTION_MS = {}; export const FREE_RETENTION_HOURS = ${num('FREE_RETENTION_HOURS')}; export const PAID_RETENTION_GRACE_DAYS = ${num('PAID_RETENTION_GRACE_DAYS')};`;
};

const RENDER = await landingPage();
const flatten = (s) => s.replace(/<[^>]*>/g, ' ').replace(/[\s ]+/g, ' ').trim();

const MAX_TRACK_SEC = Number(read('lib/play/types.ts').match(/export const MAX_TRACK_SEC = ([\d_]+)/)[1].replace(/_/g, ''));
const MAX_TRACK_MIN = Math.floor(MAX_TRACK_SEC / 60);

// ── CA-3 / F23 (Jon approved 2026-11-13, unblocked by #220) ─────────────────────────────

test('F23: the FAQ says who can fetch a job by its link, matching the privacy notice after #220', () => {
  const m = RENDER.html.match(/<summary>What happens to my files\?<\/summary>\s*<p>([\s\S]*?)<\/p>/);
  assert.ok(m, 'the rendered FAQ has no "What happens to my files?" entry');
  const answer = flatten(m[1]);
  // #841 r2: every new song is started from an account (uploads and links require sign-in).
  assert.match(answer, /You start a song from your account, and it opens only for your account\./);
  assert.doesNotMatch(answer, /without an account/);
  assert.doesNotMatch(answer, /Anyone with a job’s link can open it/, 'the pre-#220 sentence is gone');
  // The privacy notice says the same two things (its "Links to song pages" section).
  const privacy = flatten(read('app/(landing)/privacy/page.tsx'));
  assert.match(privacy, /Since December 2026 every song is started from an account\. A song started without an account before then is protected only by its link/);
  assert.match(privacy, /anyone holding the link can fetch its audio and stems, with no account at all/);
  assert.match(privacy, /A song you start while signed in can be opened only by your account\./);
});

// ── CA-7 / A-02: meta description length ────────────────────────────────────────────────

/** The `description:` template literal(s) of a metadata export, with their ${…} filled in. A
 *  description switched by the DB-17 chords flag (`CHORDS_LINE_SHOWN ? `…` : `…``, review round
 *  2) yields BOTH branches, so each must fit. */
const metaDescriptions = (rel) => {
  // A4: the switch is a runtime function now, so a switched description reads `… = (): string => chordsLineShown()\n ? `…` : `…`` (site.ts)
  // or a `get description() { return chordsLineShown() ? `…` : `…`; }` getter (pages.ts).
  const m = read(rel).match(/(?:\bdescription:|\bsiteDescription\s*=\s*\(\):\s*string\s*=>|\bget description\(\)\s*\{\s*return)\s*(?:chordsLineShown\(\)\s*\?\s*)?`([^`]*)`(?:\s*:\s*`([^`]*)`)?/);
  assert.ok(m, `${rel} has no template-literal metadata description`);
  return [m[1], m[2]].filter((x) => x !== undefined).map((lit) => {
    const fills = [...lit.matchAll(/\$\{([^}]*)\}/g)].map((x) => x[1].trim());
    for (const f of fills) assert.match(f, /^(?:MAX_TRACK_MIN|Math\.floor\(MAX_TRACK_SEC \/ 60\))$/, `${rel} fills ${f}`);
    return lit.replace(/\$\{[^}]*\}/g, String(MAX_TRACK_MIN));
  });
};

// The landing description now comes from the SEO page registry (#271), entry '/'. The root
// layout's default description moved to SITE_DESCRIPTION in lib/seo/site.ts (QA C-12, so the
// DB-17 chords switch reaches it); the layout must read it from there.
test('A-02: app/layout.tsx takes its default description from siteDescription()', () => {
  // A4: generateMetadata calls it, so the DB-17 runtime switch is read per request.
  const src = read('app/layout.tsx');
  assert.match(src, /import \{ siteDescription \} from '@\/lib\/seo\/site';/);
  assert.match(src, /\bdescription:\s*siteDescription\(\),/);
  assert.match(src, /export function generateMetadata\(\)/);
});
for (const rel of ['lib/seo/pages.ts', 'lib/seo/site.ts']) {
  test(`A-02: ${rel} meta description fits a search snippet (<= 160 characters)`, () => {
    for (const d of metaDescriptions(rel)) {
      assert.ok(d.length <= 160, `${d.length} characters: ${JSON.stringify(d)}`);
      assert.ok(d.length >= 70, `too short to describe the page: ${JSON.stringify(d)}`);
      assert.match(d, new RegExp(`Uses the first ${MAX_TRACK_MIN} minutes of any song`));
    }
  });
}

// ── CA-8 / A-05, A-07: the Cut instruction is said once, and it is true ───────────────
// Since #277 the job page shows no loops (Story 6.1): they live on /loops, reached by the
// "Download loops" nav item. So "press Cut below the player" is FALSE and must not come back.
// Since 2026-11-15 the landing is the Play along page only, so the one Cut instruction moved
// to the Download loops intro (components/loops/LoopsIntro.tsx) and the landing says none.

test('A-05/A-07: the landing no longer tells you to press Cut; the signed-out Download loops intro no longer carries a how-to (D4b)', async () => {
  for (const text of [RENDER.textSpaced, RENDER.textTight]) {
    assert.equal((text.match(/below the player/gi) ?? []).length, 0, 'the job page no longer shows loops (#277)');
    assert.equal((text.match(/press Cut/gi) ?? []).length, 0, 'the landing sells Play along only (2026-11-15)');
  }
  assert.ok(!/<section[^>]*id="loops"/.test(RENDER.html), 'the landing still has a #loops section');
  const intro = flatten(read('components/loops/LoopsIntro.tsx'));
  assert.equal((intro.match(/press Cut/gi) ?? []).length, 0, 'D4b: the ~40-word intro has no steps; Cut is explained on the signed-in page');
  assert.doesNotMatch(intro, /below the player/i);
});

// ── CA-9 / D-03: error-copy.ts is a straight-quote file ─────────────────────────────────

test('D-03: lib/error-copy.ts has no curly apostrophes among its straight-quoted strings', () => {
  const src = read('lib/error-copy.ts');
  assert.doesNotMatch(src, /[‘’]/, 'use a straight apostrophe in a double-quoted string');
  assert.match(src, /"You've used this month's allowance on your plan\./);
  assert.match(src, /"We couldn't finish this song\. Try another file\."/);
});

// ── CA-11 / F72: RATE_LIMITED says which of its two causes refused you ─────────────────

const ERRCOPY = await import(dataUrl(toJs(read('lib/error-copy.ts'))));

test('F72: the two RATE_LIMITED sentences exist, differ, and do not borrow each other\'s reason', () => {
  const per = ERRCOPY.RATE_LIMITED_PER_CLIENT_MSG;
  const ceiling = ERRCOPY.RATE_LIMITED_SPEND_CEILING_MSG;
  assert.equal(per, "You're sending requests too fast. Wait a minute and try again.");
  assert.notEqual(per, ceiling);
  assert.doesNotMatch(per, /capacity|busy|on our end/i);
  assert.doesNotMatch(ceiling, /too fast|going a bit fast|you've hit/i);
  assert.match(ceiling, /on our end/);
  assert.doesNotMatch(ceiling, /on our side/, 'brand tone: "on our end"');
  assert.match(ceiling, /not something you did/i);
});

test('F72: no route or player still sends the old two-causes-in-one sentence', () => {
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(?:ts|tsx)$/.test(n)) files.push(p);
    }
  };
  walk(SRC(''));
  for (const f of files) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /going a bit fast/, `${f} still says "going a bit fast"`);
  }
});

test('F72: the stems route literal is the per-client sentence from error-copy.ts', () => {
  const m = read('app/api/jobs/[id]/stems/route.ts').match(/const RATE_LIMIT_MSG = "([^"]*)";/);
  assert.ok(m, 'the stems route keeps its RATE_LIMIT_MSG literal');
  assert.equal(m[1], ERRCOPY.RATE_LIMITED_PER_CLIENT_MSG);
});

test('F72: admission.ts routes the spend ceiling to its own result, not the per-client one', () => {
  const src = read('lib/admission.ts');
  assert.match(src, /spendCeilingUsd\(\)\) return SPEND_CEILING;/);
  assert.match(src, /reason: 'spend_ceiling',\s*message: RATE_LIMITED_SPEND_CEILING_MSG/);
  assert.match(src, /reason: 'per_client',\s*message: RATE_LIMITED_PER_CLIENT_MSG/);
});

// ── CA-15: StartTrialButton.tsx had no caller and is deleted ────────────────────────────

test('CA-15: StartTrialButton.tsx is gone and nothing imports it', () => {
  assert.equal(existsSync(SRC('app/trial/StartTrialButton.tsx')), false);
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(?:ts|tsx)$/.test(n)) files.push(p);
    }
  };
  walk(SRC(''));
  for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), /import[^;]*StartTrialButton/, f);
});

// ── #498: the tone guide no longer approves "tracks" as the limits / billing unit ──────

test('#498: BRAND-TONE.md counts songs for limits and billing, and no longer lists "free tracks this month"', () => {
  const tone = readFileSync(join(WEB, '..', '..', 'docs', 'seo', 'BRAND-TONE.md'), 'utf8');
  assert.doesNotMatch(tone, /free tracks this month|\d+ tracks a month|one uploaded track/);
  assert.match(tone, /\| \*\*song\*\* \|[^\n]*"5 songs a month", "free songs this month"/);
  assert.match(tone, /\| \*\*track\*\* \| Never the unit for limits or billing/);
});

// ── #512: the "track" leftovers #503 missed (credits copy, tone-guide error example, SEO plan) ──
// Noun-only: "song" is the unit for limits and billing (BRAND-TONE.md glossary, #497/#498).
// The numbers, prices and plan names in these sentences are pinned unchanged.

test('#512: the pricing Credits lede counts one uploaded song, not a track', () => {
  const src = read('app/pricing/page.tsx');
  assert.match(
    src,
    /<p className="pr-lede">Once your monthly songs are used up, one credit covers one uploaded song on the Free plan\. Credits never expire\.<\/p>/,
  );
  assert.doesNotMatch(src, /uploaded track/);
});

test('#512: the credit-pack receipt note counts one uploaded song, not a track (rendered)', async () => {
  const sharedUrl = dataUrl(toJs(read('lib/emails/templates/shared.ts')));
  const js = toJs(read('lib/emails/templates/receipt.ts'))
    .replace(/from ['"]@\/lib\/billing\/types['"]/g, `from '${dataUrl('export {};')}'`)
    .replace(/from ['"]\.\/shared['"]/g, `from '${sharedUrl}'`);
  const { renderReceipt } = await import(dataUrl(js) + '#512');
  const pack = renderReceipt({ amount_cad_cents: 500, plan_or_pack_label: '20 credits', invoice_url: null, kind: 'credit_pack', paid_on: '2026-11-13T10:00:00Z' });
  assert.match(pack.text, /Credits never expire\. Each one covers one uploaded song on the Free plan, once your monthly songs are used up\./);
  assert.doesNotMatch(pack.text + pack.html, /uploaded track/);
});

test('#512: BRAND-TONE.md error examples say "song", in both places', () => {
  const tone = readFileSync(join(WEB, '..', '..', 'docs', 'seo', 'BRAND-TONE.md'), 'utf8');
  const example = '"This song is too short or has no steady beat. Try a longer song with a clear beat."';
  assert.equal(tone.split(example).length - 1, 2, 'rule 2 "Name one cause" + the Errors row of the tone table');
  assert.doesNotMatch(tone, /This track is too short|Try a longer track/);
});

test('#512: SEO-AIO-PLAN.md states our free limit in songs (§2 A3, §4.0 rule, §4.2 fact table)', () => {
  const plan = readFileSync(join(WEB, '..', '..', 'docs', 'seo', 'SEO-AIO-PLAN.md'), 'utf8');
  assert.match(plan, /Ours, free: six stems, including guitar and keys; also 5 songs a month, the same cap/);
  assert.match(plan, /"free: 5 songs a month", "six stems free"/);
  assert.match(plan, /\| Free limits \| \*\*5 songs a calendar month\*\*/);
  assert.doesNotMatch(plan, /\d+ tracks a month|\| Free limits \| \*\*\d+ tracks/);
});

// ── #554: tester-facing "track" leftovers (QA-02, 24A prod QA 2026-11-29) ───────────────
// The beta copy rule is "songs" (#512/#530). Noun-only: numbers, limits and plan names are
// pinned unchanged. "track" meaning a lane (the chord track, the mixer's CSS track) stays.

const SAYS_554 = [
  // [file, the new sentence that must be there, the old sentence that must not]
  ['app/(landing)/terms/page.tsx', 'A longer song is trimmed on our end to its', 'A longer track is trimmed'],
  ['components/landing/ToolForm.tsx', "setLive('Still checking that song, one moment.');", 'checking that track'],
  ['components/landing/ToolForm.tsx', "? 'Checking the song\\u2026'", 'Checking the track'],
  ['lib/upload-duration.ts', '`This song is longer than ${MAX_UPLOAD_MIN} minutes \\u2014 we\\u2019ll use the first ${MAX_UPLOAD_MIN} minutes.`', 'This track is longer'],
  ['lib/account-usage.ts', '`${p.used} of ${p.quota} monthly songs used`', 'Tracks this month'],
  ['lib/job-label.ts', "return { text: 'Your song', isSource: false };", 'Your track'],
  ['components/play/Mixer.tsx', "'Unavailable — this stem was not produced for this song.'", 'not produced for this track'],
  ['components/play/Transport.tsx', "hint: 'No song loaded'", 'No track loaded'],
  ['components/play/Player.tsx', "'Play along is not available for this song — no play-along audio was kept for it.'", 'not available for this track —'],
];

for (const [rel, now, was] of SAYS_554) {
  test(`#554: ${rel} says "song": ${String(now).slice(0, 60)}`, () => {
    const src = read(rel);
    if (typeof now === 'string') assert.ok(src.includes(now), `${rel} lost: ${now}`);
    else assert.match(src, now);
    if (typeof was === 'string') assert.ok(!src.includes(was), `${rel} still says: ${was}`);
    else assert.doesNotMatch(src, was);
  });
}

test('#554: the chord-unavailable lines say "song", with the minute cap unchanged', async () => {
  const src = read('components/ChordOverlay.helpers.ts');
  const body = src.slice(src.indexOf('export function unavailableMessage'), src.indexOf('export function completedJobStatus') + 1200);
  assert.ok(body.length > 1200, 'unavailableMessage / completedJobStatus not found');
  const strings = [...body.matchAll(/(['`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map((m) => m[2]);
  assert.ok(strings.some((x) => x === 'Chords aren\\u2019t available for this song: chord detection supports songs up to ${MAX_TRACK_MIN} minutes. Your stems and loops are unaffected.'));
  assert.ok(strings.some((x) => x === 'Chords aren\\u2019t available for this song: it\\u2019s too short for chord detection. Your stems and loops are unaffected.'));
  assert.ok(strings.some((x) => x.startsWith('Chord detection didn\\u2019t return a result for this song. This is usually on our end rather than your song,')));
  assert.ok(strings.some((x) => x.startsWith('Chord detection wasn\\u2019t run for this song.')));
  assert.ok(strings.some((x) => x.startsWith('No chords are available for this song. Chord detection works on songs up to ${MAX_TRACK_MIN} minutes')));
  assert.ok(strings.includes('No chords were detected in this song.'));
  for (const x of strings) assert.doesNotMatch(x, /\btracks?\b/i, `a chord-status line still says track: ${x}`);
});

// ── #561: the tester-visible "track" #554 left (Player errors, media title, JobView, trim, loops) ──
// Noun-only. Each entry is [file, a sentence that must be there, text that must be gone].

const SAYS_561 = [
  ['components/play/Player.tsx', "'This browser could not decode this song’s audio. '", 'decode this track'],
  ['components/play/Player.tsx', "'We separated this song but could not prepare its audio for play along. ' +\n  'To retry, add the song again on the home page with the same stems and loop length. '", 'add the track again on the home page with'],
  ['components/play/Player.tsx', "'To retry, add the song again on the home page. It counts as a new song.'", 'It counts as a new track'],
  ['components/play/Player.tsx', "holds this song’s audio, so play along ", 'holds this track'],
  ['components/play/Player.tsx', "'Our storage would not hand over this song’s audio files, so play along cannot start. '", 'hand over this track'],
  ['components/play/Player.tsx', "'This song’s audio files arrived empty or incomplete, so play along cannot start. '", 'This track’s audio files'],
  ['components/play/Player.tsx', "'We could not load the audio for this song. Reload the page to try again.'", 'audio for this track'],
  ['components/play/Player.tsx', "'Our server could not start play along for this song. This is on our end, not your connection. '", 'start play along for this track'],
  ['components/play/Player.tsx', "NOT_FOUND: 'This song is no longer available. On Free, files are deleted after 24 hours.'", 'This track is no longer'],
  ['components/play/Player.tsx', '${list} ${verb} not available for this song. Every other stem still plays.', 'not available for this track. Every'],
  ['components/play/Player.tsx', "MEDIA_FALLBACK_TITLE = 'Your song';", "'Your track'"],
  ['app/jobs/[id]/JobView.tsx', "so we don't know where your song is. \"", 'know where your track is'],
  ['app/jobs/[id]/JobView.tsx', "'song is. It may well be fine, and this is our fault, not your connection. '", "'track is. It may well"],
  ['app/jobs/[id]/JobView.tsx', '`Your song has been waiting in line for more than', 'Your track has been waiting'],
  ['app/jobs/[id]/JobView.tsx', '`Your song stopped making progress more than', 'Your track stopped making'],
  ['app/jobs/[id]/JobView.tsx', 'or start over with the song.', 'start over with the track'],
  ['lib/input-trim.ts', 'return `Using the first ${used} of this song.`;', 'of this track'],
  ['lib/input-trim.ts', 'of a ${clock(Math.ceil(sourceSec))} song.`', '} track.`'],
];

for (const [rel, now, was] of SAYS_561) {
  test(`#561: ${rel} says "song": ${now.replace(/\s+/g, ' ').slice(0, 56)}`, () => {
    const src = read(rel);
    assert.ok(src.includes(now), `${rel} lost: ${now}`);
    assert.ok(!src.includes(was), `${rel} still says: ${was}`);
  });
}

test('#561: the loops-closed explanations say a restart "counts as a new song", all three', () => {
  const src = read('lib/loops/availability.ts');
  assert.equal(src.split('It counts as a new song.').length - 1, 3);
  assert.doesNotMatch(src, /new track/);
});

test('#561: no tester-visible string in the player, job page, trim note or loops copy says "track" for the song', () => {
  // A string literal / template line with the word, outside comments. "chord track" (a lane) is allowed;
  for (const rel of ['components/play/Player.tsx', 'app/jobs/[id]/JobView.tsx', 'lib/input-trim.ts', 'lib/loops/availability.ts']) {
    const lines = read(rel).split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (!/\btracks?\b/i.test(line)) return;
      if (/chord track/i.test(line)) return;
      assert.fail(`${rel}:${i + 1} still says "track": ${line.trim()}`);
    });
  }
});

test('#561: the trim note and the player strings, rendered', async () => {
  const { trimNote } = await import(dataUrl(toJs(read('lib/input-trim.ts'))));
  assert.equal(trimNote(300, 372), 'Using the first 5:00 of a 6:12 song.');
  assert.equal(trimNote(300, null), 'Using the first 5:00 of this song.');
  const js = toJs(read('lib/loops/availability.ts')).replace(/from ['"]\.\.\/retention\.ts['"]/, `from '${dataUrl(retentionStub())}'`);
  const { LOOPS_CLOSED_COPY } = await import(dataUrl(js) + '#561');
  assert.equal(Object.values(LOOPS_CLOSED_COPY).length, 3);
  for (const v of Object.values(LOOPS_CLOSED_COPY)) {
    assert.doesNotMatch(v, /\btrack\b/i);
    assert.match(v, /It counts as a new song\./);
  }
});

// ── #561 round 2: whole-sentence pins (R1 mutants hit the sentences NEXT to the changed noun) ──
// Each message is read from the source with the TypeScript parser and compared in full, so a
// dropped or reworded sentence ("Try again in a moment." -> "Try again later.") goes red too.

const constText = (rel, name) => {
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const ev = (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
    if (ts.isParenthesizedExpression(n)) return ev(n.expression);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return ev(n.left) + ev(n.right);
    throw new Error(`${rel}: ${name} is not a plain string`);
  };
  let out;
  sf.forEachChild((st) => {
    if (!ts.isVariableStatement(st)) return;
    for (const d of st.declarationList.declarations) if (d.name.getText() === name) out = ev(d.initializer);
  });
  assert.ok(out !== undefined, `${rel} has no const ${name}`);
  return out;
};

const PLAYER_MESSAGES_561 = {
  UNDECODABLE_MESSAGE: 'This browser could not decode this song’s audio. Update it to the latest version, or open this page in Chrome.',
  NO_STEMS_MESSAGE: 'Play along is not available for this song — no play-along audio was kept for it.',
  ENCODE_FAILED_MESSAGE:
    'We separated this song but could not prepare its audio for play along. To retry, add the song again on the home page. It counts as a new song.',
  ENCODE_FAILED_FREE_RETRY_MESSAGE:
    'We separated this song but could not prepare its audio for play along. To retry, add the song again on the home page with the same stems and loop length. That retry is on us: it does not use up another song.',
  FETCH_NETWORK_MESSAGE:
    'Your browser could not reach the storage that holds this song’s audio, so play along cannot start. Check your connection and try again. If it keeps happening on a working connection, the fault is on our end.',
  FETCH_HTTP_MESSAGE: 'Our storage would not hand over this song’s audio files, so play along cannot start. Try again in a moment.',
  FETCH_BODY_MESSAGE: 'This song’s audio files arrived empty or incomplete, so play along cannot start. Try again.',
  GENERIC_LOAD_MESSAGE: 'We could not load the audio for this song. Reload the page to try again.',
  MANIFEST_SERVER_ERROR_MESSAGE:
    'Our server could not start play along for this song. This is on our end, not your connection. Try again in a moment.',
  MANIFEST_UNREACHABLE_MESSAGE: 'We could not reach our servers to start play along. Check your connection and try again.',
  MEDIA_FALLBACK_TITLE: 'Your song',
};
for (const [name, text] of Object.entries(PLAYER_MESSAGES_561)) {
  test(`#561: Player.tsx ${name} is exactly: ${text.slice(0, 48)}…`, () => {
    assert.equal(constText('components/play/Player.tsx', name), text);
  });
}

test('#561: Player.tsx NOT_FOUND and the degraded-stem line are whole sentences', () => {
  const src = read('components/play/Player.tsx');
  assert.ok(src.includes("NOT_FOUND: 'This song is no longer available. On Free, files are deleted after 24 hours.',"));
  assert.ok(src.includes('return `${list} ${verb} not available for this song. Every other stem still plays.`;'));
  assert.ok(src.includes(`: \`\${pretty.slice(0, -1).join(', ')} and \${pretty[pretty.length - 1]}\`;`), 'the plural joiner');
  assert.ok(src.includes('"You\'re sending requests too fast. Wait a minute and reload.",'));
});

test('#561: JobView.tsx trouble and stall messages are whole sentences', () => {
  const src = read('app/jobs/[id]/JobView.tsx');
  const lines = [
    `? "This page couldn't reach the server for the last few tries, so we don't know where your song is. " +`,
    `'It may well be fine. Check your connection and try again.'`,
    ": `Our server answered the last few tries with an error (${trouble.status}), so we don't know where your ` +",
    `'song is. It may well be fine, and this is our fault, not your connection. ' +`,
    `'We are still checking in the background.'}`,
    '? `Your song has been waiting in line for more than ${minutes(QUEUED_STALL_MS)} minutes and nothing has picked it up.`',
    ': `Your song stopped making progress more than ${minutes(ACTIVE_STALL_MS)} minutes ago.`}{\' \'}',
    'It may still finish, so you can check again, or start over with the song.',
    "<h1 style={{ margin: '0 0 8px', fontSize: 'var(--text-xl)' }}>This is taking too long</h1>",
    "<h1 style={{ margin: '0 0 8px', fontSize: 'var(--text-xl)' }}>We can&apos;t get an update right now</h1>",
  ];
  for (const l of lines) assert.ok(src.includes(l), `JobView.tsx lost: ${l}`);
});

test('#561: the loops-closed explanations are whole sentences', async () => {
  const js = toJs(read('lib/loops/availability.ts')).replace(/from ['"]\.\.\/retention\.ts['"]/, `from '${dataUrl(retentionStub())}'`);
  const { LOOPS_CLOSED_COPY } = await import(dataUrl(js) + '#561-whole');
  assert.equal(
    LOOPS_CLOSED_COPY.expired,
    'Loops can only be cut while a song is kept: within 24 hours of splitting it on Free, or while it is in your Pro or Studio library. This song is past that, so its audio has been deleted on our end. To get its loops, start the song again. It counts as a new song.',
  );
  assert.equal(
    LOOPS_CLOSED_COPY.not_found,
    'We could not find that song. On Free, a song’s audio is deleted 24 hours after it is split, so it may be older than that, or the link may be wrong. To get its loops, start the song again. It counts as a new song.',
  );
  assert.equal(
    LOOPS_CLOSED_COPY.no_stems,
    'This song’s stems were not kept, so its loops cannot be cut. To get its loops, start the song again. It counts as a new song.',
  );
});

test('#561: the chord timeline hint says "Whole song", and the browser journey asserts the same noun', () => {
  const src = read('components/ChordOverlay.tsx');
  assert.ok(src.includes('`Whole song (${formatTime(dur)}) shown · zoom in for detail`'));
  assert.ok(!src.includes('Whole track'));
  const j3 = readFileSync(join(WEB, '..', '..', 'packages', 'web-browser-gate', 'journeys', 'j3-job-states.mjs'), 'utf8');
  assert.ok(j3.includes('/not available for this song/.test(degraded)'), 'j3 degraded-stem journey pins the new sentence');
  assert.ok(!j3.includes('not available for this track'));
});
