// REAL-BROWSER GATE: a wide playing chord never moves the chord grid (jury round 5, 24 December).
// With F♯m playing, "NEXT D" dropped under the big chord and the grid went from 292 px to 382 px.
// Real PlayerView, real CSS, 375, 390 and 430 px wide, normal and enlarged text, both chord views (at 360 px one pair, B♭maj7 before C♯m7, has no room):
// through A, F♯m, C♯m7 and B♭maj7 the grid's top is the same, Next stays at the right of the big chord
// in its row, no name leaves the screen, and neither lies over the other. On 320 px wide phones the chord, Next and
// the bars do not all fit at 72 px, so the stage there is as it was: the last rows hold it to recorded values.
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

const NAMES = ['A', 'F♯m', 'C♯m7', 'B♭maj7'];
const LABELS = ['A:maj', 'F#:min', 'C#:min7', 'Bb:maj7'];
/** Bar by bar in this order, then the other way round: each chord stands beside a narrow and a wide Next. */
const ORDER = [0, 1, 2, 3, 0, 3, 2, 1, 0, 1, 2, 3, 0, 3, 2, 1, 0, 1, 2, 3, 0, 3, 2, 1];

const read = () => {
  const box = (id) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
  const name = document.querySelector('[data-testid="playhead-now-name"]');
  const range = document.createRange();
  range.selectNodeContents(name);
  const now = range.getBoundingClientRect();
  const next = box('phone-next');
  const nextName = box('phone-next-name');
  return {
    now: name.textContent, px: parseFloat(getComputedStyle(name).fontSize), right: now.right, nowBottom: now.bottom, nowTop: now.top,
    nextLeft: Math.min(next.left, nextName.left), nextRight: nextName.right, nextTop: next.top,
    grid: box('phone-line-current')?.top ?? null, large: !!document.querySelector('[data-large-text]'),
  };
};

for (const vp of [[375, 667], [390, 844], [430, 932]])
  for (const percent of [100, 200])
    for (const chordMode of ['simple', 'detailed'])
      test(`${vp.join('x')}, text at ${percent} %, ${chordMode}: the grid stays where it is through ${NAMES.join(', ')}`, async () => {
        const { payload, grid, beat } = synth(ORDER.map((i) => [[LABELS[i], 4]]), 100);
        const { ctx, page, errors } = await open(browser, built, vp, { pos: 0.6, grid, sections: [], payload, chordMode });
        try {
          if (percent !== 100) {
            await page.addStyleTag({ content: `html{-webkit-text-size-adjust:${percent}% !important;text-size-adjust:${percent}% !important}` });
            await page.evaluate(() => window.dispatchEvent(new Event('resize')));
            await page.waitForSelector('[data-large-text]');
          }
          const seen = [];
          // The first and the last beat of every bar but the last: Next grows on the last beat.
          for (let bar = 0; bar < ORDER.length - 1; bar += 1)
            for (const at of [0.3, 3.4]) {
              await moveTo(page, 0.5 + (bar * 4 + at) * beat);
              seen.push({ bar, at, ...(await page.evaluate(read)) });
            }
          assert.deepEqual(errors, []);
          assert.ok(new Set(seen.map((s) => s.now)).size >= 4, `only ${[...new Set(seen.map((s) => s.now))]}`);
          const tops = [...new Set(seen.map((s) => (s.grid === null ? 'no grid' : Math.round(s.grid))))];
          if (process.env.CHORD_GATE_LOG) console.log(vp.join('x'), percent, chordMode, 'grid', tops, seen.slice(0, 8).map((s) => `${s.now} ${s.px}`).join(', '));
          assert.equal(tops.length, 1, `grid tops ${tops}: ${JSON.stringify(seen.slice(0, 10))}`);
          assert.notEqual(tops[0], 'no grid');
          for (const s of seen) {
            const where = JSON.stringify(s);
            assert.ok(s.nextLeft >= s.right - 0.5, `Next is not at the right of the chord: ${where}`);
            assert.ok(s.nextTop < s.nowBottom, `Next is under the chord: ${where}`);
            assert.ok(s.nextRight <= vp[0] && s.px >= 72, `cut or too small: ${where}`);
          }
        } finally {
          await ctx.close();
        }
      });

