// REAL-BROWSER GATE: a wide playing chord never moves the chord grid (jury round 5, 24 December).
// With F♯m playing, "NEXT D" dropped under the big chord and the grid went from 292 px to 382 px.
//
// THE RULE (ChordOverlay.tsx, "steady row"), decided once per song and stage: on a phone held upright, at the usual
// text size, when every chord fits on one line of 72 px or more beside its Next, over the song's tallest two lines
// of bars, the big chord's row has one height all through the song. Every other song, and every other screen, is
// laid out as before. So this gate has two halves:
//   * steady songs: one place for the bars, the name 72 px or more, Next beside it, every bar line inside the stage;
//   * the rest: the layout recorded on the code before the rule (24 December, e41fdf34), beat by beat.
// Real PlayerView, real CSS.
//
//   CHORD_GATE_SRC      apps/web checkout to bundle (default: this one)
//   CHORD_ROW_RECORD=1  print the recorded rows instead of checking them (run it with CHORD_GATE_SRC on that code)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WEB, bundle, chromium, moveTo, open, synth } from './chord-phone-view.harness.mjs';

let browser;
let built;
before(async () => {
  built = await bundle();
  browser = await chromium.launch();
});
after(() => browser?.close());

const read = () => {
  const el = (id) => document.querySelector(`[data-testid="${id}"]`);
  const name = el('playhead-now-name');
  const range = document.createRange();
  range.selectNodeContents(name);
  const lines = [...document.querySelectorAll('[data-testid^="phone-line-"]')].map((l) => l.getBoundingClientRect());
  return {
    steady: !!document.querySelector('[data-steady]'),
    // The sizes asked for, not a frame of Next's growth on the last beat.
    now: name.textContent, px: parseFloat(name.style.fontSize), next: el('phone-next-name') ? parseFloat(el('phone-next-name').style.fontSize) : 0,
    right: range.getBoundingClientRect().right,
    nextLeft: el('phone-next') ? Math.min(el('phone-next').getBoundingClientRect().left, el('phone-next-name').getBoundingClientRect().left) : Infinity,
    nextRight: el('phone-next-name')?.getBoundingClientRect().right ?? 0,
    grid: lines.length ? Math.round(lines[0].top) : null, bottom: lines.length ? Math.max(...lines.map((l) => l.bottom)) : 0, lines: lines.length,
    stage: el('phone-chords').getBoundingClientRect().bottom,
  };
};

/** Every sample of a steady song: one place for the bars, and nothing cut, covered or too small. */
function assertSteady(seen, width, what) {
  const tops = [...new Set(seen.map((s) => s.grid))];
  assert.equal(tops.length, 1, `${what}: the bars are at ${tops}: ${JSON.stringify(seen.find((s) => s.grid !== seen[0].grid))}`);
  for (const s of seen) {
    const where = `${what}: ${JSON.stringify(s)}`;
    assert.ok(s.steady, `not steady all through: ${where}`);
    assert.ok(s.px >= 72, `too small: ${where}`);
    assert.ok(s.nextLeft >= s.right - 0.5 && s.nextRight <= width, `Next is not at the right of the chord: ${where}`);
    assert.ok(s.lines >= 1 && s.bottom <= s.stage + 0.5, `the bars are cut: ${where}`);
  }
}

/** Walks the song: the given beats of every bar but the last (a song's last chord has no Next, issue #1039). */
async function walk(vp, { payload, grid, beat }, { chordMode = 'simple', loop = null, beats = [0.3, 3.4], bars }) {
  const { ctx, page, errors } = await open(browser, built, vp, { pos: 0.6, grid, sections: [], payload, chordMode, loop });
  try {
    const seen = [];
    for (const bar of bars)
      for (const at of beats) {
        await moveTo(page, 0.5 + (bar * 4 + at) * beat, loop);
        seen.push({ bar, at, ...(await page.evaluate(read)) });
      }
    assert.deepEqual(errors, []);
    return seen;
  } finally {
    await ctx.close();
  }
}
const upTo = (n) => Array.from({ length: n }, (_, i) => i);

