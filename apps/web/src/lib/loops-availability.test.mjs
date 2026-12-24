// The 24-hour loops window (Jon, 2026-11-14) and the paste parser. Every
// expected value is written out by hand, never recomputed with the module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LOOPS_WINDOW_MS,
  LOOPS_CLOSED_COPY,
  loopsWindowOpen,
  loopsWindowEnd,
  expiresAtMsOf,
  jobIdFrom,
} from './loops/availability.ts';
import { RETENTION_MS } from './retention.ts';

const T = Date.parse('2026-11-14T12:00:00.000Z');

test('the window is the retention window: 24 hours, not a second number to keep in step', () => {
  assert.equal(LOOPS_WINDOW_MS, 86_400_000);
  assert.equal(LOOPS_WINDOW_MS, RETENTION_MS);
});

test('expires_at decides when present: open one ms before, closed AT it and after', () => {
  const end = Date.parse('2026-11-14T12:00:00.000Z');
  assert.equal(loopsWindowOpen({ expiresAtMs: end }, end - 1), true);
  assert.equal(loopsWindowOpen({ expiresAtMs: end }, end), false);
  assert.equal(loopsWindowOpen({ expiresAtMs: end }, end + 1), false);
  // expires_at wins over a createdAt that disagrees with it.
  assert.equal(loopsWindowOpen({ expiresAtMs: end, createdAtMs: end }, end + 1000), false);
});

test('without expires_at, created + 24h decides', () => {
  const created = Date.parse('2026-11-13T12:00:00.000Z');
  assert.equal(loopsWindowOpen({ createdAtMs: created }, Date.parse('2026-11-14T11:59:59.999Z')), true);
  assert.equal(loopsWindowOpen({ createdAtMs: created }, Date.parse('2026-11-14T12:00:00.000Z')), false);
});

test('with neither, the window is open: the server is the authority and will say 404', () => {
  assert.equal(loopsWindowOpen({}, T), true);
  assert.equal(loopsWindowOpen({ expiresAtMs: null, createdAtMs: null }, T), true);
  assert.equal(loopsWindowOpen({ expiresAtMs: Number.NaN }, T), true);
});

// 26B fix round (#602, n24): a non-finite created time is unknown, not a deadline. It must not
// close the window (NaN) or keep it open for ever (Infinity); the /loops idle timer reads the
// same rule through loopsWindowEnd.
test('a non-finite createdAtMs is treated as unknown: no window end, window open', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(loopsWindowEnd({ createdAtMs: bad }), null, `createdAtMs ${bad}`);
    assert.equal(loopsWindowEnd({ expiresAtMs: Number.NaN, createdAtMs: bad }), null, `both bad, ${bad}`);
    assert.equal(loopsWindowOpen({ createdAtMs: bad }, T), true, `open with createdAtMs ${bad}`);
  }
  const created = Date.parse('2026-11-13T12:00:00.000Z');
  assert.equal(loopsWindowEnd({ expiresAtMs: Number.NaN, createdAtMs: created }), created + LOOPS_WINDOW_MS);
});

test('expiresAtMsOf parses ISO and refuses junk', () => {
  assert.equal(expiresAtMsOf('2026-11-14T12:00:00.000Z'), 1_794_657_600_000);
  assert.equal(expiresAtMsOf('later'), null);
  assert.equal(expiresAtMsOf(null), null);
  assert.equal(expiresAtMsOf(undefined), null);
});

test('jobIdFrom reads an id out of a bare id, a job link or a loops link, lowercased', () => {
  const id = '477fb242-695a-4b29-9373-a26b9067a8fa';
  assert.equal(jobIdFrom(id), id);
  assert.equal(jobIdFrom(`  https://stem-loops.com/jobs/${id.toUpperCase()}  `), id);
  assert.equal(jobIdFrom(`https://stem-loops.com/loops?job=${id}`), id);
  assert.equal(jobIdFrom('https://youtube.com/watch?v=abc'), null);
  assert.equal(jobIdFrom(''), null);
  assert.equal(jobIdFrom(null), null);
});