// A name too long to be 72 px beside a long Next sends Next under it, as before: never a smaller name to keep the bars still.
for (const vp of [[375, 667], [390, 844], [430, 932]])
  test(`${vp.join('x')}: a very long name is still at least 72 px, and Next is beside it or whole under it`, async () => {
    const labels = ['C#:hdim7', 'Bb:maj7', 'Eb:maj7', 'C#:hdim7', 'F#:min7', 'A:maj'];
    const { payload, grid, beat } = synth(labels.map((l) => [[l, 4]]), 100);
    const { ctx, page, errors } = await open(browser, built, vp, { pos: 0.6, grid, sections: [], payload, chordMode: 'detailed' });
    try {
      for (let bar = 0; bar < labels.length - 1; bar += 1) {
        await moveTo(page, 0.5 + (bar * 4 + 0.3) * beat);
        const s = await page.evaluate(read);
        assert.ok(s.px >= 72, JSON.stringify(s));
        assert.ok(s.nextLeft >= s.right - 0.5 || s.nextTop >= s.nowBottom - 0.5, `Next lies over the chord: ${JSON.stringify(s)}`);
        assert.ok(s.nextRight <= vp[0], JSON.stringify(s));
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// The demo songs' own charts, on short, narrow and sideways phones too: one place for the bars through the whole
// song, the last line included. The song's last chord has no Next and is left out (issue #1039).
const BPM = { 'lucky-ticket': 102, 'im-asking-you': 128, offline: 95 };
/** A short name keeps its full size wherever two lines of that song's bars fit under it: all but Offline here. */
const FULL_PX = 120;
for (const vp of [[360, 800], [375, 667], [390, 664], [667, 375], [844, 390]])
  test(`${vp.join('x')}: the bars stay where they are through each demo song`, async () => {
    for (const [slug, bpm] of Object.entries(BPM)) {
      const payload = JSON.parse(readFileSync(join(WEB, `test/fixtures/demo-chords/${slug}.json`), 'utf8'));
      const chords = payload.segments.filter((s) => s.label !== 'N');
      const grid = { beatSec: 60 / bpm, anchorSec: chords[0].start_sec, measured: true };
      const { ctx, page, errors } = await open(browser, built, vp, { pos: chords[0].start_sec + 0.1, grid, sections: [], payload, chordMode: 'simple' });
      try {
        const tops = new Map();
        let largest = 0;
        const at = chords.slice(0, -1).filter((_, i) => i % 4 === 0 || i > chords.length - 12);
        for (const c of at) {
          await moveTo(page, c.start_sec + 0.12);
          if (!(await page.$('[data-testid="phone-next"]'))) continue;
          const s = await page.evaluate(read);
          tops.set(Math.round(s.grid), `${s.now} before ${c.start_sec}`);
          assert.ok(s.px >= 72, `${slug}: ${JSON.stringify(s)}`);
          largest = Math.max(largest, s.px);
        }
        assert.deepEqual(errors, []);
        assert.equal(tops.size, 1, `${slug}: ${JSON.stringify([...tops])}`);
        if (slug !== 'offline') assert.equal(largest, FULL_PX, slug);
      } finally {
        await ctx.close();
      }
    }
  });

/** Twenty bars, four to a line: the first and the fourth line are tall (four one-beat chords in every bar). */
const tallLines = (first, fourth) => Array.from({ length: 20 }, (_, i) =>
  i < 4 ? first.map((l) => [l, 1]) : i >= 12 && i < 16 ? fourth.map((l) => [l, 1]) : [[['A:maj', 'D:maj', 'E:maj', 'F#:min'][i % 4], 4]]);

// A loop whose last and first line are both tall: they stand together only at the end of the loop, and the
// bars must not move there either. The two lines differ in height, so the loop's own pair is the tallest.
for (const vp of [[360, 640], [375, 667]])
  test(`${vp.join('x')}: the bars stay where they are all through a loop`, async () => {
    const { payload, grid, beat } = synth(tallLines(['A:maj', 'F#:min', 'D:maj', 'E:maj'], ['C#:min7', 'Bb:maj7', 'D:maj', 'E:maj']), 100);
    const loop = { startSec: 0.5, endSec: 0.5 + 64 * beat };
    const { ctx, page, errors } = await open(browser, built, vp, { pos: 0.6, grid, sections: [], payload, loop, chordMode: 'simple' });
    try {
      const tops = new Set();
      for (let bar = 0; bar < 16; bar += 1) {
        await moveTo(page, 0.5 + (bar * 4 + 0.3) * beat, loop);
        tops.add(Math.round((await page.evaluate(read)).grid));
        // The row is sized for the two tall lines together: on this phone the second line never goes away.
        if (vp[0] === 375) assert.ok(await page.$('[data-testid="phone-line-next"]'), `no second line at bar ${bar + 1}`);
      }
      assert.deepEqual(errors, []);
      assert.equal(tops.size, 1, `${[...tops]}`);
    } finally {
      await ctx.close();
    }
  });

// 320 px wide phones keep the stage they had (the code of 24 December, before this row was fixed): size of the chord,
// size of Next, and the grid's top ("-": no bar lines), beat by beat. Recorded with CHORD_ROW_RECORD=1 and
// CHORD_GATE_SRC=<apps/web of that code>. The bars still move here (issue #1039).
const HARD = {
  long: tallLines(['F#:min7', 'C#:min7', 'G#:min7', 'B:min7'], ['F#:min7', 'C#:min7', 'G#:min7', 'B:min7']),
  wide: tallLines(['A:maj', 'F#:min', 'D:maj', 'E:maj'], ['C#:min7', 'Bb:maj7', 'D:maj', 'E:maj']),
  slash: tallLines(['Eb:maj7', 'F#:min7/5', 'Bb:maj7', 'C#:hdim7'], ['C#:min7/5', 'Bb:maj7/3', 'A:maj', 'E:maj']),
};
/* AS-BEFORE-START */
const AS_BEFORE = {
  '320x568|simple|long': '96/44/- 96/64/- 120/44/- 120/64/- 120/44/- 120/44/- 120/64/- 120/44/- 96/64/- 120/44/- 120/64/- 120/44/- 96/44/239 96/64/239 120/44/264 120/64/264 96/44/306 96/44/306 120/64/- 96/44/- 96/64/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 96/44/- 96/64/- 120/44/- 120/64/- 120/44/264 120/64/264',
  '320x568|simple|wide': '96/44/239 96/64/239 96/44/239 96/64/239 96/44/239 96/44/239 96/64/239 96/44/239 96/64/239 96/44/239 96/64/239 96/44/239 96/44/239 96/64/239 120/44/264 120/64/264 96/44/306 96/44/306 120/64/- 72/44/- 72/46/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 96/44/- 96/64/- 120/44/- 120/64/- 120/44/264 120/64/264',
  '320x568|simple|slash': '72/44/- 72/54/- 72/44/- 72/64/- 120/44/- 120/44/- 120/64/- 120/44/- 72/64/- 120/44/- 120/64/- 120/44/- 96/44/239 96/64/239 120/44/264 120/64/264 96/44/306 96/44/306 120/50/- 72/44/- 72/64/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 72/44/- 72/64/- 120/44/- 120/64/- 120/44/264 120/64/264',
  '320x568|detailed|long': '96/64/- 96/64/- 96/64/- 120/64/- 96/64/- 96/64/- 96/64/- 120/64/- 96/64/- 96/64/- 96/64/- 120/64/- 96/44/239 96/64/239 120/44/264 120/64/264 96/44/306 96/44/306 96/64/- 96/64/- 96/64/- 120/64/- 96/64/- 96/64/- 96/64/- 120/64/- 96/64/- 96/64/- 96/64/- 120/64/- 120/44/264 120/64/264',
  '320x568|detailed|wide': '96/64/239 72/46/239 96/64/239 96/64/239 96/64/239 72/46/239 96/64/239 96/64/239 96/64/239 72/46/239 96/64/239 96/64/239 96/44/239 96/64/239 120/44/264 120/64/264 96/44/306 96/44/306 96/64/- 72/46/- 120/64/- 120/54/- 96/64/- 72/46/- 120/64/- 120/54/- 96/64/- 72/46/- 120/64/- 120/64/- 120/44/264 120/64/264',
  '320x568|detailed|slash': '72/50/- 72/64/- 72/54/- 72/64/- 72/50/- 72/64/- 72/54/- 72/64/- 72/50/- 72/64/- 72/54/- 72/64/- 96/44/239 96/64/239 120/44/264 120/64/264 96/44/306 96/44/306 72/50/- 72/64/- 120/64/- 120/48/- 72/50/- 72/64/- 120/64/- 120/48/- 72/50/- 72/64/- 120/64/- 120/64/- 120/44/264 120/64/264',
  '320x480|simple|long': '72/44/- 72/44/- 120/44/- 120/64/- 120/44/- 120/44/- 120/64/- 72/44/- 72/44/- 96/44/- 96/58/- 120/44/- 72/44/214 72/46/214 72/44/214 72/46/214 72/32/214 72/32/214 72/44/- 72/44/- 72/44/- 72/44/- 72/46/- 72/44/- 72/44/- 120/44/- 72/44/- 72/46/- 120/44/- 120/64/- 72/44/214 72/46/214',
  '320x480|simple|wide': '120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 72/44/214 72/46/214 72/44/214 72/46/214 72/44/- 72/44/- 72/44/- 72/44/- 72/46/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 72/44/- 72/46/- 120/44/- 120/64/- 72/44/214 72/46/214',
  '320x480|simple|slash': '72/44/- 72/44/- 72/44/- 72/44/- 120/44/- 120/44/- 120/64/- 72/44/- 72/44/- 120/44/- 120/64/- 120/44/- 72/44/214 72/46/214 72/44/214 72/46/214 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 120/44/- 120/64/- 120/44/- 120/64/- 120/44/- 40/32/149 40/32/149 120/44/- 120/64/- 72/44/214 72/46/214',
  '320x480|detailed|long': '72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 120/64/- 72/44/214 72/46/214 72/44/214 72/46/214 72/32/214 72/34/214 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 120/64/- 72/44/214 72/46/214',
  '320x480|detailed|wide': '120/64/- 96/64/- 120/64/- 120/64/- 120/64/- 96/64/- 120/64/- 120/64/- 120/64/- 96/64/- 120/64/- 120/64/- 72/44/214 72/46/214 72/44/214 72/46/214 72/32/214 72/32/214 72/44/- 72/46/- 120/64/- 120/54/- 72/44/- 72/46/- 120/64/- 120/54/- 72/44/- 72/46/- 120/64/- 120/64/- 72/44/214 72/46/214',
  '320x480|detailed|slash': '72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/- 72/44/214 72/46/214 72/44/214 72/46/214 72/44/- 72/44/- 28/32/180 72/44/- 120/64/- 72/44/- 28/32/180 72/44/- 120/64/- 72/44/- 28/32/55 72/44/- 120/64/- 120/64/- 72/44/214 72/46/214',
};
/* AS-BEFORE-END */
for (const vp of [[320, 568], [320, 480]])
  for (const chordMode of ['simple', 'detailed'])
    for (const [name, bars] of Object.entries(HARD))
      test(`${vp.join('x')}, ${chordMode}, ${name} names: the stage is as it was`, async () => {
        const { payload, grid, beat } = synth(bars, 100);
        const { ctx, page, errors } = await open(browser, built, vp, { pos: 0.6, grid, sections: [], payload, chordMode });
        try {
          const seen = [];
          for (const bar of [0, 1, 3, 4, 8, 11, 12, 13, 15, 16])
            for (const at of bars[bar].length > 1 ? [0.3, 1.3, 2.3, 3.3] : [0.3, 3.4]) {
              await moveTo(page, 0.5 + (bar * 4 + at) * beat);
              seen.push(await page.evaluate(() => {
                const q = (id) => document.querySelector(`[data-testid="${id}"]`);
                const px = (id) => Math.round(parseFloat(q(id).style.fontSize)); // where it is going, not a frame of the growth
                const line = q('phone-line-current');
                return `${px('playhead-now-name')}/${px('phone-next-name')}/${line ? Math.round(line.getBoundingClientRect().top) : '-'}`;
              }));
            }
          assert.deepEqual(errors, []);
          const key = `${vp.join('x')}|${chordMode}|${name}`;
          if (process.env.CHORD_ROW_RECORD) console.log(`REC  '${key}': '${seen.join(' ')}',`);
          else assert.equal(seen.join(' '), AS_BEFORE[key]);
        } finally {
          await ctx.close();
        }
      });
