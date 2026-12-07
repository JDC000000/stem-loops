// Privacy copy gate.
//
// The reason this PR exists: the previous privacy notice named Replicate, R2, Fly, Vercel,
// Supabase, Sentry and a proxy — and omitted every processor added since. Audio was being
// sent to Klangio with no disclosure at all, and the account path reached hCaptcha, Google,
// Stripe and Resend undisclosed. A gate that lets a processor be dropped again silently is
// worth nothing, so EVERY name in PROCESSORS is asserted — see that list for why asserting
// only the new ones was itself an overclaim.
//
// Asserted on RENDERED OUTPUT in both normalisations, plus `metadata`. See
// test/helpers/render-landing-page.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPage } from './helpers/render-landing-page.mjs';
import { assertNoBannedClaims, assertSays, section, phrase, PROCESSORS } from './legal-copy-shared.mjs';

const PRIVACY = 'app/(landing)/privacy/page.tsx';

test('privacy: the four banned sentences match nothing in text or metadata', async () => {
  assertNoBannedClaims(assert, await renderPage(PRIVACY), 'privacy');
});

test('privacy: each processor still has an entry in the "Who else handles it" list', async () => {
  const page = await renderPage(PRIVACY);
  // SCOPED TO THE LIST, not to the page. Checking the whole page was a FALSE GREEN for two
  // of these: "Supabase" and "Google" also appear in the "Your account" bullet, so deleting
  // their processor entries left the suite green with the disclosure gone. Only R2 was
  // killed, because it is named nowhere else. Scope is what makes this assertion mean
  // "the entry exists" instead of "the word occurs somewhere".
  const list = section(page, 'Who else handles it', 'We don');
  assert.ok(list.textSpaced.length > 200, 'the processor list section was not found at all');
  for (const [name, why] of PROCESSORS) {
    assertSays(assert, list, name, `privacy processor list [${why}]`);
  }
  // The proxy is deliberately unnamed in the copy ("a proxy provider"), so it is pinned by
  // its sentence rather than by a vendor name.
  assertSays(assert, list, 'proxy provider', 'privacy processor list [downloader/ytdlp_client.py]');
});

test('privacy: Vercel Web Analytics is disclosed in the processor list, as one whole line (2A)', async () => {
  const page = await renderPage(PRIVACY);
  // src/components/SiteAnalytics.tsx loads it on every route; lib/analytics.ts is what makes
  // "anonymous" and "no cookies" true (no cookies set by the script, URLs sent without the
  // query string, event props a closed non-personal list). Scoped to the list and pinned
  // whole, so dropping "uses no cookies" or the disclosure itself is a red test.
  const list = section(page, 'Who else handles it', 'We don');
  const line =
    'Vercel Web Analytics counts visits and page views, and a few actions such as playing a demo song. ' +
    'It is anonymous and uses no cookies.';
  assert.match(list.textSpaced, phrase(line), 'privacy (tags\u2192space): the analytics line changed');
  assert.match(list.textTight, phrase(line), 'privacy (tags\u2192nothing): the analytics line changed');
  // The short version's promise stays true with it on.
  assertSays(assert, page, 'No ads, no tracking cookies, nothing sold.', 'privacy');
});

test('privacy: the account-rule fragments are still present', async () => {
  const page = await renderPage(PRIVACY);
  // #836 / #841 r2 (Jon, 2026-12-07): starting a job (upload or link) requires sign-in.
  assertSays(assert, page, 'You need a free account to start a job, to open the player with your own songs and to reach your results.', 'privacy');
  assert.doesNotMatch(page.textSpaced, /You can start a job without an account/);
  assertSays(assert, page, 'The demo songs open without signing in.', 'privacy');
});

