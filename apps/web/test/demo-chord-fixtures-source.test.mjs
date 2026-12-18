// 28C PR-24 (ASTRA R03, part 1): the demo-song chord fixtures must not drift from their sources.
//
// test/fixtures/demo-chords/{lucky-ticket,im-asking-you,offline}.json drive the chord-stage
// gates (chord-phone-view, chord-chip-fit, chord-transition-sampling, play-simplify-chords,
// chord-stage-phase-a). They were fetched from production on 2026-11-21 (each file's `_source`).
//
// WHERE THE REAL DATA LIVES (read-only survey, 28C PR-24):
//   * chord segments: the worker's R2 artifact jobs/<id>/play.chords.json (worker
//     storage/r2_uploader.py play_chords_r2_key), served by GET /api/jobs/<id>/play-chords as
//     a signed R2 URL. NOT in the repo; this test does not fetch it (no prod reads).
//   * bpm / key: the prod `jobs` row (bpm, musical_key); in the repo as the poster copy in
//     src/lib/demo-catalog.ts (bpm + key, "the values Jon confirmed and that the prod rows
//     now carry").
//   * sections: the prod `loops` rows (GET /api/jobs/<id>); in the repo as a separate snapshot,
//     test/fixtures/demo-section-rows.json (fetched 2026-11-20, one day before the chord
//     fixtures, with the chord artifact's duration).
//
// So this test pins what CAN be checked in-repo:
//   1. each fixture against demo-catalog.ts (slug, job id prefix, bpm);
//   2. each fixture's sections, bpm and duration against demo-section-rows.json (an
//      independent snapshot: field for field);
//   3. the segment stream's own shape (starts at 0, contiguous, ends at the duration);
//   4. the chord data itself, frozen: segment count, the exact set of chord labels each demo
//      uses, and a sha256 of the (start, end, label) stream, so an edit to a fixture is a
//      deliberate, reviewed change of this file too (and must say where the new data came from);
//   5. the one published fact about the data: TSD-V3-DELTA §12.12 (known defects) "on the Lucky Ticket demo
//      87 of 201 chord segments are shorter than one beat".
// What it cannot check (the live R2 artifact, the live key) is listed in the PR's Residue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_SONGS } from '../src/lib/demo-catalog.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUGS = ['lucky-ticket', 'im-asking-you', 'offline'];
const fixture = (slug) => JSON.parse(readFileSync(join(HERE, 'fixtures/demo-chords', `${slug}.json`), 'utf8'));
const ROWS = JSON.parse(readFileSync(join(HERE, 'fixtures/demo-section-rows.json'), 'utf8')).songs;

// Frozen from the fixtures at base 405f4b9 (fetched from prod 2026-11-21).
const FROZEN = {
  'lucky-ticket': {
    segments: 201,
    sha256: '2685168cfdbeba54dc39f6df07a850738f64fe3d234a8faa0e83597b99f06f58',
    labels: ['A', 'A:7', 'A:min', 'B', 'B:7', 'B:min', 'B:min7', 'C#:7', 'C#:min', 'C#:min7', 'D', 'D:maj7', 'E:min', 'E:min7', 'F#:min', 'F#:min6', 'F#:min7', 'G', 'G:maj7', 'N'],
  },
  'im-asking-you': {
    segments: 154,
    sha256: '7c1d4a8e7c7f8d9e8aef2a143dbd08533f5a3bd0106b3ae224154d138b9cf834',
    labels: ['A:min', 'A:min7', 'C', 'D', 'D:7', 'D:min', 'D:min7', 'E:7', 'F', 'F#:dim', 'F:min', 'G', 'G:7', 'N'],
  },
  offline: {
    segments: 198,
    sha256: '75963fe0bb58b17296312cd0e23419f309fee99e75b297c8d48388b534cb2ffa',
    labels: ['A', 'A:min', 'A:min7', 'B', 'B:7', 'B:min', 'B:min7', 'C', 'C:maj7', 'D', 'E', 'E:7', 'E:min', 'E:min7', 'F#:min7', 'G', 'G:maj7', 'N'],
  },
};

