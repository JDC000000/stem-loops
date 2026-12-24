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
  // #836 / #841 r2 (Jon, 2026-12-07): starting a song (upload or link) requires sign-in.
  // D11 (#837 round 2): "song", not "job" (the /terms account rule says the same thing).
  assertSays(assert, page, 'You need a free account to start a song, to open the player with your own songs and to reach your results.', 'privacy');
  assert.doesNotMatch(page.textSpaced, /You can start a (?:job|song) without an account/);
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
  assertSays(assert, page, 'Since December 2026 every song is started from an account.', 'privacy');
  assertSays(assert, page, 'until the song is deleted', 'privacy');
  assertSays(assert, page, 'its link behaves as if the song did not exist', 'privacy');
  assertSays(assert, page, 'protected only by its link', 'privacy');
  assertSays(assert, page, 'with no account at all', 'privacy');
  assertSays(assert, page, 'can be opened only by your account', 'privacy');
  assertSays(assert, page, 'cannot be recalled once issued', 'privacy');
});

test('privacy: the deletion sentence (7 days Free, 24 hours without an account) names the chord track, as a whole sentence', async () => {
  const page = await renderPage(PRIVACY);
  // PIN THE SENTENCE, not a fragment. The next test asserts only 'deleted after 24 hours',
  // which survives deleting "the estimated chord track" — the clause PR #214 made true by
  // sweeping jobs/<id>/play.chords.json with the rest. A fragment-presence assertion is not a
  // gate. Scoped to the "How long" section and ^/$-anchored on BOTH normalisations, so a
  // sentence that merely contains these words elsewhere, or one with the clause removed,
  // does not satisfy it. The 'i' flag is dropped: casing is part of the sentence.
  // Phase B, B1: the library paragraph follows these two (pinned whole in the next test).
  const how = section(page, 'How long', 'Your song library outlives that');
  // 2026-11-15 (Jon): the 24 h sentence now names WHO it applies to (2026-12-23: Free signed in is
  // 7 days = FREE_RETENTION_HOURS from FREE_7D_CUTOVER; without an account, or before it, 24 h), and the paid library
  // follows it. Pinned whole, both paragraphs, so dropping Free's exactness or the paid
  // grace terms is a red test. The rule itself: lib/retention.ts JOB_RETAINED_UNTIL_SQL.
  // Its one other branch, is_demo (migration 040), keeps the operator's own demo songs
  // (docs/legal/demo-songs-rights.md) and no user's content, so this sentence is unchanged;
  // no application path sets is_demo on a user's job.
  const sentence =
    'How long Uploaded files, fetched audio, stems, loops, the estimated chord track and our processing record for the song are deleted after 7 days. Copies of a shared set that other people saved can keep some of this for longer; see \u201cLinks to song pages\u201d below. ' +
    'That is the Free plan, for a song you start while signed in from 24 December 2026. A song started without an account, or before that day, is deleted after 24 hours. ' +
    'On Pro and Studio, the songs in your account are kept instead, as your library: ' +
    'while your subscription is active (including up to 7 days while a failed renewal payment is retried), and for 30 days after it ends. ' +
    'Then they are deleted the same way. A song you start after your plan has ended is deleted after 7 days.';
  const re = new RegExp(`^${phrase(sentence).source}\\s*$`);
  assert.match(how.textSpaced.trim(), re, 'privacy (tags\u2192space): the 24-hour sentence changed');
  assert.match(how.textTight.trim(), re, 'privacy (tags\u2192nothing): the 24-hour sentence changed');
});

test('privacy (Phase B, PB-1): the library and set lists outlive the 24 hours, as a whole paragraph', async () => {
  const page = await renderPage(PRIVACY);
  const lib = section(page, 'Your song library outlives that', 'If you rename the parts');
  const para =
    'Your song library outlives that. For a song you started while signed in, we keep its link (or file name), ' +
    'which YouTube video a link points to, title, BPM and key, and when you first added it, after its audio is deleted, so it stays in your library marked \u201cAudio expired\u201d ' +
    'and you can make it again. Nothing made from the audio is kept in your library. That record stays until you remove the song ' +
    'from your library or delete your account. Set lists you make (their names and the songs in them) are kept ' +
    'until you delete them or your account.';
  const re = new RegExp(`^${phrase(para).source}\\s*$`);
  assert.match(lib.textSpaced.trim(), re, 'privacy: the library retention paragraph changed');
  assertSays(assert, page, 'your song library keeps its link or file name, title, BPM and key until you remove it or delete your account', 'privacy');
  // Migration 053: the names an owner gives a song's parts.
  assertSays(assert, page, 'If you rename the parts of a song you own, we save those names with your account. They are deleted when the song is deleted or when you delete your account.', 'privacy');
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
  // Since #1133 nobody chooses stems or a loop length (the home form asks for all six and the
  // API's default 4 bars; /loops offers no choice), but both columns are still kept on the shell
  // (requested_stems, loop_length_bars: _anonymise_job blanks neither).
  assertSays(assert, page, 'a link, which stems were asked for and the loop length, the progress trace', 'privacy');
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
  assertSays(assert, page, 'one-way hash that identifies the video, never the address you pasted', 'privacy');
  // usage_events also records refunds (Stripe event + charge ids) and an account-deletion
  // audit row; six INSERTs across five files. None writes a file name, link or audio.
  assertSays(assert, page, 'refunded', 'privacy');
  assertSays(assert, page, 'that an account was deleted', 'privacy');
  // The failed-link give-back keeps this hash (30B item 8).
  assertSays(assert, page, 'we keep a one-way hash of your account and that link, so that one link earns one upload', 'privacy');
});

