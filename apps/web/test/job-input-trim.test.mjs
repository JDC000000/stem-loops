// Input trim (Jon, 2026-11-14): "If a song is more than 5 minutes, it should still be converted
// to a play along, but it just [processes the first] 5 minutes of the song."
//
// The worker records the trim on the downloading/completed job event as
//   detail = {"trimmed": true, "source_sec": X, "used_sec": N}
// and GET /api/jobs/:id exposes it as input_trim_used_sec / input_trim_source_sec. This file
// covers (1) the pure helper that reads and words it, and (2) the REAL route handler over a
// fake db, including that `detail` — which carries `cost_usd` on the separating event — never
// reaches the browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { WEB, dataUrl } from './helpers/billing-harness.mjs';
import { INPUT_TRIM_URL, INPUT_TRIM_IMPORT_RE } from './helpers/input-trim.mjs';
import { inputTrimFromEvents, trimNote, jobTrimNote, autoRetryWaitSec, jobAutoRetryNote, AUTO_RETRY_MAX_WAIT_SEC } from '../src/lib/input-trim.ts';
import { wirePureLibs } from './helpers/pure-libs.mjs';
import { DEMO_RATE_IMPORT_RE, DEMO_RATE_URL, JOB_ACCESS_IMPORT_RE, jobAccessUrl , LIFECYCLE_IMPORT_RE, LIFECYCLE_URL } from './helpers/job-access-stub.mjs';

// ───────────────────────────── the pure helper ─────────────────────────────

const ev = (stage, phase, detail = null) => ({ stage, phase, detail });

test('inputTrimFromEvents reads the downloading/completed detail the worker writes', () => {
  const events = [
    ev('downloading', 'started'),
    ev('downloading', 'completed', { trimmed: true, source_sec: 372.4, used_sec: 300.0 }),
    ev('separating', 'started'),
    ev('separating', 'completed', { cost_usd: 0.42 }),
  ];
  assert.deepEqual(inputTrimFromEvents(events), { usedSec: 300, sourceSec: 372.4 });
});

test('an unknown original length is carried as null, not guessed', () => {
  const events = [ev('downloading', 'completed', { trimmed: true, source_sec: null, used_sec: 300 })];
  assert.deepEqual(inputTrimFromEvents(events), { usedSec: 300, sourceSec: null });
});

test('anything but the exact worker shape is "not trimmed"', () => {
  for (const detail of [
    null,
    {},
    { cost_usd: 0.4 },
    { trimmed: false, source_sec: 400, used_sec: 300 },
    { trimmed: 'true', source_sec: 400, used_sec: 300 },
    { trimmed: true, source_sec: 400 },
    { trimmed: true, source_sec: 400, used_sec: 0 },
    { trimmed: true, source_sec: 400, used_sec: 'x' },
  ]) {
    assert.equal(inputTrimFromEvents([ev('downloading', 'completed', detail)]), null, JSON.stringify(detail));
  }
  // …and a trimmed-looking detail on some OTHER event is ignored.
  assert.equal(
    inputTrimFromEvents([ev('separating', 'completed', { trimmed: true, source_sec: 400, used_sec: 300 })]),
    null,
  );
  assert.equal(inputTrimFromEvents([]), null);
});

test('the LAST downloading/completed wins (a reaper rerun emits a fresh one)', () => {
  const events = [
    ev('downloading', 'completed', { trimmed: true, source_sec: 400, used_sec: 300 }),
    ev('downloading', 'completed', null),
  ];
  assert.equal(inputTrimFromEvents(events), null);
});

test('trimNote words it as m:ss, the way the brief asked', () => {
  assert.equal(trimNote(300, 372), 'Using the first 5:00 of a 6:12 song.');
  assert.equal(trimNote(299.98, 612), 'Using the first 5:00 of a 10:12 song.'); // a cut can read a hair short
  assert.equal(trimNote(300, 3600), 'Using the first 5:00 of a 60:00 song.');
  assert.equal(trimNote(300, null), 'Using the first 5:00 of this song.');
  // The source rounds UP, so a 300.4 s original never reads "the first 5:00 of a 5:00 song".
  assert.equal(trimNote(300, 300.4), 'Using the first 5:00 of a 5:01 song.');
  // A source that is somehow not longer than what was used is not named at all.
  assert.equal(trimNote(300, 120), 'Using the first 5:00 of this song.');
});

