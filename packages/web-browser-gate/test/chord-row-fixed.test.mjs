// REAL-BROWSER GATE: a wide playing chord never moves the chord grid (jury round 5, 24 December).
// With F♯m playing, "NEXT D" dropped under the big chord and the grid went from 292 px to 382 px.
// Real PlayerView, real CSS, 320, 375, 390 and 430 px wide, normal and enlarged text, both chord views (where the grid is shown at all: see 320 px at 200 %):
// through A, F♯m, C♯m7 and B♭maj7 the grid's top is the same, Next stays at the right of the big chord
// in its row, no name leaves the screen, and neither lies over the other.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bundle, chromium, moveTo, open, synth } from './chord-phone-view.harness.mjs';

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

for (const vp of [[320, 568], [375, 667], [390, 844], [430, 932]])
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
          // 320x568 at 200 %: 72 px and one line of bars do not both fit, and the big chord wins (#993
          // option C). Then the bars are away for the whole song, never only under some chords.
          assert.equal(tops[0] === 'no grid', vp[0] === 320 && percent === 200);
          for (const s of seen) {
            const where = JSON.stringify(s);
            assert.ok(s.nextLeft >= s.right - 0.5, `Next is not at the right of the chord: ${where}`);
            assert.ok(s.nextTop < s.nowBottom, `Next is under the chord: ${where}`);
            assert.ok(s.nextRight <= vp[0] && s.px >= 28, `cut or too small: ${where}`);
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
