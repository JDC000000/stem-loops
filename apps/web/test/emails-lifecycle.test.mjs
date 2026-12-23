// s29b lifecycle emails: "your song is ready" and the Free welcome (lib/emails/lifecycle.ts and
// templates/song-ready.ts, templates/welcome-free.ts).
//
// Same ts-to-data-url pattern as emails-dispatch.test.mjs. The templates are the REAL modules
// (with the real retention, play/types and chords-claim); db, resend and next/server are stubs.
// The SQL rules themselves run against a real Postgres in emails-lifecycle-pg.test.mjs.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(WEB, rel), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const retentionUrl = dataUrl(toJs(read('src/lib/retention.ts')));
const playTypesUrl = dataUrl(toJs(read('src/lib/play/types.ts')));
const chordsClaimUrl = dataUrl(toJs(read('src/lib/chords-claim.ts')));
const sharedUrl = dataUrl(
  toJs(read('src/lib/emails/templates/shared.ts')).replace(/from ['"]@\/lib\/billing\/types['"]/g, `from '${dataUrl('export {};')}'`),
);
const wire = (js) =>
  js
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionUrl}'`)
    .replace(/from ['"]@\/lib\/play\/types['"]/g, `from '${playTypesUrl}'`)
    .replace(/from ['"]@\/lib\/chords-claim['"]/g, `from '${chordsClaimUrl}'`)
    .replace(/from ['"]\.\/shared['"]/g, `from '${sharedUrl}'`);
const songReadyUrl = dataUrl(wire(toJs(read('src/lib/emails/templates/song-ready.ts'))));
const welcomeFreeUrl = dataUrl(wire(toJs(read('src/lib/emails/templates/welcome-free.ts'))));

const { renderSongReady, keptUntilProse, SONG_READY_TITLE_MAX } = await import(songReadyUrl);
const { renderWelcomeFree } = await import(welcomeFreeUrl);
const { FREE_RETENTION_HOURS } = await import(retentionUrl);
const { MAX_TRACK_SEC } = await import(playTypesUrl);

// ── stubs for lifecycle.ts ──────────────────────────────────────────────
const dbStub = dataUrl(`
  export const db = {
    query: async (text, params) => {
      const s = globalThis.__lc;
      s.queries.push({ text, params });
      if (/SELECT jobs\\.id, jobs\\.title/.test(text)) return { rows: s.readyRows, rowCount: s.readyRows.length };
      if (/UPDATE users SET welcomed_at = now\\(\\)/.test(text)) return { rows: s.claimRows, rowCount: s.claimRows.length };
      if (/monthly_job_quota FROM plans/.test(text)) return { rows: [{ monthly_job_quota: 5 }], rowCount: 1 };
      if (/SET welcomed_at = NULL/.test(text)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
`);
const resendStub = dataUrl(`
  export const sendEmail = async (input) => {
    globalThis.__lc.sent.push(input);
    return { ok: globalThis.__lc.sendOk };
  };
`);
const nextStub = dataUrl(`
  export const after = (fn) => {
    if (globalThis.__lc.afterThrows) throw new Error('after() outside a request scope');
    globalThis.__lc.afters.push(fn);
  };
`);
const lifecycleJs = toJs(read('src/lib/emails/lifecycle.ts'))
  .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
  .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
  .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionUrl}'`)
  .replace(/from ['"]\.\/resend['"]/g, `from '${resendStub}'`)
  .replace(/from ['"]\.\/templates\/song-ready['"]/g, `from '${songReadyUrl}'`)
  .replace(/from ['"]\.\/templates\/welcome-free['"]/g, `from '${welcomeFreeUrl}'`);
const lc = await import(dataUrl(lifecycleJs));

const JOB = '11111111-2222-4333-8444-555555555555';
const USER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UNTIL = '2026-12-23T15:04:00Z';

beforeEach(() => {
  globalThis.__lc = { queries: [], sent: [], afters: [], readyRows: [], claimRows: [], sendOk: true, afterThrows: false };
});

// ── templates ───────────────────────────────────────────────────────────

test('song-ready: subject, lead, the song\'s own deadline and the job link', () => {
  const e = renderSongReady({ job_id: JOB, title: 'Hey Jude', retained_until: UNTIL });
  assert.equal(e.subject, 'Your song is ready');
  assert.match(e.text, /“Hey Jude” is ready to play\./);
  assert.match(e.text, /\nThis song is kept until 15:04\u00a0UTC on 23 December 2026\. After that it is deleted\.\n/);
  assert.match(e.html, /This song is kept until 15:04\u00a0UTC on 23 December 2026\./);
  // No retention window is stated: the deadline (JOB_RETAINED_UNTIL_SQL) is the only fact.
  assert.doesNotMatch(e.text + e.html, /Free songs are kept|hours|days/);
  assert.match(e.text, new RegExp(`Play your song: https://stem-loops\\.com/jobs/${JOB}`));
  assert.match(e.html, new RegExp(`href="https://stem-loops\\.com/jobs/${JOB}"`));
  assert.match(e.text, /You got this email because you have a stem-loops account\./);
  // Factual service email: no pricing, no prompt to buy.
  assert.doesNotMatch(e.text + e.html, /pricing|upgrade|subscribe|Pro|Studio/i);
});

test('song-ready: no typed retention window (24 h or 7 days) in the template', () => {
  const src = read('src/lib/emails/templates/song-ready.ts').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(src, /\b(24|7|168)\b/, 'a typed retention number in song-ready.ts');
  assert.doesNotMatch(src, /RETENTION_HOURS/);
});

test('song-ready: a NULL or blank title falls back to "Your song"; a hostile title is escaped and cut', () => {
  for (const title of [null, undefined, '', '   ']) {
    const e = renderSongReady({ job_id: JOB, title, retained_until: UNTIL });
    assert.match(e.text, /\nYour song is ready to play\.\n/);
  }
  const evil = renderSongReady({ job_id: JOB, title: '<script>alert(1)</script>\n\tx', retained_until: UNTIL });
  assert.doesNotMatch(evil.html, /<script>/);
  assert.match(evil.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; x/);
  const long = renderSongReady({ job_id: JOB, title: 'a'.repeat(500), retained_until: UNTIL });
  const shown = long.text.match(/“(a+)…”/);
  assert.ok(shown, 'a long title is cut with an ellipsis');
  assert.equal(shown[1].length + 1, SONG_READY_TITLE_MAX);
  assert.equal(long.subject, 'Your song is ready', 'the title never reaches the subject');
});

test('song-ready: an unreadable deadline drops the time, never prints "Invalid Date"', () => {
  assert.equal(keptUntilProse('nope'), '');
  const e = renderSongReady({ job_id: JOB, retained_until: 'nope' });
  assert.doesNotMatch(e.text + e.html, /kept until|Free songs are kept/, 'no deadline sentence without a deadline');
  assert.doesNotMatch(e.html, /<p[^>]*>\s*<\/p>/, 'an empty paragraph');
  assert.doesNotMatch(e.text + e.html, /Invalid|NaN/);
});

test('welcome-free: quota from the plans row, length cap and retention from their constants', () => {
  const e = renderWelcomeFree({ free_quota: 5 });
  assert.equal(e.subject, 'Welcome to stem-loops');
  assert.match(e.text, /Your free account is set up\./);
  const min = Math.floor(MAX_TRACK_SEC / 60);
  assert.match(
    e.text,
    new RegExp(`The Free plan covers 5 songs a month\\. Songs longer than ${min}\\u00a0minutes use the first ${min}\\u00a0minutes\\. Free songs are kept for ${FREE_RETENTION_HOURS / 24}\\u00a0days\\.`),
  );
  assert.match(e.text, /Add a song: https:\/\/stem-loops\.com\//);
  assert.doesNotMatch(e.text + e.html, /pricing|upgrade|subscribe|Pro\b|Studio/i);
  const noQuota = renderWelcomeFree({ free_quota: null });
  assert.doesNotMatch(noQuota.text, /songs a month/);
  assert.equal(FREE_RETENTION_HOURS / 24, 7, 'the welcome says 7 days');
  // The one allowed typed number: hours per day in FREE_RETENTION_HOURS / 24.
  const src = read('src/lib/emails/templates/welcome-free.ts').replace(/\/\/.*$/gm, '').replace('FREE_RETENTION_HOURS / 24', 'FREE_RETENTION_HOURS');
  assert.doesNotMatch(src, /\b(24|5|7|168|300)\b/, 'a typed number in welcome-free.ts');
  assert.match(src, /import \{ FREE_RETENTION_HOURS \} from '@\/lib\/retention'/);
});

// ── lifecycle.ts ────────────────────────────────────────────────────────

test('dormant: LIFECYCLE_EMAILS_LIVE is false and the default call schedules nothing', () => {
  assert.equal(lc.LIFECYCLE_EMAILS_LIVE, false);
  lc.scheduleJobReadEmails({ id: JOB, status: 'done' }, USER);
  assert.equal(globalThis.__lc.afters.length, 0);
});

test('the per-user daily cap is 3 and the send window stays inside Resend\'s 24 h key life', () => {
  assert.equal(lc.READY_EMAILS_PER_USER_PER_DAY, 3);
  assert.ok(lc.READY_SEND_WINDOW_MIN > 0 && lc.READY_SEND_WINDOW_MIN < 24 * 60);
});

test('live: no owner or a demo song schedules nothing; an owner read schedules welcome then ready', async () => {
  lc.scheduleJobReadEmails({ id: JOB, status: 'done' }, null, true);
  lc.scheduleJobReadEmails({ id: JOB, status: 'done', is_demo: true }, USER, true);
  assert.equal(globalThis.__lc.afters.length, 0);

  globalThis.__lc.claimRows = [{ email: 'new@example.com', claimed_at: '2026-12-22 10:00:00.123456+00' }];
  globalThis.__lc.readyRows = [{ id: JOB, title: null, email: 'new@example.com', retained_until: UNTIL }];
  lc.scheduleJobReadEmails({ id: JOB, status: 'done' }, USER, true);
  assert.equal(globalThis.__lc.afters.length, 1);
  await globalThis.__lc.afters[0]();
  assert.deepEqual(globalThis.__lc.sent.map((s) => [s.tag, s.idempotencyKey]), [
    ['welcome-free', `welcome-free:${USER}`],
    ['song-ready', `song-ready:${JOB}`],
  ]);
});

test('live: a job that is not done gets the welcome check only', async () => {
  lc.scheduleJobReadEmails({ id: JOB, status: 'separating' }, USER, true);
  await globalThis.__lc.afters[0]();
  assert.equal(globalThis.__lc.queries.some((q) => /SELECT jobs\.id, jobs\.title/.test(q.text)), false);
});

test('after() refusing (no request scope) never throws into the route', () => {
  globalThis.__lc.afterThrows = true;
  assert.doesNotThrow(() => lc.scheduleJobReadEmails({ id: JOB, status: 'done' }, USER, true));
});

test('ready: no due row sends nothing; a due row sends once with the stable key and the row params', async () => {
  assert.equal(await lc.sendSongReadyIfDue(JOB), false);
  assert.equal(globalThis.__lc.sent.length, 0);
  const q = globalThis.__lc.queries[0];
  assert.deepEqual(q.params, [JOB, lc.READY_SEND_WINDOW_MIN, lc.READY_EMAILS_PER_USER_PER_DAY, lc.READY_MIN_LIFE_LEFT_MIN]);

  globalThis.__lc.readyRows = [{ id: JOB, title: 'Song', email: 'u@example.com', retained_until: UNTIL }];
  assert.equal(await lc.sendSongReadyIfDue(JOB), true);
  const [s] = globalThis.__lc.sent;
  assert.equal(s.to, 'u@example.com');
  assert.equal(s.idempotencyKey, `song-ready:${JOB}`);
  // Deterministic body: a repeat attempt sends the identical payload (Resend dedupes it).
  await lc.sendSongReadyIfDue(JOB);
  assert.deepEqual(globalThis.__lc.sent[1], s);
});

test('welcome: no claim sends nothing; a failed send releases only this call\'s stamp', async () => {
  assert.equal(await lc.sendFreeWelcomeIfDue(USER), false);
  assert.equal(globalThis.__lc.sent.length, 0);
  assert.deepEqual(globalThis.__lc.queries[0].params, [USER, lc.WELCOME_FREE_MAX_AGE_DAYS]);

  globalThis.__lc.queries = [];
  globalThis.__lc.claimRows = [{ email: 'n@example.com', claimed_at: '2026-12-22 10:00:00.123456+00' }];
  globalThis.__lc.sendOk = false;
  assert.equal(await lc.sendFreeWelcomeIfDue(USER), false);
  const release = globalThis.__lc.queries.find((q) => /SET welcomed_at = NULL/.test(q.text));
  assert.ok(release, 'the claim was not released');
  assert.match(release.text, /AND welcomed_at = \$2::timestamptz/);
  assert.deepEqual(release.params, [USER, '2026-12-22 10:00:00.123456+00']);

  globalThis.__lc.queries = [];
  globalThis.__lc.sendOk = true;
  assert.equal(await lc.sendFreeWelcomeIfDue(USER), true);
  assert.equal(globalThis.__lc.queries.some((q) => /SET welcomed_at = NULL/.test(q.text)), false);
  assert.match(globalThis.__lc.sent.at(-1).text, /The Free plan covers 5 songs a month\./);
});
