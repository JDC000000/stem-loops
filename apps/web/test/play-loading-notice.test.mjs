// 27C PR-2 (Jon 12-12, via session 27A on #414): "Chords ready · loading audio…" while the
// stems load, when the song's chords are already on the stage. The pure words layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadingNoticeText, LOADING_STEMS_TEXT, CHORDS_READY_TEXT } from '../src/lib/play/loading-notice.ts';

const words = (s) => s.replace(/[·…()]/g, ' ').trim().split(/\s+/).filter(Boolean).length;

test('without chords: today\'s loading notice, unchanged', () => {
  assert.equal(LOADING_STEMS_TEXT, 'Loading the stems…');
  assert.equal(loadingNoticeText({ hasChords: false }), 'Loading the stems…');
});

test('with chords: "Chords ready · loading audio…" (plain, <= 8 words, no hype)', () => {
  assert.equal(CHORDS_READY_TEXT, 'Chords ready · loading audio…');
  assert.equal(loadingNoticeText({ hasChords: true }), 'Chords ready · loading audio…');
  for (const s of [CHORDS_READY_TEXT, LOADING_STEMS_TEXT, loadingNoticeText({ hasChords: true, loaded: 3, total: 6 })]) {
    assert.ok(words(s) <= 8, `${s}: ${words(s)} words`);
    assert.doesNotMatch(s, /!|instant|magic|amazing/i);
  }
});

test('the stem count: rendered only when BOTH numbers are present (27A adds them to Phase later)', () => {
  assert.equal(loadingNoticeText({ hasChords: true, loaded: 3, total: 6 }), 'Chords ready · loading audio… (3 of 6)');
  assert.equal(loadingNoticeText({ hasChords: false, loaded: 0, total: 6 }), 'Loading the stems… (0 of 6)');
  assert.equal(loadingNoticeText({ hasChords: true, loaded: 6, total: 6 }), 'Chords ready · loading audio… (6 of 6)');
  // Missing or partial: no count, never "(undefined of 6)" / "(3 of null)".
  for (const o of [{}, { loaded: 3 }, { total: 6 }, { loaded: null, total: 6 }, { loaded: 3, total: null }, { loaded: undefined, total: undefined }]) {
    assert.equal(loadingNoticeText({ hasChords: true, ...o }), CHORDS_READY_TEXT, JSON.stringify(o));
    assert.equal(loadingNoticeText({ hasChords: false, ...o }), LOADING_STEMS_TEXT, JSON.stringify(o));
  }
  // Nonsense counts are not shown either.
  for (const o of [{ loaded: 7, total: 6 }, { loaded: -1, total: 6 }, { loaded: 0, total: 0 }, { loaded: 1.5, total: 6 }, { loaded: NaN, total: 6 }, { loaded: '3', total: '6' }]) {
    assert.equal(loadingNoticeText({ hasChords: true, ...o }), CHORDS_READY_TEXT, JSON.stringify(o));
  }
});