test('privacy: metadata is the privacy metadata, not another page’s', async () => {
  const page = await renderPage(PRIVACY);
  assert.match(page.metaSpaced, /What stem-loops stores, for how long, and who processes it\./);
  assert.match(page.metaSpaced, /\/privacy/);
});

test('privacy (B-8w): our own server estimates the chords; Klangio GmbH, Germany, stays named with what it received and until when', async () => {
  // apps/worker/src/worker/pipeline.py: _maybe_run_chord_recognition -> _choose_chord_input sends
  // ONE file built from the separated stems (default: keys + guitar + other, plus bass, mixed;
  // or a single keys/guitar/other stem under CHORDS_STEM). vocals and drums are never
  // candidates (_HARMONIC_STEMS / _MIX_EXTRA_STEMS). Pinned whole, in the processor list, in
  // both normalisations, so dropping the company, the country or the vocal/drum exclusion is red.
  const page = await renderPage(PRIVACY);
  const list = section(page, 'Who else handles it', 'We don');
  const line =
    'We estimate the chords on our own server. Until 1 December 2026 Klangio (Klangio GmbH, Germany) did this: ' +
    'we sent them one audio file made from the instrument stems of a song, never the vocal or drum stems.';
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

test('privacy: play activity is named, and what it says matches the table (user_id unlinked on account deletion)', async () => {
  const page = await renderPage(PRIVACY);
  const line =
    'Play activity, kept without a time limit: when a song was played and for how long, whether it was one of our demo songs, and which ' +
    'practice tools were used. We use it to see what helps people practise. It is linked to your account when you are signed in, ' +
    'until you delete the account, and otherwise to a code made from your IP address that changes every week. Never the song’s name.';
  const ip =
    'A code made from your IP address, used to limit how often one visitor can do something, and to count people who play ' +
    'without signing in. We store the code (a keyed hash), not the IP itself.';
  assert.match(page.textSpaced, phrase(ip), 'the two uses of the IP hash (jobs.client_ip_hash; practice_events.anon_hash)');
  assert.doesNotMatch(page.textSpaced, /used only to rate-limit/);
  assert.match(page.textSpaced, phrase(line));
  assert.match(page.textSpaced, /Four other things outlive those times:/);
  const list = page.html.split('Four other things outlive')[1].split('</ul>')[0];
  assert.equal([...list.matchAll(/<li>/g)].length, 4, 'the count in the sentence');
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'worker', 'migrations', '046_v3_practice_events.sql'), 'utf8');
  assert.match(sql, /user_id\s+uuid[^,]*ON DELETE SET NULL/);
});

// D11 (design audit #12; #837 round 2): the user-facing copy says "song" (or "upload"), never
// "job", and names no song or job IDs. The meaning is unchanged: each identifier the page
// disclosed is still disclosed, as a "reference number" or by what it identifies.
test('privacy (D11): no "job" and no song/job IDs in the rendered text or metadata, chords on and off', async () => {
  for (const env of [{}, { CHORDS_CLAIMS: 'off' }]) {
    const page = await renderPage(PRIVACY, { env });
    for (const [name, text] of [['textSpaced', page.textSpaced], ['textTight', page.textTight], ['meta', page.metaSpaced]]) {
      assert.doesNotMatch(text, /\bjobs?\b/i, `${JSON.stringify(env)} ${name}: says "job"`);
      assert.doesNotMatch(text, /\bIDs?\b/i, `${JSON.stringify(env)} ${name}: names an ID`);
    }
    // The disclosures the IDs carried, as they now read (meaning kept).
    for (const s of [
      'Your recent songs. Your browser keeps a list of reference numbers for your recent songs (local storage plus a small signed cookie; each one is dropped once its song is deleted, and the cookie expires 24 hours after the last song you started) so the Song library page works.',
      'Song details. The link or file name, the song\u2019s title (the video\u2019s title on YouTube, or the file name without its extension), which stems were asked for and the loop length (a new song asks for all six stems, with 4-bar loops), and how far its processing has got.',
      'A shell of a song that charged a credit, kept so purchases and credits stay accounted for. It holds its reference number, status, timestamps and expiry, which account it belonged to,',
      'On the Free plan we delete your audio, stems, loops and processing records after 7 days (24 hours for a song started without an account, or before 24 December 2026);',
      'that a song was started,',
      'YouTube sees your IP address and which video it is.',
      'Supabase hosts our database and handles sign-in and password storage.',
      'Links to song pages',
      // #950: PRIVACY_UPDATED_ON is pinned here too, not only in chords-switch-surfaces.
      'Where you came from. When you create an account we note how you first found us:',
      'Your browser keeps that note in its local storage until you sign in. Never the full address of that page, and no cookie is used.',
      'the campaign tag or referral code on the link you followed, or the name of the website that sent you, or that you came directly.',
      'Last updated 24 December 2026',
    ]) assertSays(assert, page, s, `privacy D11 ${JSON.stringify(env)}`);
  }
});

