// 27C PR-2 (Jon 12-12, via session 27A on #414): "Chords ready · loading audio…" while the
// stems load, when the song's chords are already on the stage. The pure words layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadingNoticeText, loadingStemCount, LOADING_STEMS_TEXT, CHORDS_READY_TEXT } from '../src/lib/play/loading-notice.ts';

const words = (s) => s.replace(/[·…()]/g, ' ').trim().split(/\s+/).filter(Boolean).length;

test('without chords: today\'s loading notice, unchanged', () => {
  assert.equal(LOADING_STEMS_TEXT, 'Loading the stems…');
  assert.equal(loadingNoticeText({ hasChords: false }), 'Loading the stems…');
});

test('with chords: "Chords ready · loading audio…" (plain, <= 8 words, no hype)', () => {
  assert.equal(CHORDS_READY_TEXT, 'Chords ready · loading audio…');
  assert.equal(loadingNoticeText({ hasChords: true }), 'Chords ready · loading audio…');
  for (const s of [CHORDS_READY_TEXT, LOADING_STEMS_TEXT, `${CHORDS_READY_TEXT} ${loadingStemCount({ loaded: 3, total: 6 })}`]) {
    assert.ok(words(s) <= 8, `${s}: ${words(s)} words`);
    assert.doesNotMatch(s, /!|instant|magic|amazing/i);
  }
});

// R3 (Fable R2 note, 27A): the count is NOT part of the live text. The notice words sit in a
// role="status" node; a count inside it would re-announce the whole notice once per stem.
test('the notice words never carry a stem count, even when counts are passed (the count is its own string)', () => {
  assert.equal(loadingNoticeText({ hasChords: true, loaded: 3, total: 6 }), CHORDS_READY_TEXT);
  assert.equal(loadingNoticeText({ hasChords: false, loaded: 3, total: 6 }), LOADING_STEMS_TEXT);
});

test('the stem count: "(3 of 6)" only when BOTH numbers are present and sane (27A adds them to Phase later)', () => {
  assert.equal(loadingStemCount({ loaded: 3, total: 6 }), '(3 of 6)');
  assert.equal(loadingStemCount({ loaded: 0, total: 6 }), '(0 of 6)');
  assert.equal(loadingStemCount({ loaded: 6, total: 6 }), '(6 of 6)');
  assert.equal(loadingStemCount({ loaded: 1, total: 1 }), '(1 of 1)');
  // Missing or partial: no count, never "(undefined of 6)" / "(3 of null)".
  for (const o of [{}, { loaded: 3 }, { total: 6 }, { loaded: null, total: 6 }, { loaded: 3, total: null }, { loaded: undefined, total: undefined }]) {
    assert.equal(loadingStemCount(o), null, JSON.stringify(o));
  }
  // Nonsense counts are not shown either (R2 B6: a fractional or infinite total, loaded > total,
  // negative, NaN on either side, strings).
  for (const o of [
    { loaded: 3, total: 6.5 }, { loaded: 3, total: Infinity }, { loaded: 3, total: -6 }, { loaded: 3, total: NaN },
    { loaded: 7, total: 6 }, { loaded: -1, total: 6 }, { loaded: 0, total: 0 }, { loaded: 1.5, total: 6 },
    { loaded: NaN, total: 6 }, { loaded: NaN, total: NaN }, { loaded: '3', total: '6' }, { loaded: 3, total: '6' }, { loaded: '3', total: 6 },
  ]) {
    assert.equal(loadingStemCount(o), null, String(o.loaded) + ' of ' + String(o.total));
  }
});