test('closed copy: plain, says 24 hours, uses "on our end", and every reason has a sentence', () => {
  assert.deepEqual(Object.keys(LOOPS_CLOSED_COPY).sort(), ['expired', 'no_stems', 'not_found']);
  assert.match(LOOPS_CLOSED_COPY.expired, /within 24 hours/);
  assert.match(LOOPS_CLOSED_COPY.expired, /on our end/);
  for (const v of Object.values(LOOPS_CLOSED_COPY)) {
    assert.doesNotMatch(v, /on our side/);
    assert.doesNotMatch(v, /up to 5 minutes|refused/);
  }
});

// ═══ 29C round 2: each song's own deadline, in place of the general three-plan rule ═══
test('round 2: expiryLabel: hours under a day, minutes under an hour, a date later, nothing when past or far off', async () => {
  const { expiryLabel, expiredOnLabel, EXPIRY_SHOWN_WITHIN_MS } = await import('./loops/availability.ts');
  const NOW = Date.parse('2026-12-24T12:00:00.000Z');
  const H = 3600e3;
  assert.equal(expiryLabel(NOW + 9 * H + 59 * 60e3, NOW), 'Expires in 9 h');
  assert.equal(expiryLabel(NOW + 23.9 * H, NOW), 'Expires in 23 h');
  assert.equal(expiryLabel(NOW + 40 * 60e3, NOW), 'Expires in 40 min');
  assert.equal(expiryLabel(NOW + 10e3, NOW), 'Expires in 1 min');
  const prevTZ = process.env.TZ;
  process.env.TZ = 'UTC';
  try {
    assert.equal(expiryLabel(Date.parse('2026-12-30T18:00:00.000Z'), NOW), 'Expires Dec 30');
    assert.equal(expiredOnLabel(Date.parse('2026-12-23T08:00:00.000Z')), 'Dec 23');
  } finally {
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
  }
  assert.equal(expiryLabel(NOW, NOW), null, 'at the deadline the row says "Expired" instead');
  assert.equal(expiryLabel(NOW - H, NOW), null);
  assert.equal(expiryLabel(NOW + EXPIRY_SHOWN_WITHIN_MS + 1, NOW), null, 'a demo song (2099) shows nothing');
  assert.equal(expiryLabel(null, NOW), null);
  assert.equal(expiryLabel(Number.NaN, NOW), null);
  assert.equal(expiredOnLabel(null), null);
});

// ── 29C round 3 ─────────────────────────────────────────────────────────────────────────
import { ROW_EXPIRY_WITHIN_MS, rowExpiryLabel, songFailureLine } from './loops/availability.ts';

test('round 3: a list row shows its expiry only within 72 h', () => {
  const H = 3600 * 1000;
  const now = Date.UTC(2026, 11, 24, 12);
  assert.equal(ROW_EXPIRY_WITHIN_MS, 259200000);
  assert.equal(rowExpiryLabel(now + 20 * H, now), 'Expires in 20 h');
  assert.equal(rowExpiryLabel(now + 72 * H, now), 'Expires Dec 27');
  assert.equal(rowExpiryLabel(now + 73 * H, now), null);
  assert.equal(rowExpiryLabel(now - H, now), null);
  assert.equal(rowExpiryLabel(null, now), null);
});

test('round 3: the worker\u2019s "video" failure line becomes plain words; other lines are kept', () => {
  assert.equal(
    songFailureLine('We couldn’t download this video. It may be private or blocked in some countries.'),
    'We couldn’t get this song. It may be private or blocked in some countries.',
  );
  assert.equal(songFailureLine('This video is private or unavailable.'), 'We couldn’t get this song.');
  assert.equal(songFailureLine('The file could not be read. Try another one.'), 'The file could not be read. Try another one.');
  assert.equal(songFailureLine('  '), null);
  assert.equal(songFailureLine(null), null);
});