const LABELS = ['A:maj', 'F#:min', 'C#:min7', 'Bb:maj7'];
/** Bar by bar in this order, then the other way round: each chord stands beside a narrow and a wide Next. */
const ORDER = [0, 1, 2, 3, 0, 3, 2, 1, 0, 1, 2, 3, 0, 3, 2, 1, 0, 1, 2, 3, 0, 3, 2, 1];
for (const vp of [[375, 667], [390, 844], [430, 932]])
  for (const chordMode of ['simple', 'detailed'])
    test(`${vp.join('x')}, ${chordMode}: the bars stay where they are through A, F♯m, C♯m7, B♭maj7`, async () => {
      const seen = await walk(vp, synth(ORDER.map((i) => [[LABELS[i], 4]]), 100), { chordMode, bars: upTo(ORDER.length - 1) });
      assert.deepEqual([...new Set(seen.map((s) => s.now))].sort(), ['A', 'B♭maj7', 'C♯m7', 'F♯m']);
      assertSteady(seen, vp[0], vp.join('x'));
    });

for (const vp of [[360, 640], [375, 667], [390, 664], [412, 915]])
  test(`${vp.join('x')}: the bars stay where they are through everyday chords, in a loop too`, async () => {
    const song = synth(upTo(16).map((i) => [[['A:maj', 'F#:min', 'D:maj', 'E:7', 'B:min', 'G:maj', 'A:maj', 'F#:min'][i % 8], 4]]), 100);
    assertSteady(await walk(vp, song, { bars: upTo(15) }), vp[0], 'whole song');
    const loop = { startSec: 0.5, endSec: 0.5 + 24 * song.beat };
    const looped = await walk(vp, song, { bars: upTo(6), loop });
    assertSteady(looped, vp[0], 'loop');
  });

/** Twenty bars, four to a line: the first and the fourth line are tall (four one-beat chords in every bar). */
const tallLines = (first, fourth) => Array.from({ length: 20 }, (_, i) =>
  i < 4 ? first.map((l) => [l, 1]) : i >= 12 && i < 16 ? fourth.map((l) => [l, 1]) : [[['A:maj', 'D:maj', 'E:maj', 'F#:min'][i % 4], 4]]);

// Any song: steady from its first chord to the last but one, or not at all. Seeded names, from plain to the longest.
const NAMES = [
  ['A:maj', 'D:maj', 'E:maj', 'F#:min', 'B:min', 'G:maj', 'E:7'],
  ['A:min7', 'G:maj7', 'D:maj7', 'E:min', 'F#:min7', 'C:maj'],
  ['F#:min', 'C#:min7/5', 'Bb:maj7', 'C#:maj7/3', 'F#:hdim7', 'D:maj/3'],
];
for (const vp of [[360, 640], [375, 548], [375, 667], [393, 660], [412, 915]])
  test(`${vp.join('x')}: a song is steady all through or not at all, and never cut when it is`, async () => {
    let seed = vp[0] * vp[1];
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const [n, names] of NAMES.entries())
      for (const per of [1, 4]) {
        const song = synth(upTo(10).map(() => upTo(per).map(() => [names[Math.floor(random() * names.length)], 4 / per])), 100);
        // Without the song's last chord, however long it is held: it has no Next (issue #1039).
        const seen = (await walk(vp, song, { chordMode: per === 1 ? 'simple' : 'detailed', beats: [0.3, 2.3], bars: upTo(9) })).filter((s) => s.next > 0);
        const what = `names ${n}, ${per} a bar`;
        if (seen.some((s) => s.steady)) assertSteady(seen, vp[0], what);
      }
  });