// D11 must agree with #841 (signed-out uploads and links answer 401) and with #837's /terms.
test('privacy (D11): the account rule agrees with /terms and with the sign-in-required routes', async () => {
  const page = await renderPage(PRIVACY);
  const terms = await renderPage('app/(landing)/terms/page.tsx', { env: { BILLING_ENFORCED: 'true', BILLING_CHECKOUT_ENABLED: 'true' } });
  assertSays(assert, page, 'You need a free account to start a song', 'privacy');
  assertSays(assert, terms, 'You need an account to start a song: uploading a file or adding a song link on the home page asks you to sign in first.', 'terms');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const jobs = readFileSync(join(root, 'app', 'api', 'jobs', 'route.ts'), 'utf8');
  const uploads = readFileSync(join(root, 'app', 'api', 'uploads', 'route.ts'), 'utf8');
  for (const [f, src] of [['api/jobs', jobs], ['api/uploads', uploads]]) assert.match(src, /AUTH_REQUIRED/, `${f}: the #841 sign-in refusal is gone; re-check /privacy`);
});

// 29B visitor walk 2026-12-24, row 9 (after #1050): the retention sentences name the date and the
// signed-in qualifier; a song started without an account, or before 24 December 2026, keeps its
// 24 hours (lib/retention.ts).
test('privacy (29B walk row 9): the retention sentences name the date and the signed-in qualifier', async () => {
  const page = await renderPage(PRIVACY);
  assertSays(assert, page, 'That is the Free plan, for a song you start while signed in from 24 December 2026. A song started without an account, or before that day, is deleted after 24 hours.', 'privacy');
  assertSays(assert, page, '(24 hours for a song started without an account, or before 24 December 2026)', 'privacy');
});

// Row 15: the chord-edit write path is not wired (components/ChordOverlay.tsx: no handler, no
// track_hash anywhere), so the player cannot save a correction. The disclosure stays (the
// /api/chord-edits route and table exist); the last sentence says plainly that it is not usable yet.
test('privacy (29B walk row 15): chord corrections say the player cannot save one yet', async () => {
  const page = await renderPage(PRIVACY);
  assertSays(assert, page, 'they stay until you delete your account. The player has no way to save one yet; if that changes, this notice will be updated first.', 'privacy');
  assert.doesNotMatch(page.textSpaced, /Nothing in the player sends them today/);
});

// #1133: the home form no longer offers stems (every new song asks for all six) and no page
// offers a loop length (the API's default 4 bars; /loops offers no choice), so "you chose" is no
// longer true. What is kept is unchanged: requested_stems and loop_length_bars, on the song and
// on a shell (worker/cleanup.py _anonymise_job blanks neither).
test('privacy (#1133): stems and loop length are no longer described as chosen', async () => {
  for (const env of [{}, { CHORDS_CLAIMS: 'off' }]) {
    const page = await renderPage(PRIVACY, { env });
    for (const t of [page.textSpaced, page.textTight]) {
      assert.doesNotMatch(t, /stems and loop length you chose/i, `${JSON.stringify(env)}: the old "you chose" phrase is back`);
      assert.doesNotMatch(t, /stems?[^.]{0,40}\byou (chose|picked|selected)\b/i, `${JSON.stringify(env)}: stems are described as chosen`);
    }
    assertSays(assert, page, 'which stems were asked for and the loop length (a new song asks for all six stems, with 4-bar loops)', `privacy #1133 ${JSON.stringify(env)}`);
    assertSays(assert, page, 'a link, which stems were asked for and the loop length, the progress trace', `privacy #1133 ${JSON.stringify(env)}`);
  }
});