test('privacy: the job-link fragments are the un-overstated ones', async () => {
  const page = await renderPage(PRIVACY);
  // THIS TEST USED TO PIN THE FALSE VERSION. It required the words "and an account", which
  // made a true sentence un-shippable until the gate was changed — the worst shape a gate
  // can take. What is actually true (SEC-1, src/lib/job-access.ts):
  //   - src/app/jobs/[id]/page.tsx redirects a signed-out visitor. That is the PAGE only.
  //   - api/jobs/[id], .../stems and .../play-chords enforce OWNERSHIP: a job with a user_id
  //     is served to that user alone (404 otherwise). A job with user_id NULL (started
  //     without an account) has no owner, so its link is its only credential.
  //   - Presigned file URLs already handed out cannot be recalled, and last up to 24 hours.
  // test/job-access-routes.test.mjs runs the real routes; this test pins what the page SAYS.
  assertSays(assert, page, 'Since December 2026 every job is started from an account.', 'privacy');
  assertSays(assert, page, 'protected only by its link', 'privacy');
  assertSays(assert, page, 'with no account at all', 'privacy');
  assertSays(assert, page, 'can be opened only by your account', 'privacy');
  assertSays(assert, page, 'cannot be recalled once issued', 'privacy');
});

test('privacy: the 24-hour deletion sentence names the chord track, as a whole sentence', async () => {
  const page = await renderPage(PRIVACY);
  // PIN THE SENTENCE, not a fragment. The next test asserts only 'deleted after 24 hours',
  // which survives deleting "the estimated chord track" — the clause PR #214 made true by
  // sweeping jobs/<id>/play.chords.json with the rest. A fragment-presence assertion is not a
  // gate. Scoped to the "How long" section and ^/$-anchored on BOTH normalisations, so a
  // sentence that merely contains these words elsewhere, or one with the clause removed,
  // does not satisfy it. The 'i' flag is dropped: casing is part of the sentence.
  // Phase B, B1: the library paragraph follows these two (pinned whole in the next test).
  const how = section(page, 'How long', 'Your song library outlives that');
  // 2026-11-15 (Jon): the 24 h sentence now names WHO it applies to, and the paid library
  // follows it. Pinned whole, both paragraphs, so dropping Free's exactness or the paid
  // grace terms is a red test. The rule itself: lib/retention.ts JOB_RETAINED_UNTIL_SQL.
  // Its one other branch, is_demo (migration 040), keeps the operator's own demo songs
  // (docs/legal/demo-songs-rights.md) and no user's content, so this sentence is unchanged;
  // no application path sets is_demo on a user's job.
  const sentence =
    'How long Uploaded files, fetched audio, stems, loops, the estimated chord track and the job\u2019s own row are deleted after 24 hours. ' +
    'That is the Free plan, and every job started without an account. On Pro and Studio, the songs in your account are kept instead, as your library: ' +
    'while your subscription is active (including up to 7 days while a failed renewal payment is retried), and for 30 days after it ends. ' +
    'Then they are deleted the same way. A song you start after your plan has ended is deleted after 24 hours.';
  const re = new RegExp(`^${phrase(sentence).source}\\s*$`);
  assert.match(how.textSpaced.trim(), re, 'privacy (tags\u2192space): the 24-hour sentence changed');
  assert.match(how.textTight.trim(), re, 'privacy (tags\u2192nothing): the 24-hour sentence changed');
});

test('privacy (Phase B, PB-1): the library and set lists outlive the 24 hours, as a whole paragraph', async () => {
  const page = await renderPage(PRIVACY);
  const lib = section(page, 'Your song library outlives that', 'Account details are not');
  const para =
    'Your song library outlives that. For a song you started while signed in, we keep its link (or file name), ' +
    'title, video id, BPM and key, and when you first added it, after its audio is deleted, so it stays in your library marked \u201cAudio expired\u201d ' +
    'and you can make it again. Nothing made from the audio is kept. That record stays until you remove the song ' +
    'from your library or delete your account. Set lists you make (their names and the songs in them) are kept ' +
    'until you delete them or your account.';
  const re = new RegExp(`^${phrase(para).source}\\s*$`);
  assert.match(lib.textSpaced.trim(), re, 'privacy: the library retention paragraph changed');
  assertSays(assert, page, 'your song library keeps its link or file name, title, BPM and key until you remove it or delete your account', 'privacy');
  assertSays(assert, page, 'It also removes your song library and your set lists.', 'privacy');
  // Kept unchanged (PB-1): the saved chord corrections disclosure.
  assertSays(assert, page, 'Chord corrections you save', 'privacy');
});