// The demo songs' own charts. Which of them are steady is part of the promise.
const BPM = { 'lucky-ticket': 102, 'im-asking-you': 128, offline: 95 };
/* DEMO-START */
const STEADY_DEMOS = {
  '360x800': ['lucky-ticket', 'im-asking-you', 'offline'],
  '375x667': ['lucky-ticket', 'im-asking-you', 'offline'],
  '390x664': ['lucky-ticket', 'im-asking-you', 'offline'],
  '390x844': ['lucky-ticket', 'im-asking-you', 'offline'],
  '412x915': ['lucky-ticket', 'im-asking-you', 'offline'],
};
/* DEMO-END */
for (const vp of [[360, 800], [375, 667], [390, 664], [390, 844], [412, 915]])
  test(`${vp.join('x')}: the demo songs`, async () => {
    const steady = [];
    for (const [slug, bpm] of Object.entries(BPM)) {
      const payload = JSON.parse(readFileSync(join(WEB, `test/fixtures/demo-chords/${slug}.json`), 'utf8'));
      const chords = payload.segments.filter((s) => s.label !== 'N');
      const grid = { beatSec: 60 / bpm, anchorSec: chords[0].start_sec, measured: true };
      const { ctx, page, errors } = await open(browser, built, vp, { pos: chords[0].start_sec + 0.1, grid, sections: [], payload, chordMode: 'simple' });
      try {
        const seen = [];
        for (const c of chords.slice(0, -1).filter((_, i) => i % 4 === 0 || i > chords.length - 12)) {
          await moveTo(page, c.start_sec + 0.12);
          if (await page.$('[data-testid="phone-next"]')) seen.push(await page.evaluate(read));
        }
        assert.deepEqual(errors, []);
        if (!seen.some((s) => s.steady)) continue;
        assertSteady(seen, vp[0], slug);
        steady.push(slug);
      } finally {
        await ctx.close();
      }
    }
    if (process.env.CHORD_ROW_RECORD) console.log(`DEMO  '${vp.join('x')}': ${JSON.stringify(steady)},`);
    else assert.deepEqual(steady, STEADY_DEMOS[vp.join('x')]);
  });

