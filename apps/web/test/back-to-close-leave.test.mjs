// leaveInApp() (lib/ui/back-to-close.ts): an in-app navigation from a page whose sheets may close
// with the same tap. The order in a real browser is packages/web-browser-gate/test/chord-shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leaveInApp } from '../src/lib/ui/back-to-close.ts';

test('the end of it steps over what was left behind, and one taken back while it waits never runs', async () => {
  const went = [];
  globalThis.window = { history: { state: { sheetDepth: 1 }, go: (n) => went.push(n) }, addEventListener() {}, removeEventListener() {} };
  try {
    leaveInApp(() => {})();
    await Promise.resolve();
    assert.deepEqual(went, [-1]);
    let ran = 0;
    const takeBack = leaveInApp(() => { ran += 1; }); // that step is still under way
    takeBack();
    await new Promise((r) => setTimeout(r, 700)); // longer than any step
    assert.equal(ran, 0);
  } finally {
    delete globalThis.window;
  }
});