test('privacy: a fragment of each known 24-hour survivor is still present', async () => {
  const page = await renderPage(PRIVACY);
  assertSays(assert, page, 'deleted after 24 hours', 'privacy');
  // apps/worker/src/worker/cleanup.py deletes exactly three things: the R2 objects, `loops`,
  // and the `jobs` row (cascading `job_events`) — plus a prune of `upload_rate_events`. It
  // touches NOTHING else. An earlier cut of this page disclosed only the job shell, which is
  // one of three survivors.
  //
  // 1. the shell, when a FK refuses the delete — credit_consumption ON DELETE RESTRICT
  //    (migration 013:246) or chord_edits (migration 025:39, no ON DELETE clause).
  assertSays(assert, page, 'charged a credit', 'privacy');
  assertSays(assert, page, 'the stems and loop length you chose', 'privacy');
  // _anonymise_job does NOT blank klangio_job_id (migration 030) — a pointer into a third
  // party that holds the audio. The copy named only the Replicate reference before.
  assertSays(assert, page, 'including the one held by Klangio', 'privacy');
  // 2. chord_edits itself, which the retention sweep never touches. Its only erase path is
  //    account deletion (delete_chord_edits_for_user, migration 031). It stores track_hash,
  //    the time range, original_label (what we estimated) and corrected_label — so the
  //    earlier blanket "what we estimated from it is removed" was FALSE for this row.
  assertSays(assert, page, 'Chord corrections you save', 'privacy');
  assertSays(assert, page, 'until you delete your account', 'privacy');
  // 3. usage_events (job_id ON DELETE SET NULL, never swept) and fetch_attempts (never
  //    swept; holds a sha256 of the video id, not the URL). Neither was disclosed at all.
  assertSays(assert, page, 'Counters and diagnostics', 'privacy');
  assertSays(assert, page, 'one-way hash of the video id', 'privacy');
  // usage_events also records refunds (Stripe event + charge ids) and an account-deletion
  // audit row; six INSERTs across five files. None writes a file name, link or audio.
  assertSays(assert, page, 'refunded', 'privacy');
  assertSays(assert, page, 'that an account was deleted', 'privacy');
});

test('privacy: metadata is the privacy metadata, not another page’s', async () => {
  const page = await renderPage(PRIVACY);
  assert.match(page.metaSpaced, /What stem-loops stores, for how long, and who processes it\./);
  assert.match(page.metaSpaced, /\/privacy/);
});

test('privacy (B-8w): Klangio is named as Klangio GmbH, Germany, with what it actually receives', async () => {
  // apps/worker/src/worker/pipeline.py: _maybe_run_chord_recognition -> _choose_chord_input sends
  // ONE file built from the separated stems (default: keys + guitar + other, plus bass, mixed;
  // or a single keys/guitar/other stem under CHORDS_STEM). vocals and drums are never
  // candidates (_HARMONIC_STEMS / _MIX_EXTRA_STEMS). Pinned whole, in the processor list, in
  // both normalisations, so dropping the company, the country or the vocal/drum exclusion is red.
  const page = await renderPage(PRIVACY);
  const list = section(page, 'Who else handles it', 'We don');
  const line =
    'Klangio (Klangio GmbH, Germany) estimates the chords. We send them one audio file made from the ' +
    'instrument stems of your song; the vocal and drum stems are never sent.';
  assert.match(list.textSpaced, phrase(line), 'privacy (tags→space): the Klangio line changed');
  assert.match(list.textTight, phrase(line), 'privacy (tags→nothing): the Klangio line changed');
  // The old wording said the audio itself went to Klangio; the original is never sent.
  assert.doesNotMatch(page.textSpaced, /Klangio\S*\s*estimates the chords\.\s*Your audio is sent to them too/);
});

test('privacy (B-8w): the Klangio claim matches the worker code (vocals/drums never chord input)', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'worker', 'src', 'worker', 'pipeline.py'), 'utf8');
  assert.match(src, /^_HARMONIC_STEMS = \("keys", "guitar", "other"\)$/m);
  assert.match(src, /^_MIX_EXTRA_STEMS = \("bass",\)$/m);
  // The only production call to the chord provider passes the file _choose_chord_input chose.
  assert.match(src, /stem_name, audio_path = chosen[\s\S]*?\.recognize\(\s*_Path\(audio_path\), stem=stem_name/);
  assert.equal([...src.matchAll(/\.recognize\(/g)].length, 1, 'a second chord-provider call site: re-check the Klangio line');
});
