// Run: pnpm --filter web test
// The /history list: library rows (server deadline) merged with this browser's anonymous history.
import { FREE_RETENTION_HOURS, RETENTION_HOURS } from './retention.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  listedSongs, filterSongs, sortSongs, bpmKey, searchFold, readLastOpened, recordLastOpened, stateChip,
  LIBRARY_NOTE_SIGNED_IN, LIBRARY_NOTE_SIGNED_OUT, libraryRetentionNote, historyRetentionNote, isPaidPlanCode, REMAKE_COST, REMAKE_LABEL, AUDIO_EXPIRED, LAST_OPENED_KEY, SORT_LABELS,
} from './library.ts';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const H = 3600 * 1000;
const D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

test('a library song older than 24 h is listed with the SERVER deadline and its file name', () => {
  const out = listedSongs(
    [{ id: A, original_filename: 'tune.mp3', created_at: iso(NOW - 10 * D), expires_at: iso(NOW + 40 * D) }],
    [],
    NOW,
  );
  assert.deepEqual(out, [{
    key: A, id: A, entryId: null, label: 'tune.mp3', meta: null, createdAtMs: NOW - 10 * D, expiresAtMs: NOW + 40 * D,
    source: 'library', isDemo: false, thumbUrl: null, state: 'unknown', isUpload: false, searchText: 'tune.mp3',
  }]);
});

test('a browser-only entry keeps Free\'s 24 h and drops out after it', () => {
  const out = listedSongs([], [{ id: B, at: NOW - 2 * H }, { id: C, at: NOW - 25 * H }], NOW);
  assert.deepEqual(out.map((s) => [s.id, s.expiresAtMs, s.source]), [[B, NOW + 22 * H, 'browser']]);
});

test('the library row wins over the same id in this browser; newest first; expired rows left out', () => {
  const out = listedSongs(
    [
      { id: A, created_at: iso(NOW - 3 * D), expires_at: iso(NOW + 27 * D) },
      { id: C, created_at: iso(NOW - 40 * D), expires_at: iso(NOW - 1) },
    ],
    [{ id: A, at: NOW - 1 * H }, { id: B, at: NOW - 1 * H }],
    NOW,
  );
  assert.deepEqual(out.map((s) => [s.id, s.source]), [[B, 'browser'], [A, 'library']]);
});