test('jobTrimNote is null for an untouched job and worded for a trimmed one', () => {
  assert.equal(jobTrimNote({}), null);
  assert.equal(jobTrimNote({ input_trim_used_sec: null, input_trim_source_sec: null }), null);
  assert.equal(jobTrimNote({ input_trim_used_sec: 300, input_trim_source_sec: 372 }), 'Using the first 5:00 of a 6:12 song.');
  assert.equal(jobTrimNote({ input_trim_used_sec: 300, input_trim_source_sec: null }), 'Using the first 5:00 of this song.');
});

// ─────────────────────── the REAL route over a fake db ───────────────────────

const JOB = '550e8400-e29b-41d4-a716-446655440000';
const toJs = (file) =>
  ts.transpileModule(readFileSync(join(WEB, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

const dbStub = dataUrl(`
  export const db = { query: async (text, params) => {
    const t = String(text);
    if (/FROM jobs/.test(t)) {
      if (params[0] !== '${JOB}') return { rows: [], rowCount: 0 };
      return { rows: [{ user_id: null, id: '${JOB}', status: globalThis.__jobStatus ?? 'done',
        expires_at: new Date(Date.now() + 3600e3).toISOString() }], rowCount: 1 };
    }
    if (/FROM job_events/.test(t)) {
      // Postgres returns only the columns the SELECT names: model that, so a route that
      // stopped selecting detail would see no trim rather than a fake one.
      const wantsDetail = /\\bdetail\\b/.test(/SELECT([\\s\\S]*?)FROM job_events/.exec(t)[1]);
      const rows = globalThis.__trimEvents.map((e) => {
        const r = { ...e };
        if (!wantsDetail) delete r.detail;
        return r;
      });
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  } };
`);

async function loadRoute() {
  const js = toJs('src/app/api/jobs/[id]/route.ts')
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]@\/lib\/job-access['"]/g, `from '${dataUrl('export const mayReadJob = async () => true; export const mayActOnJob = async () => true;')}'`)
    .replace(DEMO_RATE_IMPORT_RE, `from '${DEMO_RATE_URL}'`)
    .replace(LIFECYCLE_IMPORT_RE, `from '${LIFECYCLE_URL}'`)
    .replace(INPUT_TRIM_IMPORT_RE, `from '${INPUT_TRIM_URL}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${dataUrl("export const presignTtlSec = () => 900; export const JOB_RETAINED_UNTIL_SQL = 'expires_at';")}'`)
    .replace(/from ['"]@\/lib\/r2['"]/g, `from '${dataUrl("export const mintSignedUrl = async (k) => 'https://signed/' + k;")}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${dataUrl('export const captureException = () => {};')}'`)
    .replace(
      /from ['"]next\/server['"]/g,
      `from '${dataUrl(`
        export class NextRequest {}
        export class NextResponse {
          static json(body, init = {}) { return { status: init.status ?? 200, body }; }
        }
      `)}'`,
    );
  return import(dataUrl(wirePureLibs(js)) + '#' + Math.random());
}

const get = async () => (await loadRoute()).GET({ headers: { get: () => null } }, { params: { id: JOB } });

const EVENTS_TRIMMED = [
  { id: 1, job_id: JOB, stage: 'downloading', phase: 'started', pct: 0, duration_ms: null, detail: null, created_at: 't1' },
  { id: 2, job_id: JOB, stage: 'downloading', phase: 'completed', pct: 100, duration_ms: null,
    detail: { trimmed: true, source_sec: 372.4, used_sec: 300.0 }, created_at: 't2' },
  { id: 3, job_id: JOB, stage: 'separating', phase: 'completed', pct: 100, duration_ms: null,
    detail: { cost_usd: 0.4242 }, created_at: 't3' },
];

test('GET /api/jobs/:id exposes the trim from the downloading/completed event', async () => {
  globalThis.__trimEvents = EVENTS_TRIMMED;
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.body.input_trim_used_sec, 300);
  assert.equal(res.body.input_trim_source_sec, 372.4);
  assert.equal(res.body.events.length, 3, 'events are still all returned');
});

test('GET /api/jobs/:id never sends job_events.detail (it carries cost_usd) to the browser', async () => {
  globalThis.__trimEvents = EVENTS_TRIMMED;
  const res = await get();
  for (const e of res.body.events) assert.equal('detail' in e, false, `event ${e.id} leaked its detail`);
  assert.equal(JSON.stringify(res.body).includes('cost_usd'), false);
  assert.equal(JSON.stringify(res.body).includes('0.4242'), false);
});

test('GET /api/jobs/:id exposes the detected song parts, and null when there are none', async () => {
  const song_parts = [{ start_sec: 0, end_sec: 12, label: 'intro', confidence: 0.9 }];
  globalThis.__trimEvents = [...EVENTS_TRIMMED, { id: 4, job_id: JOB, stage: 'extracting', phase: 'completed',
    pct: 100, duration_ms: null, detail: { chords: 'ok', song_parts }, created_at: 't4' }];
  assert.deepEqual((await get()).body.song_parts, song_parts);
  globalThis.__trimEvents = EVENTS_TRIMMED;
  assert.equal((await get()).body.song_parts, null);
});

test('GET /api/jobs/:id: an untouched job carries explicit nulls', async () => {
  globalThis.__trimEvents = EVENTS_TRIMMED.map((e) => (e.id === 2 ? { ...e, detail: null } : e));
  const res = await get();
  assert.equal(res.body.input_trim_used_sec, null);
  assert.equal(res.body.input_trim_source_sec, null);
});

// ───────────── automatic retry of a blocked link (#1027): the wait the page shows ─────────────

const NOW = Date.parse('2026-12-22T02:00:00Z');
const marker = (until, extra = {}) => ev('downloading', 'failed', { auto_retry_until: until, error_code: 'DOWNLOAD_BLOCKED', ...extra });

test('autoRetryWaitSec reads the marker the worker writes (Postgres jsonb timestamptz text)', () => {
  const events = [ev('downloading', 'started'), marker('2026-12-22T02:15:00.123456+00:00')];
  assert.equal(autoRetryWaitSec('queued', events, NOW), 901, 'seconds left, rounded up');
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T02:00:00.5+00:00')], NOW), 1);
});

test('autoRetryWaitSec is null unless the song is queued and the hold is still ahead', () => {
  const held = [marker('2026-12-22T02:15:00Z')];
  for (const st of ['downloading', 'separating', 'done', 'failed', undefined, null]) {
    assert.equal(autoRetryWaitSec(st, held, NOW), null, String(st));
  }
  assert.equal(autoRetryWaitSec('queued', [], NOW), null, 'no marker');
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T02:00:00Z')], NOW), null, 'hold ends now');
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T01:45:00Z')], NOW), null, 'hold is over (the retry already ran)');
  assert.equal(autoRetryWaitSec('queued', held, NaN), null, 'no clock');
});

test('autoRetryWaitSec trusts nothing but the exact shape, and nothing beyond the worker\'s longest hold', () => {
  assert.equal(autoRetryWaitSec('queued', [marker('soon')], NOW), null);
  assert.equal(autoRetryWaitSec('queued', [marker(NOW + 900e3)], NOW), null, 'a number (even one still ahead) is not the shape');
  assert.equal(autoRetryWaitSec('queued', [marker(null)], NOW), null);
  const atMax = new Date(NOW + AUTO_RETRY_MAX_WAIT_SEC * 1000).toISOString();
  const pastMax = new Date(NOW + AUTO_RETRY_MAX_WAIT_SEC * 1000 + 1000).toISOString();
  assert.equal(autoRetryWaitSec('queued', [marker(atMax)], NOW), AUTO_RETRY_MAX_WAIT_SEC);
  assert.equal(autoRetryWaitSec('queued', [marker(pastMax)], NOW), null);
  assert.equal(AUTO_RETRY_MAX_WAIT_SEC, 3600, 'pipeline.py AUTO_RETRY_DELAY_MAX_S');
});

test('autoRetryWaitSec takes the NEWEST marker and skips events without one', () => {
  const events = [
    marker('2026-12-22T01:30:00Z'),
    ev('separating', 'completed', { cost_usd: 0.4 }),
    marker('2026-12-22T02:10:00Z'),
    ev('downloading', 'started'),
    ev('downloading', 'started', { note: 'x' }),
  ];
  assert.equal(autoRetryWaitSec('queued', events, NOW), 600);
  // A newest marker that is over wins over an older one still ahead: never resurrect a wait.
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T02:30:00Z'), marker('2026-12-22T01:59:00Z')], NOW), null);
});

test('jobAutoRetryNote words the wait in whole minutes, rounded up', () => {
  assert.equal(jobAutoRetryNote({ status: 'queued', auto_retry_in_sec: 900 }), 'YouTube is busy, retrying in 15 minutes.');
  assert.equal(jobAutoRetryNote({ status: 'queued', auto_retry_in_sec: 841 }), 'YouTube is busy, retrying in 15 minutes.');
  assert.equal(jobAutoRetryNote({ status: 'queued', auto_retry_in_sec: 121 }), 'YouTube is busy, retrying in 3 minutes.');
  assert.equal(jobAutoRetryNote({ status: 'queued', auto_retry_in_sec: 61 }), 'YouTube is busy, retrying in 2 minutes.');
  assert.equal(jobAutoRetryNote({ status: 'queued', auto_retry_in_sec: 60 }), 'YouTube is busy, retrying in about a minute.');
  assert.equal(jobAutoRetryNote({ status: 'queued', auto_retry_in_sec: 1 }), 'YouTube is busy, retrying in about a minute.');
  for (const j of [{}, { status: 'queued' }, { status: 'queued', auto_retry_in_sec: null }, { status: 'queued', auto_retry_in_sec: 0 },
    { status: 'queued', auto_retry_in_sec: -5 }, { status: 'queued', auto_retry_in_sec: NaN }, { status: 'downloading', auto_retry_in_sec: 900 }]) {
    assert.equal(jobAutoRetryNote(j), null, JSON.stringify(j));
  }
});

test('GET /api/jobs/:id exposes auto_retry_in_sec for a held song, and never the marker itself', async () => {
  globalThis.__jobStatus = 'queued';
  const until = new Date(Date.now() + 900e3).toISOString();
  globalThis.__trimEvents = [
    { id: 1, job_id: JOB, stage: 'downloading', phase: 'started', pct: 0, duration_ms: null, detail: null, created_at: 't1' },
    { id: 2, job_id: JOB, stage: 'downloading', phase: 'failed', pct: null, duration_ms: null,
      detail: { auto_retry_until: until, error_code: 'DOWNLOAD_BLOCKED' }, created_at: 't2' },
  ];
  try {
    const res = await get();
    assert.equal(res.status, 200);
    assert.ok(res.body.auto_retry_in_sec > 890 && res.body.auto_retry_in_sec <= 900, String(res.body.auto_retry_in_sec));
    const body = JSON.stringify(res.body);
    assert.equal(body.includes('auto_retry_until'), false, 'the raw marker stays on the server');
    assert.equal(body.includes('DOWNLOAD_BLOCKED'), false);
    for (const e of res.body.events) assert.equal('detail' in e, false);
  } finally {
    globalThis.__jobStatus = undefined;
  }
});

test('GET /api/jobs/:id: auto_retry_in_sec is an explicit null when the song is not held', async () => {
  globalThis.__trimEvents = EVENTS_TRIMMED;
  assert.equal((await get()).body.auto_retry_in_sec, null, 'done job, no marker');
  globalThis.__jobStatus = 'downloading';
  globalThis.__trimEvents = [{ id: 2, job_id: JOB, stage: 'downloading', phase: 'failed', pct: null, duration_ms: null,
    detail: { auto_retry_until: new Date(Date.now() + 900e3).toISOString() }, created_at: 't2' }];
  try {
    assert.equal((await get()).body.auto_retry_in_sec, null, 'the worker has it again');
  } finally {
    globalThis.__jobStatus = undefined;
  }
});

test('autoRetryWaitSec: a newest marker of the wrong shape is null, never a numeric or an older wait', () => {
  const ahead = NOW + 900e3;
  assert.equal(autoRetryWaitSec('queued', [marker(ahead)], NOW), null, 'a number still ahead is not the shape');
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T02:10:00Z'), marker(ahead)], NOW), null, 'newest is a number');
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T02:10:00Z'), marker('soon')], NOW), null, 'newest is unparseable');
  assert.equal(autoRetryWaitSec('queued', [marker('2026-12-22T02:10:00Z'), marker(null)], NOW), null, 'newest is null');
});

test('GET /api/jobs/:id sends only validated song parts, from the extracting/completed row', async () => {
  const row = (detail, phase = 'completed') => ({ id: 4, job_id: JOB, stage: 'extracting', phase, pct: 100, duration_ms: null, detail, created_at: 't4' });
  const good = { start_sec: 0, end_sec: 12, label: 'intro', confidence: 0.9 };
  globalThis.__trimEvents = [...EVENTS_TRIMMED, row({ song_parts: [{ ...good, cost_usd: 0.4242 }] })];
  assert.deepEqual((await get()).body.song_parts, [good]);
  globalThis.__trimEvents = [...EVENTS_TRIMMED, row({ song_parts: [{ ...good, end_sec: 'x' }] })];
  assert.equal((await get()).body.song_parts, null);
  globalThis.__trimEvents = [...EVENTS_TRIMMED, row({ song_parts: [good] }, 'started')];
  assert.equal((await get()).body.song_parts, null);
});
