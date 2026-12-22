// Detected song parts (verse, chorus, solo, breakdown): worker event -> API -> player sections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SONG_PARTS, parseSongParts, songPartRegions, songPartsFromEvents } from '../src/lib/song-parts.ts';
import { nameRegions } from '../src/lib/play/sections.ts';

const part = (start_sec, end_sec, label, confidence = 0.9) => ({ start_sec, end_sec, label, confidence });
const SONG = [
  part(0, 12, 'intro'), part(12, 40, 'verse'), part(40, 64, 'chorus'), part(64, 90, 'solo'),
  part(90, 104, 'breakdown', 0.4), part(104, 130, 'chorus'),
];
const event = (detail, over = {}) => ({ stage: 'extracting', phase: 'completed', detail, ...over });

test('a song shows its part names, numbered when they repeat, and "Part N" where unsure', () => {
  assert.deepEqual(nameRegions(songPartRegions(SONG, 130)).map((r) => r.name),
    ['Intro', 'Verse', 'Chorus 1', 'Solo', 'Part 5', 'Chorus 2']);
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