test('notes: Free\'s figures stay exact (7 days signed in, 24 hours signed out); the paid library names both terms', () => {
  assert.equal(LIBRARY_NOTE_SIGNED_OUT, 'Files are deleted after 24 hours.');
  assert.ok(LIBRARY_NOTE_SIGNED_OUT.includes(`after ${RETENTION_HOURS} hours`), 'signed out: RETENTION_HOURS');
  assert.ok(LIBRARY_NOTE_SIGNED_IN.includes(`after ${FREE_RETENTION_HOURS / 24} days`), 'signed in: FREE_RETENTION_HOURS');
  // Design audit 2026-11-30, #1: one line. PB-1: Free's 24 h stays exact; the full policy is on /help and /pricing.
  assert.equal(LIBRARY_NOTE_SIGNED_IN, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
  assert.doesNotMatch(LIBRARY_NOTE_SIGNED_IN + LIBRARY_NOTE_SIGNED_OUT, /on our side|forever|unlimited/i);
  // R1 (#609): no re-make promise. Re-make fails for uploads, a Free user out of songs and dead links.
  assert.doesNotMatch(LIBRARY_NOTE_SIGNED_IN + LIBRARY_NOTE_SIGNED_OUT, /re-?make|any song/i);
});

// 27C S3 (Jon 2026-12-13): Free keeps today's note exactly; any paid tier sees no note; an
// unknown plan (loading, failed read, unexpected value) keeps the Free note (safe default).
test('27C S3: signed in on Free -> the Free note, exactly', () => {
  assert.equal(libraryRetentionNote(true, 'free'), 'On Free, audio is deleted after 7 days. Download what you want to keep.');
  assert.equal(isPaidPlanCode('free'), false);
});
for (const paid of ['pro', 'studio']) {
  test(`27C S3: signed in on ${paid} -> no retention note`, () => {
    assert.equal(libraryRetentionNote(true, paid), null);
    assert.equal(isPaidPlanCode(paid), true);
  });
}
for (const [name, unknown] of [
  ['null (loading)', null], ['undefined (no plan_code)', undefined], ['empty string', ''],
  ['unexpected code', 'enterprise'], ['wrong case', 'Pro'], ['a number', 1], ['an object', { plan_code: 'pro' }],
]) {
  test(`27C S3: signed in, plan unknown (${name}) -> the Free note (safe default)`, () => {
    assert.equal(libraryRetentionNote(true, unknown), LIBRARY_NOTE_SIGNED_IN);
    assert.equal(isPaidPlanCode(unknown), false);
  });
}
test('27C S3: signed out -> the signed-out note, whatever the plan', () => {
  for (const p of ['free', 'pro', 'studio', null]) assert.equal(libraryRetentionNote(false, p), LIBRARY_NOTE_SIGNED_OUT);
});

// PR-20 (28C, #925 F4): the note /history shows NOW, for every library read kind x plan read
// state. Exact table: no note while the library or (signed in) the plan is pending; a failed
// plan read shows the Free note; signed out / library error shows the signed-out note.
const PLAN_READS = {
  pending: { kind: 'pending' },
  'known free': { kind: 'known', code: 'free' },
  'known pro': { kind: 'known', code: 'pro' },
  'known studio': { kind: 'known', code: 'studio' },
  'known enterprise': { kind: 'known', code: 'enterprise' },
  'known Pro (case)': { kind: 'known', code: 'Pro' },
  'known empty': { kind: 'known', code: '' },
  failed: { kind: 'failed' },
};
const WANT_OK = {
  pending: null, 'known free': LIBRARY_NOTE_SIGNED_IN, 'known pro': null, 'known studio': null,
  'known enterprise': LIBRARY_NOTE_SIGNED_IN, 'known Pro (case)': LIBRARY_NOTE_SIGNED_IN, 'known empty': LIBRARY_NOTE_SIGNED_IN,
  failed: LIBRARY_NOTE_SIGNED_IN,
};
test('PR-20: historyRetentionNote, every library kind x plan read (exact table)', () => {
  const got = {};
  const want = {};
  for (const lib of ['loading', 'ok', 'signed_out', 'error']) {
    for (const [name, plan] of Object.entries(PLAN_READS)) {
      got[`${lib} / ${name}`] = historyRetentionNote(lib, plan);
      want[`${lib} / ${name}`] = lib === 'loading' ? null : lib === 'ok' ? WANT_OK[name] : LIBRARY_NOTE_SIGNED_OUT;
    }
  }
  assert.deepEqual(got, want);
  assert.equal(Object.keys(got).length, 32);
});
test('PR-20: the plan read is pending -> no note, signed in; a failed read -> the Free note, exactly', () => {
  assert.equal(historyRetentionNote('ok', { kind: 'pending' }), null);
  assert.equal(historyRetentionNote('ok', { kind: 'failed' }), 'On Free, audio is deleted after 7 days. Download what you want to keep.');
  assert.equal(historyRetentionNote('signed_out', { kind: 'pending' }), 'Files are deleted after 24 hours.');
});

// ── demo songs (V3 Slice 0, migration 040) ──
// A demo row's expires_at is the far-future DEMO_RETAINED_UNTIL. It must be LISTED (a finite
// date: lib/library.ts drops a non-finite one, which is why the SQL does not return
// 'infinity') and flagged isDemo.
test('a demo row (is_demo, expires 2099-12-31) is listed, flagged isDemo; others are not', async () => {
  const { DEMO_RETAINED_UNTIL } = await import('./retention.ts');
  const out = listedSongs(
    [
      { id: A, title: 'Lucky Ticket', created_at: iso(NOW - 3 * D), expires_at: DEMO_RETAINED_UNTIL, is_demo: true },
      { id: C, created_at: iso(NOW - 1 * D), expires_at: iso(NOW + 29 * D), is_demo: false },
    ],
    [{ id: B, at: NOW - 1 * H }],
    NOW,
  );
  assert.deepEqual(
    out.map((s) => [s.id, s.isDemo, s.expiresAtMs]),
    [
      [B, false, NOW + 23 * H],
      [C, false, NOW + 29 * D],
      [A, true, Date.parse('2099-12-31T00:00:00Z')],
    ],
  );
});

test("'infinity' would have dropped the demo from the list: the finite date is load-bearing", () => {
  // node-pg hands 'infinity'::timestamptz to JSON as null (Infinity -> Date NaN).
  for (const expires_at of [null, 'infinity', 'Infinity']) {
    assert.deepEqual(listedSongs([{ id: A, created_at: iso(NOW), expires_at, is_demo: true }], [], NOW), []);
  }
});


// ── Phase B, B1: expired songs, BPM · key, search, sort, last opened ──
const E1 = '11111111-0000-4000-8000-0000000000e1';
const E2 = '11111111-0000-4000-8000-0000000000e2';

test('an expired entry is listed with state expired, its BPM · key, Re-make for a link, Upload again for an upload', () => {
  const out = listedSongs([], [], NOW, [
    { entry_id: E1, input_kind: 'youtube', youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Never', bpm: 113.4, musical_key: 'A major', created_at: iso(NOW - 3 * D) },
    { entry_id: E2, input_kind: 'upload', original_filename: 'take.wav', title: null, created_at: iso(NOW - 2 * D) },
  ]);
  assert.deepEqual(out.map((s) => [s.key, s.id, s.entryId, s.state, s.label, s.meta, s.isUpload, s.expiresAtMs]), [
    [`entry:${E2}`, null, E2, 'expired', 'take.wav', null, true, null],
    [`entry:${E1}`, null, E1, 'expired', 'Never', '113 BPM · A major', false, null],
  ]);
  assert.equal(out[1].thumbUrl, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  assert.equal(stateChip('expired'), AUDIO_EXPIRED);
  assert.equal(AUDIO_EXPIRED, 'Audio expired');
  assert.equal(REMAKE_LABEL, 'Make it again');
  assert.equal(REMAKE_COST, 'Uses 1 of your monthly songs');
});

test('bpmKey: either half, rounded, nothing for neither', () => {
  assert.equal(bpmKey(119.6, 'G minor'), '120 BPM · G minor');
  assert.equal(bpmKey(null, 'G minor'), 'G minor');
  // spelled as in the player, not as stored; a key it cannot read is shown as it is
  assert.equal(bpmKey(131, 'D# major'), '131 BPM · E♭ major');
  assert.equal(bpmKey(null, 'C# minor'), 'C♯ minor');
  assert.equal(bpmKey(null, ' C mixolydian '), 'C mixolydian');
  assert.equal(bpmKey(96, null), '96 BPM');
  assert.equal(bpmKey(0, ' '), null);
  assert.equal(bpmKey(NaN, undefined), null);
});

test('search: title words in any order, case and accents folded; artist only for demo songs', () => {
  const demoId = '9c5ba587-0000-4000-8000-000000000001'; // DEMO_SONGS Lucky Ticket's prefix
  const plainId = 'aaaaaaaa-1111-4000-8000-000000000009';
  const songs = listedSongs(
    [
      { id: demoId, title: 'Lucky Ticket', created_at: iso(NOW - D), expires_at: '2099-12-31T00:00:00Z', is_demo: true },
      { id: plainId, title: 'Café Royal', created_at: iso(NOW - D), expires_at: iso(NOW + D) },
    ],
    [], NOW,
    [{ entry_id: E1, youtube_url: 'https://youtu.be/dQw4w9WgXcQ', title: 'I’m Asking You', created_at: iso(NOW - 2 * D) }],
  );
  const ids = (q) => filterSongs(songs, q).map((s) => s.id ?? s.entryId);
  assert.deepEqual(ids('royal'), [demoId, plainId], '"royal": the title Café Royal and the demo artist The Royal Sundowners');
  assert.deepEqual(ids('sundowners'), [demoId], 'a demo song matches its artist (DEMO_SONGS)');
  assert.deepEqual(ids('CAFE'), [plainId], 'accents and case folded');
  assert.deepEqual(ids("i'm asking"), [E1], 'curly apostrophe folded');
  assert.deepEqual(ids('ticket lucky'), [demoId], 'every word, any order');
  assert.deepEqual(ids('   '), songs.map((s) => s.id ?? s.entryId), 'blank query = everything');
  assert.deepEqual(ids('zzz'), []);
  assert.equal(searchFold('  A  b '), 'a b');
});

test('search: a non-demo row never matches the demo artist (artist search is demo-only)', () => {
  const songs = listedSongs([{ id: 'aaaaaaaa-1111-4000-8000-00000000000a', title: 'Offline', created_at: iso(NOW), expires_at: iso(NOW + D) }], [], NOW);
  assert.deepEqual(filterSongs(songs, 'royal sundowners'), []);
});

test('search filters 200 rows in well under 300 ms', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`,
    title: `Song number ${i} by somebody`, created_at: iso(NOW - i * H), expires_at: iso(NOW + D),
  }));
  const songs = listedSongs(rows, [], NOW);
  const t0 = performance.now();
  let n = 0;
  for (const q of ['song', 'number 19', 'somebody 1', 'nothing here', 's']) n += filterSongs(songs, q).length;
  const ms = performance.now() - t0;
  assert.ok(n > 0);
  assert.ok(ms < 300, `5 searches over 200 rows took ${ms.toFixed(1)} ms`);
});

test('sort: Recent = last opened (else created), A–Z = title; no Newest (design audit #11)', () => {
  const [a, b, c] = ['aaaaaaaa-0000-4000-8000-00000000000a', 'bbbbbbbb-0000-4000-8000-00000000000b', 'cccccccc-0000-4000-8000-00000000000c'];
  const songs = listedSongs(
    [
      { id: a, title: 'Zebra', created_at: iso(NOW - 3 * D), expires_at: iso(NOW + D) },
      { id: b, title: 'apple', created_at: iso(NOW - 2 * D), expires_at: iso(NOW + D) },
      { id: c, title: 'Mango', created_at: iso(NOW - 1 * D), expires_at: iso(NOW + D) },
    ],
    [], NOW,
    [{ entry_id: E1, youtube_url: 'https://youtu.be/x', title: 'Kiwi', created_at: iso(NOW - 4 * D) }],
  );
  const ids = (mode, opened) => sortSongs(songs, mode, opened).map((s) => s.id ?? s.entryId);
  assert.deepEqual(ids('recent', {}), [c, b, a, E1], 'nothing opened: Recent = created');
  assert.deepEqual(ids('recent', { [a]: NOW - H }), [a, c, b, E1], 'the song opened an hour ago comes first');
  assert.deepEqual(ids('recent', { [a]: NOW - 10 * D }), [c, b, a, E1], 'an open older than creation never sinks a row');
  assert.deepEqual(ids('az'), [b, E1, c, a]);
  assert.deepEqual(Object.keys(SORT_LABELS), ['recent', 'az']);
  assert.deepEqual(Object.values(SORT_LABELS), ['Recent', 'A–Z']);
  // An unknown mode (an old 'newest') falls through to Recent, never throws.
  assert.deepEqual(ids('newest', { [a]: NOW - H }), [a, c, b, E1]);
});

test('last opened: round-trips through storage, ignores junk, keeps the newest 200', () => {
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  recordLastOpened(store, 'aaaaaaaa-0000-4000-8000-00000000000a', 5);
  recordLastOpened(store, 'not-a-job-id', 6);
  assert.deepEqual(readLastOpened(store), { 'aaaaaaaa-0000-4000-8000-00000000000a': 5 });
  for (let i = 0; i < 250; i += 1) recordLastOpened(store, `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`, 100 + i);
  const m = readLastOpened(store);
  assert.equal(Object.keys(m).length, 200);
  assert.equal(m['aaaaaaaa-0000-4000-8000-000000000249'], 349);
  mem.set(LAST_OPENED_KEY, '{bad json');
  assert.deepEqual(readLastOpened(store), {});
  mem.set(LAST_OPENED_KEY, '[1,2]');
  assert.deepEqual(readLastOpened(store), {});
  assert.deepEqual(readLastOpened(null), {});
});

// ── 29B walk FINDINGS row 14: an own ready row's kept-until date and Download loops link ──
import { keptUntilLine, loopsHref, freeClockShown, DOWNLOAD_LOOPS_LABEL } from './library.ts';

const own = (over = {}) =>
  listedSongs([{ id: A, title: 'Mine', status: 'done', created_at: iso(NOW - H), expires_at: '2026-11-22T12:00:00Z', ...over }], [], NOW)[0];

test('row 14: an own ready song on Free reads "Audio kept until Nov 22" and links /loops?job=<id>', () => {
  assert.equal(keptUntilLine(own(), true, 'UTC'), 'Audio kept until Nov 22');
  assert.equal(loopsHref(own()), `/loops?job=${A}`);
  assert.equal(DOWNLOAD_LOOPS_LABEL, 'Download loops');
});

test('row 14: the date is the server deadline in the viewer\'s zone (late UTC is the next day east)', () => {
  const s = own({ expires_at: '2026-11-22T20:00:00Z' });
  assert.equal(keptUntilLine(s, true, 'UTC'), 'Audio kept until Nov 22');
  assert.equal(keptUntilLine(s, true, 'Asia/Tokyo'), 'Audio kept until Nov 23');
});

test('row 14: no kept-until line on a paid plan, a demo, a processing or failed song, or a browser-only id', () => {
  assert.equal(keptUntilLine(own(), false, 'UTC'), null, 'paid: no date');
  assert.equal(keptUntilLine(own({ is_demo: true }), true, 'UTC'), null, 'demo');
  assert.equal(keptUntilLine(own({ status: 'running' }), true, 'UTC'), null, 'processing');
  assert.equal(keptUntilLine(own({ status: 'failed' }), true, 'UTC'), null, 'failed');
  assert.equal(keptUntilLine(own({ status: undefined }), true, 'UTC'), null, 'unknown state');
  const browserOnly = listedSongs([], [{ id: B, at: NOW - H }], NOW)[0];
  assert.equal(keptUntilLine(browserOnly, true, 'UTC'), null, 'browser-only');
  assert.equal(keptUntilLine({ ...own(), expiresAtMs: null }, true, 'UTC'), null, 'no deadline');
});

test('row 14: Download loops only for an own ready song with a job id', () => {
  assert.equal(loopsHref(own({ is_demo: true })), null, 'demo');
  assert.equal(loopsHref(own({ status: 'queued' })), null, 'processing');
  assert.equal(loopsHref(own({ status: 'failed' })), null, 'failed');
  assert.equal(loopsHref(listedSongs([], [{ id: B, at: NOW - H }], NOW)[0]), null, 'browser-only');
  const expired = listedSongs([], [], NOW, [{ entry_id: C, youtube_url: 'https://youtu.be/x', created_at: iso(NOW - D) }])[0];
  assert.equal(loopsHref(expired), null, 'expired entry: no audio');
  assert.equal(keptUntilLine(expired, true, 'UTC'), null, 'expired entry: no date');
  assert.equal(loopsHref({ ...own(), id: 'not-a-uuid' }), null, 'not a job id');
});

test('row 14: freeClockShown follows the Free note exactly', () => {
  assert.equal(freeClockShown('ok', { kind: 'known', code: 'free' }), true);
  assert.equal(freeClockShown('ok', { kind: 'failed' }), true, 'unknown plan: the safe Free copy');
  assert.equal(freeClockShown('ok', { kind: 'known', code: 'pro' }), false);
  assert.equal(freeClockShown('ok', { kind: 'known', code: 'studio' }), false);
  assert.equal(freeClockShown('ok', { kind: 'pending' }), false);
  assert.equal(freeClockShown('signed_out', { kind: 'known', code: 'free' }), false);
  assert.equal(freeClockShown('loading', { kind: 'known', code: 'free' }), false);
});

test('row 14: with no zone given the date is in the browser\'s own zone, not UTC', () => {
  const prev = process.env.TZ;
  process.env.TZ = 'America/Vancouver';
  try {
    assert.equal(keptUntilLine(own({ expires_at: '2026-11-22T05:00:00Z' }), true), 'Audio kept until Nov 21');
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});

// GET /api/library selects jobs.bpm, a NUMERIC column, which `pg` returns as text ("102").
test('bpmKey: a numeric string from the database shows its BPM; junk shows none', () => {
  assert.equal(bpmKey('102', null), '102 BPM');
  assert.equal(bpmKey('102', 'A major'), '102 BPM · A major');
  assert.equal(bpmKey('119.6', null), '120 BPM');
  assert.equal(bpmKey('', null), null);
  assert.equal(bpmKey('abc', null), null);
  assert.equal(bpmKey(null, null), null);
  assert.equal(bpmKey('abc', 'G minor'), 'G minor');
  assert.equal(bpmKey('0', null), null);
  assert.equal(bpmKey('-90', null), null);
  assert.equal(bpmKey('Infinity', null), null);
  assert.equal(bpmKey('1e3', null), null);
  assert.equal(bpmKey('0.4', null), null);
  assert.equal(bpmKey(0.4, null), null);
  assert.equal(bpmKey(Infinity, null), null);
  assert.equal(bpmKey(' 102 ', null), '102 BPM');
});

test('a finished song row from /api/library (bpm as text) shows "102 BPM · key"', () => {
  assert.equal(own({ bpm: '102', musical_key: 'A major' }).meta, '102 BPM · A major');
  assert.equal(own({ bpm: null, musical_key: null }).meta, null);
});