test('the demo-chords fixtures are exactly the three catalog demos', () => {
  assert.deepEqual(DEMO_SONGS.map((d) => d.slug), SLUGS);
  assert.deepEqual(Object.keys(ROWS).sort(), [...SLUGS].sort());
  assert.deepEqual(Object.keys(FROZEN), SLUGS);
});

for (const slug of SLUGS) {
  test(`${slug}: slug, job id prefix and bpm match src/lib/demo-catalog.ts`, () => {
    const f = fixture(slug);
    const c = DEMO_SONGS.find((d) => d.slug === slug);
    assert.ok(c, `${slug} is not in DEMO_SONGS`);
    assert.equal(f.slug, slug);
    assert.equal(f.job_id_prefix, c.idPrefix);
    assert.equal(f.bpm, c.bpm, `${slug}: fixture bpm ${f.bpm}, catalog ${c.bpm}`);
    assert.match(f._source, /\/play-chords/, `${slug}: the fixture must say where its segments came from`);
  });

  test(`${slug}: sections, bpm and duration match test/fixtures/demo-section-rows.json field for field`, () => {
    const f = fixture(slug);
    const r = ROWS[slug];
    assert.equal(f.bpm, Number(r.bpm));
    assert.equal(f.duration_sec, r.duration_sec);
    assert.equal(f.sections.length, r.rows.length, `${slug}: ${f.sections.length} sections, ${r.rows.length} rows`);
    f.sections.forEach((s, i) => {
      const row = r.rows[i];
      assert.equal(s.label, row.section_label, `${slug} section ${i} label`);
      assert.equal(s.start_sec, Number(row.start_sec), `${slug} section ${i} start`);
      assert.equal(s.end_sec, Number(row.end_sec), `${slug} section ${i} end`);
      assert.equal(Number(row.bpm), f.bpm, `${slug} row ${i} bpm`);
    });
  });

  test(`${slug}: the segment stream starts at 0, is contiguous, and ends at the duration`, () => {
    const f = fixture(slug);
    const segs = f.segments;
    assert.ok(segs.length > 0);
    assert.equal(segs[0].start_sec, 0);
    segs.forEach((s, i) => {
      assert.ok(s.end_sec > s.start_sec, `${slug} segment ${i} is empty or reversed`);
      assert.equal(typeof s.label, 'string');
      assert.match(s.label, /^(N|X|[A-G][#b]?(:[a-z0-9]+)?(\/[0-9b#]+)?)$/, `${slug} segment ${i} label ${s.label}`);
      if (i > 0) assert.equal(s.start_sec, segs[i - 1].end_sec, `${slug}: gap or overlap before segment ${i}`);
    });
    assert.equal(segs.at(-1).end_sec, f.duration_sec);
  });

  test(`${slug}: the chord data is the 2026-11-21 production snapshot (count, label set, sha256)`, () => {
    const f = fixture(slug);
    const want = FROZEN[slug];
    assert.equal(f.segments.length, want.segments);
    assert.deepEqual([...new Set(f.segments.map((s) => s.label))].sort(), want.labels);
    const stream = JSON.stringify(f.segments.map((s) => [s.start_sec, s.end_sec, s.label]));
    assert.equal(createHash('sha256').update(stream).digest('hex'), want.sha256, `${slug}: the segments changed; if on purpose, re-freeze here and record the new source`);
  });
}

test('TSD-V3-DELTA §12.12: on the Lucky Ticket demo 87 of 201 chord segments are shorter than one beat', () => {
  const f = fixture('lucky-ticket');
  const beat = 60 / f.bpm;
  assert.equal(f.segments.length, 201);
  assert.equal(f.segments.filter((s) => s.end_sec - s.start_sec < beat).length, 87);
});