// Everything the rule leaves alone: chord size, Next's size, the bars' top and bottom ("-": no bars), beat by beat.
const HARD = {
  wide: tallLines(['A:maj', 'F#:min', 'D:maj', 'E:maj'], ['C#:min7', 'Bb:maj7', 'D:maj', 'E:maj']),
  slash: tallLines(['Eb:maj7', 'F#:min7/5', 'Bb:maj7', 'C#:hdim7'], ['C#:min7/5', 'Bb:maj7/3', 'A:maj', 'E:maj']),
};
/* AS-BEFORE-START */
const AS_BEFORE = {
  '320x568|simple|wide': '96/44/239-380 96/64/239-380 96/64/239-380 96/64/239-380 96/44/239-380 96/44/239-380 96/44/239-380 96/44/239-380 96/64/239-380 120/44/264-380 120/44/264-380 120/64/264-380 96/44/306-380 96/44/306-380 96/44/306-380 120/64/- 72/44/- 120/44/- 120/64/- 120/44/- 120/44/- 96/44/- 96/64/- 120/64/- 120/44/264-380 120/44/264-380 120/64/264-380',
  '320x568|detailed|wide': '96/64/239-380 72/46/239-380 96/64/239-380 96/64/239-380 72/46/239-380 96/64/239-380 96/44/239-380 96/44/239-380 96/64/239-380 120/44/264-380 120/44/264-380 120/64/264-380 96/44/306-380 96/44/306-380 96/44/306-380 96/64/- 72/46/- 120/54/- 96/64/- 72/46/- 120/54/- 96/64/- 72/46/- 120/64/- 120/44/264-380 120/44/264-380 120/64/264-380',
  '320x568|simple|slash': '72/44/- 72/54/- 72/64/- 72/64/- 120/44/- 120/44/- 96/44/239-380 96/44/239-380 96/64/239-380 120/44/264-380 120/44/264-380 120/64/264-380 96/44/306-380 96/44/306-380 96/44/306-380 120/50/- 72/44/- 120/44/- 120/64/- 120/44/- 120/44/- 72/44/- 72/64/- 120/64/- 120/44/264-380 120/44/264-380 120/64/264-380',
  '320x568|detailed|slash': '72/50/- 72/64/- 72/64/- 72/50/- 72/64/- 72/64/- 96/44/239-380 96/44/239-380 96/64/239-380 120/44/264-380 120/44/264-380 120/64/264-380 96/44/306-380 96/44/306-380 96/44/306-380 72/50/- 72/64/- 120/48/- 72/50/- 72/64/- 120/48/- 72/50/- 72/64/- 120/64/- 120/44/264-380 120/44/264-380 120/64/264-380',
  '320x480|simple|wide': '120/44/- 120/64/- 120/64/- 120/64/- 120/44/- 120/44/- 72/44/214-292 72/44/214-292 72/46/214-292 72/44/214-292 72/44/214-292 72/46/214-292 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 120/44/- 120/64/- 120/44/- 120/44/- 72/44/- 72/46/- 120/64/- 72/44/214-292 72/44/214-292 72/46/214-292',
  '320x480|detailed|wide': '120/64/- 96/64/- 120/64/- 120/64/- 96/64/- 120/64/- 72/44/214-292 72/44/214-292 72/46/214-292 72/44/214-292 72/44/214-292 72/46/214-292 72/32/214-292 72/32/214-292 72/32/214-292 72/44/- 72/46/- 120/54/- 72/44/- 72/46/- 120/54/- 72/44/- 72/46/- 120/64/- 72/44/214-292 72/44/214-292 72/46/214-292',
  '320x480|simple|slash': '72/44/- 72/44/- 72/44/- 72/44/- 120/44/- 120/44/- 72/44/214-292 72/44/214-292 72/46/214-292 72/44/214-292 72/44/214-292 72/46/214-292 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 120/44/- 120/64/- 120/44/- 120/44/- 40/32/149-302 40/32/149-302 120/64/- 72/44/214-292 72/44/214-292 72/46/214-292',
  '320x480|detailed|slash': '72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/214-292 72/44/214-292 72/46/214-292 72/44/214-292 72/44/214-292 72/46/214-292 72/44/- 72/44/- 72/44/- 28/32/180-427 72/44/- 72/44/- 28/32/180-427 72/44/- 72/44/- 28/32/55-302 72/44/- 120/64/- 72/44/214-292 72/44/214-292 72/46/214-292',
  '667x375|simple|wide': '96/44/219-359 96/64/219-359 96/64/219-359 96/64/219-359 96/44/219-359 96/44/219-359 96/44/219-359 96/44/219-359 96/64/219-359 120/44/244-359 120/44/244-359 120/64/244-359 96/44/286-359 96/44/286-359 96/44/286-359 72/32/219-359 72/32/248-356 96/44/219-359 96/64/219-359 96/44/219-359 96/44/219-359 72/44/219-359 72/46/219-359 96/64/219-359 120/44/244-359 120/44/244-359 120/64/244-359',
  '667x375|detailed|wide': '96/64/219-359 96/64/219-359 96/64/219-359 96/64/219-359 96/64/219-359 96/64/219-359 96/44/219-359 96/44/219-359 96/64/219-359 120/44/244-359 120/44/244-359 120/64/244-359 96/44/286-359 96/44/286-359 96/44/286-359 56/32/179-473 56/32/179-473 56/32/179-473 56/32/179-473 56/32/179-473 56/32/179-473 56/32/81-375 56/32/81-375 56/32/81-375 120/44/244-359 120/44/244-359 120/64/244-359',
  '667x375|simple|slash': '36/32/179-332 36/32/179-332 72/46/194-347 56/32/179-362 72/44/194-347 72/44/194-347 96/44/219-359 96/44/219-359 96/64/219-359 120/44/244-359 120/44/244-359 120/64/244-359 96/44/286-359 96/44/286-359 96/44/286-359 72/32/248-356 72/44/219-359 96/44/219-359 96/64/219-359 96/44/219-359 96/44/219-359 72/32/248-356 72/32/248-356 96/64/219-359 120/44/244-359 120/44/244-359 120/64/244-359',
  '667x375|detailed|slash': '36/32/179-473 32/32/179-473 36/32/179-473 36/32/81-375 32/32/81-375 56/32/81-375 96/44/219-359 96/44/219-359 96/64/219-359 120/44/244-359 120/44/244-359 120/64/244-359 96/44/286-359 96/44/286-359 96/44/286-359 28/32/179-473 44/32/179-473 56/32/179-473 28/32/179-473 44/32/179-473 56/32/179-473 28/32/81-375 44/32/81-375 56/32/81-375 120/44/244-359 120/44/244-359 120/64/244-359',
  '932x430|simple|wide': '120/44/244-414 120/64/244-414 120/64/244-414 120/64/244-414 120/44/244-414 120/44/244-414 120/44/244-414 120/44/244-414 120/64/244-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/46/194-414 120/44/244-394 120/44/244-394 120/64/244-394',
  '932x430|detailed|wide': '72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 120/44/244-414 120/44/244-414 120/64/244-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 72/46/194-414 120/44/244-394 120/44/244-394 120/64/244-394',
  '932x430|simple|slash': '72/32/194-414 72/36/194-414 72/46/194-414 72/46/194-414 72/44/194-414 72/44/194-414 120/44/244-414 120/44/244-414 120/64/244-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/46/194-414 120/44/244-394 120/44/244-394 120/64/244-394',
  '932x430|detailed|slash': '56/32/179-473 56/32/179-473 56/32/179-473 56/32/136-430 56/32/136-430 56/32/136-430 120/44/244-414 120/44/244-414 120/64/244-414 72/44/194-414 72/44/194-414 72/46/194-414 72/44/194-414 72/44/194-414 72/46/194-414 72/64/283-391 72/46/194-414 72/46/194-414 72/64/283-391 72/46/194-414 72/46/194-414 72/64/283-391 72/46/194-414 72/46/194-414 120/44/244-394 120/44/244-394 120/64/244-394',
  '768x1024|simple|wide': '120/44/272-824 120/64/272-824 120/64/272-824 120/64/272-824 120/44/272-824 120/44/272-824 120/44/272-824 120/44/272-824 120/64/272-824 120/44/272-824 120/44/272-824 120/64/272-824 120/44/272-824 120/44/272-824 120/44/272-824 120/48/272-724 120/44/361-813 120/44/272-724 120/64/272-724 120/44/272-724 120/44/272-724 120/44/272-724 120/64/272-724 120/64/272-724 120/44/272-422 120/44/272-422 120/64/272-422',
  '768x1024|detailed|wide': '120/64/272-824 120/64/272-824 120/64/272-824 120/64/272-824 120/64/272-824 120/64/272-824 120/44/272-824 120/44/272-824 120/64/272-824 120/44/272-824 120/44/272-824 120/64/272-824 120/44/272-824 120/44/272-824 120/60/272-824 120/64/361-813 120/64/361-813 120/64/272-724 120/64/361-813 120/64/361-813 120/64/272-724 120/64/361-813 120/64/361-813 120/64/272-724 120/44/272-422 120/44/272-422 120/64/272-422',
  '1280x800|simple|wide': '128/48/401-757 128/96/401-757 128/96/401-757 128/96/401-757 128/48/401-757 128/48/401-757 128/48/401-757 128/48/401-757 128/96/401-757 128/48/401-757 128/48/401-757 128/96/401-757 128/48/401-757 128/48/401-757 128/48/401-757 128/96/401-707 128/48/401-707 128/48/401-707 128/96/401-707 128/48/401-707 128/48/401-707 128/48/401-707 128/96/401-707 128/96/401-707 128/48/401-551 128/48/401-551 128/96/401-551',
  '1280x800|detailed|wide': '128/96/401-757 128/96/401-757 128/96/401-757 128/96/401-757 128/96/401-757 128/96/401-757 128/48/401-757 128/48/401-757 128/96/401-757 128/48/401-757 128/48/401-757 128/96/401-757 128/48/401-757 128/48/401-757 128/96/401-757 128/78/401-707 128/96/401-707 128/96/401-707 128/78/401-707 128/96/401-707 128/96/401-707 128/78/401-707 128/96/401-707 128/96/401-707 128/48/401-551 128/48/401-551 128/96/401-551',
  '375x548|simple|slash': '96/44/- 96/64/- 72/46/- 96/64/- 120/44/- 120/44/- 72/44/214-360 72/44/214-360 72/46/214-360 120/44/264-360 120/44/264-360 120/64/264-360 96/44/306-359 96/44/306-359 96/44/306-359 120/60/- 72/44/- 120/44/- 120/64/- 120/44/- 120/44/- 72/44/- 72/64/- 120/64/- 120/44/264-360 120/44/264-360 120/64/264-360',
  '375x548|detailed|slash': '96/60/- 72/64/- 72/64/- 96/60/- 72/64/- 72/46/- 72/44/214-360 72/44/214-360 72/46/214-360 120/44/264-360 120/44/264-360 120/64/264-360 96/44/306-359 96/44/306-359 96/44/306-359 72/60/- 72/46/- 120/58/- 72/60/- 72/46/- 120/58/- 72/60/- 72/46/- 120/64/- 120/44/264-360 120/44/264-360 120/64/264-360',
  '412x915|simple|slash': '72/44/311-715 72/64/311-715 72/64/311-715 72/64/311-715 120/44/272-715 120/44/272-715 120/44/272-715 120/44/272-715 120/64/272-715 120/44/272-715 120/44/272-715 120/64/272-715 120/44/361-715 120/44/361-715 120/44/361-715 120/64/361-715 72/44/297-714 120/44/272-715 120/64/272-715 120/44/272-715 120/44/272-715 96/44/348-715 96/64/348-715 120/64/272-715 120/44/272-422 120/44/272-422 120/64/272-422',
  '412x915|detailed|slash': '72/64/311-683 72/32/297-670 72/64/311-683 72/64/311-683 72/32/297-670 72/64/311-683 120/44/272-578 120/44/272-578 120/64/272-578 120/44/272-645 120/44/272-645 120/64/272-645 120/44/339-712 120/44/339-712 120/44/339-712 72/32/351-704 72/64/297-670 120/48/272-645 72/32/351-704 72/64/297-670 120/48/272-645 72/32/351-704 72/64/297-670 120/64/272-645 120/44/272-422 120/44/272-422 120/64/272-422',
};
/* AS-BEFORE-END */
for (const [vp, songs] of [
  [[320, 568], ['wide', 'slash']], [[320, 480], ['wide', 'slash']], // too narrow
  [[667, 375], ['wide', 'slash']], [[932, 430], ['wide', 'slash']], // sideways
  [[768, 1024], ['wide']], [[1280, 800], ['wide']], // a tablet, a computer
  [[375, 548], ['slash']], [[412, 915], ['slash']], // names that do not fit beside Next
])
  for (const name of songs)
    for (const chordMode of ['simple', 'detailed'])
      test(`${vp.join('x')}, ${chordMode}, ${name} names: the stage is as it was`, async () => {
        const seen = await walk(vp, synth(HARD[name], 100), { chordMode, beats: [0.3, 1.3, 3.3], bars: [0, 3, 4, 8, 11, 12, 13, 15, 16] });
        const got = seen.map((s) => `${s.px}/${Math.round(s.next)}/${s.grid === null ? '-' : `${s.grid}-${Math.round(s.bottom)}`}`).join(' ');
        const key = `${vp.join('x')}|${chordMode}|${name}`;
        if (process.env.CHORD_ROW_RECORD) console.log(`REC  '${key}': '${got}',`);
        else {
          assert.ok(!seen.some((s) => s.steady));
          assert.equal(got, AS_BEFORE[key]);
        }
      });
