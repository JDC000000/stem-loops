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

test('a second half that only names a version is not the song: the song stays', () => {
  for (const v of ['Acoustic', 'Live', 'Live 1977', 'Unplugged', 'Remastered 2015', '2015 Remaster', 'Karaoke Version', 'Acoustic Version', 'Radio Edit', 'Instrumental', 'Demo', 'Take 2', 'Guitar Cover', 'Remix', 'Official Video', 'Full Performance', 'HD', 'Acoustic (Official Video)'])
    is(`Wonderwall - ${v}`, 'Wonderwall', null);
  is('Wonderwall (Official Video) - acoustic', 'Wonderwall', null);
});

test('a version with a place keeps the whole title; a song that only starts like a version is a song', () => {
  for (const t of ['Hotel California - Live at the Forum', 'Creep - Live from London 1994']) is(t, t, null);
  is('Oasis - Live Forever', 'Live Forever', 'Oasis');
  is('Wings - Live and Let Die', 'Live and Let Die', 'Wings');
  is('Ella Fitzgerald - Take Five', 'Take Five', 'Ella Fitzgerald');
  is('India Arie - Video', 'Video', 'India Arie');
  is('Bill Withers - Cover Me', 'Cover Me', 'Bill Withers');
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

test('the demo artist is the catalog\'s', async () => {
  const { DEMO_ARTIST } = await import('./demo-catalog.ts');
  is(`Sunrises - ${DEMO_ARTIST}`, 'Sunrises', DEMO_ARTIST);
});

test('our own demo songs: the song stands before the artist, whatever the dash', () => {
  for (const dash of ['-', '\u2013', '\u2014']) is(`Sunrises ${dash} The Royal Sundowners`, 'Sunrises', 'The Royal Sundowners');
  is('Sunrises - Take 2 - The Royal Sundowners', 'Sunrises - Take 2', 'The Royal Sundowners');
  // The usual way round still works, and a name that only ends alike is somebody else.
  is('The Royal Sundowners - Sunrises', 'Sunrises', 'The Royal Sundowners');
  is('Sunrises - Not The Royal Sundowners', 'Not The Royal Sundowners', 'Sunrises');
  is('- The Royal Sundowners', '- The Royal Sundowners', null);
  is('Sunrises - The Royal Sundowners (Official Video)', 'Sunrises', 'The Royal Sundowners');
  is('Sunrises (Official Video) - The Royal Sundowners', 'Sunrises', 'The Royal Sundowners');
  is('Sunrises - The Royal Sundowners Tribute', 'The Royal Sundowners Tribute', 'Sunrises');
  is('Anti-The Royal Sundowners', 'Anti-The Royal Sundowners', null);
  is('01 - The Royal Sundowners', '01 - The Royal Sundowners', null);
});

test('a long title is read at once, whatever is in it', () => {
  for (const words of [' 111', ' a_1', ' v2_', ' x'])
    for (const start of ['mastered', 'Final Mix', 'Take 2', 'Live', '(HD) mastered']) {
      const title = `Song - ${start}${words.repeat(60)} x`.slice(0, 300);
      const from = performance.now();
      songName(title);
      assert.ok(performance.now() - from < 200, `${title.slice(0, 30)}… took too long`);
    }
});

test("a band's own file named after its mix or master is the song, not the mix", () => {
  for (const v of ['MASTERED BL_TRS 24bit', 'mastered', 'Remastered v2', 'Final Mix 3', 'rough mix', 'Final Master']) is(`Groove With You - ${v}`, 'Groove With You', null);
  is('Metallica - Master of Puppets', 'Master of Puppets', 'Metallica');
  is('Europe - The Final Countdown', 'The Final Countdown', 'Europe');
  is('Pearl Jam - Final Mixtape', 'Final Mixtape', 'Pearl Jam');
  for (const real of ['Mastered by Fear', 'Masterpiece', 'Masteredx', 'Not Mastered', 'Final Mix of the Night', 'Remastered Hits', 'Final Master Plan', 'Rough Mix (Interlude)']) is(`Death - ${real}`, real, 'Death');
});
