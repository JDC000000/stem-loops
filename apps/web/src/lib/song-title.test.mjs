// The one rule for showing a song's name: song first, artist small (lib/song-title.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { songName } from './song-title.ts';

const is = (title, song, artist) => assert.deepEqual(songName(title), { song, artist }, title);

test('exactly one " - ": the song and the artist', () => {
  is('Creedence Clearwater Revival - Proud Mary', 'Proud Mary', 'Creedence Clearwater Revival');
  is('  The Tragically Hip  -  Bobcaygeon ', 'Bobcaygeon', 'The Tragically Hip');
  is('Amy Winehouse \u2013 Valerie', 'Valerie', 'Amy Winehouse');
});

test('none, or more than one: the full title', () => {
  for (const t of ['Proud Mary', 'Proud Mary (Official Audio)', 'CCR - Proud Mary - Live', 'Jay-Z', 'A-ha Take On Me', 'demo.mp3', '']) is(t, t, null);
});

test('a dash inside brackets is not a split', () => {
  is('Fleetwood Mac - Go Your Own Way (Live at the Forum - 1977)', 'Go Your Own Way (Live at the Forum - 1977)', 'Fleetwood Mac');
  is('Proud Mary (Live - 1970)', 'Proud Mary (Live - 1970)', null);
});

test('a missing side or a track number is not an artist', () => {
  for (const t of ['- Proud Mary', 'Proud Mary -', '01 - Proud Mary.mp3']) is(t, t, null);
});

test('hyphens inside a word do not split', () => {
  is('Blink-182 - All the Small Things', 'All the Small Things', 'Blink-182');
});

test('endings about the upload go, one after the other', () => {
  for (const end of ['(Official Music Video)', '(Official Audio)', '[Official Video]', '(Lyrics)', '(Lyric Video)', '[HD]', '(Official Video) [4K]', '(2009 Remaster)', '(Remastered 2009)', '[HD Remastered]', '(OFFICIAL VIDEO HD)', '(Video with Lyrics)'])
    is(`Queen - Radio Ga Ga ${end}`, 'Radio Ga Ga', 'Queen');
});

test('endings about the song stay', () => {
  for (const end of ['(Live at Wembley)', '(Acoustic)', '(feat. David Bowie)', '(Live Video)', '[Remix]', '(1984)', '(Part 2)'])
    is(`Queen - Radio Ga Ga ${end}`, `Radio Ga Ga ${end}`, 'Queen');
  is('Queen - Radio Ga Ga (Live) (Official Video)', 'Radio Ga Ga (Live)', 'Queen');
});

test('a song that is nothing but such an ending keeps it', () => {
  is('India Arie - (Video)', '(Video)', 'India Arie');
});

test('a last piece about the upload goes; any other second dash leaves the title whole', () => {
  is('Fleetwood Mac - Go Your Own Way (Live at the Forum, Los Angeles, 1977) - Full Performance', 'Go Your Own Way (Live at the Forum, Los Angeles, 1977)', 'Fleetwood Mac');
  is('Queen - Radio Ga Ga - Official Video', 'Radio Ga Ga', 'Queen');
  is('Queen - Radio Ga Ga - 2009 Remaster', 'Radio Ga Ga', 'Queen');
  is('Queen - Radio Ga Ga (Official Video) - HD', 'Radio Ga Ga', 'Queen');
  for (const t of ['CCR - Proud Mary - Live', 'Queen - Radio Ga Ga - Acoustic - HD']) is(t, t, null);
});
