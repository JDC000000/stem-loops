// Detected song parts (verse, chorus, solo, breakdown): worker event -> API -> player sections.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SONG_PARTS, parseSongParts, songPartsFromEvents } from '../src/lib/song-parts.ts';
import { songPartRegions } from '../src/lib/play/song-part-regions.ts';
import { nameRegions } from '../src/lib/play/sections.ts';
import { phoneSections } from '../src/components/ChordPhone.helpers.ts';

const part = (start_sec, end_sec, label, confidence = 0.9) => ({ start_sec, end_sec, label, confidence });
const SONG = [
  part(0, 12, 'intro'), part(12, 40, 'verse'), part(40, 64, 'chorus'), part(64, 90, 'solo'),
  part(90, 104, 'breakdown', 0.4), part(104, 130, 'chorus'),
];
const event = (detail, over = {}) => ({ stage: 'extracting', phase: 'completed', detail, ...over });

test('a song shows its part names, numbered when they repeat, with "?" where unsure', () => {
  assert.deepEqual(nameRegions(songPartRegions(SONG, 130)).map((r) => r.name),
    ['Intro', 'Verse', 'Chorus 1', 'Solo', 'Breakdown?', 'Chorus 2']);
});

test('one invalid entry rejects the whole list', () => {
  for (const bad of [null, 'x', part(12, 12, 'verse'), part(12, 11, 'verse'), part(12, 40, 'verse', 1.1),
    part(12, 40, 'verse', null), part(12, 40, 7), part('12', 40, 'verse'), part(13, 40, 'verse'), part(11, 40, 'verse')]) {
    assert.equal(parseSongParts([part(0, 12, 'intro'), bad]), null, JSON.stringify(bad));
  }
  for (const raw of [undefined, null, {}, [], 'verse']) assert.equal(parseSongParts(raw), null);
  assert.equal(parseSongParts([part(-1, 12, 'intro')]), null);
});

test('a list longer than MAX_SONG_PARTS is rejected, one exactly that long is not', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => part(i, i + 1, 'verse'));
  assert.equal(parseSongParts(many(MAX_SONG_PARTS)).length, MAX_SONG_PARTS);
  assert.equal(parseSongParts(many(MAX_SONG_PARTS + 1)), null);
});

test('only the four public fields survive', () => {
  assert.deepEqual(parseSongParts([{ ...part(0, 12, 'intro'), cost_usd: 1 }]), [part(0, 12, 'intro')]);
});

test('events: the last extracting/completed row decides; other rows never do', () => {
  const old = event({ song_parts: [part(0, 5, 'verse')] });
  assert.deepEqual(songPartsFromEvents([old, event({ chords: 'ok', song_parts: SONG })]), SONG);
  assert.equal(songPartsFromEvents([old, event({ chords: 'ok' })]), null);
  assert.equal(songPartsFromEvents([old, event(null)]), null);
  assert.equal(songPartsFromEvents([event({ song_parts: SONG }, { stage: 'separating' })]), null);
  assert.equal(songPartsFromEvents([event({ song_parts: SONG }, { phase: 'started' })]), null);
  assert.equal(songPartsFromEvents([]), null);
});

test('regions are clamped to the track; parts past its end are dropped', () => {
  const regions = songPartRegions(SONG, 50);
  assert.deepEqual(regions.map((r) => [r.startSec, r.endSec]), [[0, 12], [12, 40], [40, 50]]);
  assert.equal(songPartRegions(SONG).length, SONG.length);
  assert.equal(songPartRegions(null, 50), null);
});

// What the detector found in the demo song "Lucky Ticket" (102 BPM), rounded.
const LUCKY = [
  part(0, 19.7, 'intro', 0.97), part(19.7, 38.52, 'verse', 0.97), part(38.52, 57.35, 'verse', 0.97),
  part(57.35, 76.17, 'chorus', 0.89), part(76.17, 104.4, 'chorus', 0.87), part(104.4, 123.23, 'verse', 0.95),
  part(123.23, 142.05, 'chorus', 0.57), part(142.05, 160.87, 'chorus', 0.7), part(160.87, 179.69, 'chorus', 0.88),
  part(179.69, 198.49, 'chorus', 0.67), part(198.49, 213.83, 'outro', 0.71),
];

test('neighbours with one name join; a joined part over the limit splits where the detector cut it', () => {
  const regions = songPartRegions(LUCKY, 213.83, '102'); // jobs.bpm can arrive as text
  assert.deepEqual(regions.map((r) => [r.startSec, r.label]), [[0, 'intro'], [19.7, 'verse'], [57.35, 'chorus'],
    [104.4, 'verse'], [123.23, 'chorus'], [160.87, 'chorus'], [198.49, 'outro']]);
  regions.forEach((r, i) => i && assert.equal(r.startSec, regions[i - 1].endSec));
});

test('a joined part is scored by the time-weighted mean, so a sliver cannot change its name', () => {
  const [r] = songPartRegions([part(0, 1, 'verse', 0.1), part(1, 10, 'verse', 0.9)], 10, 120);
  assert.ok(Math.abs(r.confidence - 0.82) < 1e-9);
});

test('every part gets a name: unsure ones keep their number and a "?", an unknown label is "Section N"', () => {
  const song = [part(0, 10, 'intro', 0.6), part(10, 30, 'chorus', 0.9), part(30, 50, 'verse', 0.59),
    part(50, 70, 'chorus', 0.1), part(70, 80, 'mystery'), part(80, 90, 'outro', 0.2)];
  const names = ['Intro', 'Chorus 1', 'Verse?', 'Chorus 2?', 'Section 5', 'Outro?'];
  const regions = songPartRegions(song, 90);
  assert.deepEqual(nameRegions(regions).map((r) => r.name), names);
  assert.deepEqual(phoneSections(regions, 90).map((r) => r.name), names, 'the phone chord view shows the same names');
});

test('a negative confidence rejects the list', () => {
  assert.equal(parseSongParts([part(0, 12, 'intro'), part(12, 40, 'verse', -0.1)]), null);
});

test('the player and the job page are wired to the detected parts', () => {
  const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
  assert.match(src('components/play/Player.tsx'), /songPartRegions\(songParts, snapshot\.durationSec, bpm\) \?\?\s+deriveSections\(/);
  assert.match(src('app/jobs/[id]/JobView.tsx'), /songParts=\{.*\.song_parts\}/);
});

test('a half-second gap between parts rejects the list', () => {
  assert.equal(parseSongParts([part(0, 12, 'intro'), part(12.5, 40, 'verse')]), null);
});

test('before the track length is known (0) the parts are not clamped away', () => {
  assert.equal(songPartRegions(SONG, 0).length, SONG.length);
});

test('parts that all start past the end give null, so the loop rows are used', () => {
  assert.equal(songPartRegions([part(60, 70, 'verse')], 50), null);
});
