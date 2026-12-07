// Song lists labelled every upload by its UUID (W4 j1, 2026-11-13): jobs.title is NULL for
// uploads and the page fell back to the id. Design audit #12: and a titled-less link song showed
// its raw URL or "youtube.com · <video id>". Now it is "YouTube song".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobLabel, shortSource, processingHeading, SHORT_SOURCE_MAX, YOUTUBE_SONG_LABEL } from './job-label.ts';

const ID = '90907f5c-1577-423c-b1c4-52ea6a785bfe';
const PAGE = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'account', 'page.tsx');

test('upload job with NULL title is labelled by its file name, not its id', () => {
  assert.equal(jobLabel({ id: ID, title: null, original_filename: 'w4-song-40s-120bpm.mp3' }), 'w4-song-40s-120bpm.mp3');
});

test('title wins when set; blank strings fall through', () => {
  assert.equal(jobLabel({ id: ID, title: 'My Song', original_filename: 'a.mp3' }), 'My Song');
  assert.equal(jobLabel({ id: ID, title: '  ', original_filename: 'a.mp3' }), 'a.mp3');
});

test('a link song with no title is "YouTube song": never the URL, a video ID or the row id', () => {
  for (const u of ['https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'youtu.be/dQw4w9WgXcQ']) {
    assert.equal(jobLabel({ id: ID, title: null, original_filename: null, youtube_url: u }), 'YouTube song', u);
  }
  // A blank title or file name falls through to the link, and a blank link to "Your song".
  assert.equal(jobLabel({ id: ID, title: ' ', original_filename: '', youtube_url: 'https://youtu.be/x' }), 'YouTube song');
  assert.equal(jobLabel({ id: ID, title: null, original_filename: null, youtube_url: null }), 'Your song');
  assert.equal(jobLabel({ id: ID, youtube_url: '   ' }), 'Your song');
  assert.equal(jobLabel({ id: ID }), 'Your song');
  assert.equal(jobLabel({}), 'Your song');
});

test('a title or file name still beats the link', () => {
  assert.equal(jobLabel({ id: ID, title: 'Lucky Ticket', youtube_url: 'https://youtu.be/x' }), 'Lucky Ticket');
  assert.equal(jobLabel({ id: ID, original_filename: 'a.mp3', youtube_url: 'https://youtu.be/x' }), 'a.mp3');
});

test('shortSource: a plain name, never a path or an ID', () => {
  assert.equal(shortSource('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), YOUTUBE_SONG_LABEL);
  assert.equal(shortSource('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'YouTube song');
  assert.equal(shortSource('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'), 'YouTube song');
  assert.equal(shortSource('https://soundcloud.com/artist/track-name'), 'soundcloud.com');
  assert.equal(shortSource('https://m.example.org/a/b?c=d'), 'example.org');
  assert.equal(shortSource('not a link at all'), 'Your song');
  assert.equal(shortSource('ftp://youtube.com/x'), 'Your song');
  assert.equal(shortSource('javascript:alert(1)'), 'Your song');
});

test('shortSource: an overlong host is clipped to SHORT_SOURCE_MAX with an ellipsis', () => {
  const out = shortSource(`https://${'a'.repeat(100)}.com/x`);
  assert.equal(out.length, SHORT_SOURCE_MAX);
  assert.ok(out.endsWith('…'));
  const exact = `${'b'.repeat(SHORT_SOURCE_MAX - 4)}.com`;
  assert.equal(shortSource(`https://${exact}/`), exact, 'a host of exactly SHORT_SOURCE_MAX characters is not clipped');
});

test('processingHeading: title, then file name, then the link name (drawn smaller), then "Your song"', () => {
  assert.deepEqual(processingHeading({ title: 'T', original_filename: 'f.mp3', youtube_url: 'https://youtu.be/x' }), { text: 'T', isSource: false });
  assert.deepEqual(processingHeading({ title: null, original_filename: 'f.mp3' }), { text: 'f.mp3', isSource: false });
  assert.deepEqual(processingHeading({ youtube_url: 'https://youtu.be/dQw4w9WgXcQ' }), { text: 'YouTube song', isSource: true });
  assert.deepEqual(processingHeading({}), { text: 'Your song', isSource: false });
});

test('the account page has no "Recent jobs" list: no jobs query, no jobLabel, no job links', () => {
  const src = readFileSync(PAGE, 'utf8');
  assert.doesNotMatch(src, /Recent jobs|jobLabel|recentJobs|FROM jobs|\/jobs\//);
  const jsx = src.replace(/\{\/\*[\s\S]*?\*\/\}|\/\/[^\n]*/g, '');
  assert.doesNotMatch(jsx, />[^<>{}]*\bjobs?\b/i, 'user copy on /account says job');
});
