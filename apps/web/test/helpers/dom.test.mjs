/**
 * Proves the DOM harness does what the interactive components need, and — the part
 * that actually matters for a helper every later test builds on — that it cannot
 * turn a red test green or poison the test that follows it.
 *
 * Every component here is a throwaway defined in this file, so this file does not
 * couple to any component's current shape.
 *
 * No JSX — this is a .mjs file run directly by node:test, so React.createElement
 * is used throughout.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import React from 'react';

import { withDom, domIsActive, codeForKey } from './dom.mjs';

const HARNESS = fileURLToPath(new URL('./dom.mjs', import.meta.url));

// Snapshot the pristine process globals at module load, BEFORE any withDom call.
const PRISTINE_GLOBALS = new Set(Object.getOwnPropertyNames(globalThis));
const PRISTINE_NAVIGATOR = globalThis.navigator;
// Captured by identity: never *called*, since calling real fetch with no URL rejects.
const PRISTINE_FETCH = globalThis.fetch;

// ---------------------------------------------------------------------------
// 1. Opt-in: importing the helper must not create a DOM
// ---------------------------------------------------------------------------

test('importing the harness does not install a DOM', () => {
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof globalThis.PointerEvent, 'undefined');
  assert.equal(domIsActive(), false);
});

test('withDom installs a DOM for the body and removes it afterwards', async () => {
  const inside = await withDom(async (dom) => {
    assert.equal(domIsActive(), true);
    assert.equal(globalThis.window, dom.window);
    assert.equal(globalThis.document, dom.document);
    assert.equal(typeof globalThis.PointerEvent, 'function');
    assert.equal(typeof globalThis.requestAnimationFrame, 'function');
    return 'returned-from-body';
  });

  assert.equal(inside, 'returned-from-body');
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof globalThis.PointerEvent, 'undefined');
  assert.equal(domIsActive(), false);
});

test("Node's getter-only navigator global is restored by identity, not clobbered", async () => {
  await withDom(async (dom) => {
    assert.equal(globalThis.navigator, dom.window.navigator);
    assert.notEqual(globalThis.navigator, PRISTINE_NAVIGATOR);
  });
  assert.equal(globalThis.navigator, PRISTINE_NAVIGATOR);
});

test('no global is left behind after a withDom call', async () => {
  await withDom(async () => {});
  const leaked = Object.getOwnPropertyNames(globalThis).filter((k) => !PRISTINE_GLOBALS.has(k));
  assert.deepEqual(leaked, []);
});

// ---------------------------------------------------------------------------
// 2. Pointer down/move/up WITH pointer capture, on a real React component
// ---------------------------------------------------------------------------

/**
 * A throwaway fader. Written the way real drag code is written: setPointerCapture
 * is called WITHOUT optional chaining, so if the DOM does not implement it this
 * test fails rather than silently no-opping. (It throws under jsdom — that is the
 * measured reason this harness uses happy-dom.)
 */
function Fader({ onEvent }) {
  const [value, setValue] = React.useState(0);
  const [dragging, setDragging] = React.useState(false);
  return React.createElement(
    'div',
    {
      'data-testid': 'fader',
      onPointerDown: (event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        onEvent({ phase: 'down', captured: event.currentTarget.hasPointerCapture(event.pointerId) });
        setDragging(true);
      },
      onPointerMove: (event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        onEvent({ phase: 'move', x: event.clientX });
        setValue(event.clientX);
      },
      onPointerUp: (event) => {
        event.currentTarget.releasePointerCapture(event.pointerId);
        onEvent({ phase: 'up', captured: event.currentTarget.hasPointerCapture(event.pointerId) });
        setDragging(false);
      },
    },
    `value=${value} dragging=${dragging}`,
  );
}

test('a pointer down/move/up drag with pointer capture drives component state', async () => {
  await withDom(async (dom) => {
    const log = [];
    const host = await dom.mount(React.createElement(Fader, { onEvent: (e) => log.push(e) }));
    const fader = dom.find('[data-testid="fader"]');
    assert.ok(fader, 'the component mounted and is queryable');
    assert.match(host.innerHTML, /value=0 dragging=false/);

    await dom.drag(fader, [[0, 10], [32, 10], [64, 10]], { pointerId: 7 });

    assert.deepEqual(
      log.map((e) => e.phase),
      ['down', 'move', 'move', 'up'],
      'the full pointer sequence reached the component handlers',
    );
    assert.equal(log[0].captured, true, 'setPointerCapture took effect on pointerdown');
    assert.equal(log.at(-1).captured, false, 'releasePointerCapture took effect on pointerup');
    assert.deepEqual(log.filter((e) => e.phase === 'move').map((e) => e.x), [32, 64]);
    assert.match(host.innerHTML, /value=64 dragging=false/, 'React re-rendered from the drag');
  });
});

test('setPointerCapture / releasePointerCapture / hasPointerCapture are real, not stubs', async () => {
  await withDom(async (dom) => {
    const el = dom.document.createElement('div');
    dom.document.body.appendChild(el);
    assert.equal(typeof el.setPointerCapture, 'function');
    assert.equal(typeof el.releasePointerCapture, 'function');
    assert.equal(typeof el.hasPointerCapture, 'function');
    assert.equal(el.hasPointerCapture(3), false);
    el.setPointerCapture(3);
    assert.equal(el.hasPointerCapture(3), true, 'capture state is tracked, not ignored');
    assert.equal(el.hasPointerCapture(4), false, 'tracked per pointerId');
    el.releasePointerCapture(3);
    assert.equal(el.hasPointerCapture(3), false);
  });
});

test('dom.pointer dispatches a PointerEvent carrying pointerId and coordinates', async () => {
  await withDom(async (dom) => {
    const seen = [];
    const el = dom.document.createElement('div');
    dom.document.body.appendChild(el);
    el.addEventListener('pointerdown', (e) => {
      seen.push({ type: e.type, id: e.pointerId, x: e.clientX, y: e.clientY, kind: e.pointerType });
    });
    await dom.pointer('pointerdown', el, { pointerId: 12, clientX: 5, clientY: 9 });
    assert.deepEqual(seen, [{ type: 'pointerdown', id: 12, x: 5, y: 9, kind: 'mouse' }]);
  });
});

// ---------------------------------------------------------------------------
// 3. A window-level keydown listener registered in an effect
// ---------------------------------------------------------------------------

/**
 * Throwaway transport. Reads `event.code`, the way a play/pause shortcut is normally
 * written — a harness that reports `code === 'Key '` for the spacebar would make a
 * correct component look broken.
 */
function Transport() {
  const [log, setLog] = React.useState([]);
  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.code === 'Space') setLog((prev) => [...prev, 'toggle']);
      else if (event.code === 'Digit1') setLog((prev) => [...prev, 'cue1']);
      else if (event.code === 'KeyK') setLog((prev) => [...prev, 'k']);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  return React.createElement('div', { 'data-testid': 'transport' }, `log=${log.join(',')}`);
}

test('codeForKey maps keys to the codes a browser would report', () => {
  assert.equal(codeForKey(' '), 'Space', 'the spacebar is Space, not "Key "');
  assert.equal(codeForKey('1'), 'Digit1', 'digits are DigitN, not KeyN');
  assert.equal(codeForKey('k'), 'KeyK');
  assert.equal(codeForKey('K'), 'KeyK');
  assert.equal(codeForKey('ArrowLeft'), 'ArrowLeft');
  assert.equal(codeForKey('Enter'), 'Enter');
  assert.equal(codeForKey('/'), 'Slash');
  assert.equal(codeForKey('.'), 'Period');
});

test("a component's window keydown listener receives dispatched keys with browser codes", async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Transport));
    const shown = () => dom.find('[data-testid="transport"]').textContent;
    assert.equal(shown(), 'log=');

    // The transport's play/pause key. This is the case that was silently broken.
    await dom.keydown(' ');
    assert.equal(shown(), 'log=toggle', 'space arrived with code === "Space"');

    await dom.keydown('1');
    assert.equal(shown(), 'log=toggle,cue1', 'the digit arrived with code === "Digit1"');

    await dom.keydown('k');
    assert.equal(shown(), 'log=toggle,cue1,k');

    await dom.keydown('q');
    assert.equal(shown(), 'log=toggle,cue1,k', 'an unhandled key changed nothing');
  });
});

test('an explicit code in the init overrides the derived one', async () => {
  await withDom(async (dom) => {
    const codes = [];
    dom.window.addEventListener('keydown', (e) => codes.push(e.code));
    await dom.keydown('x', { code: 'F13' });
    assert.deepEqual(codes, ['F13']);
  });
});

test('a keydown on an element bubbles up to the window listener', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Transport));
    const target = dom.find('[data-testid="transport"]');
    await dom.keydown(' ', { target });
    assert.equal(target.textContent, 'log=toggle');
  });
});

test('the window keydown listener is gone after unmount', async () => {
  await withDom(async (dom) => {
    const host = await dom.mount(React.createElement(Transport));
    await dom.keydown(' ');
    assert.equal(dom.find('[data-testid="transport"]').textContent, 'log=toggle');

    await dom.unmountAll();
    assert.equal(host.innerHTML, '', 'React removed the tree');
    assert.equal(dom.find('[data-testid="transport"]'), null);

    // If the effect cleanup had not removed the listener, this keydown would call
    // setState on an unmounted root.
    await dom.keydown(' ');
    assert.equal(host.innerHTML, '');
  });
});

// ---------------------------------------------------------------------------
// 4. Effects: run on mount, clean up on unmount, including timers
// ---------------------------------------------------------------------------

function Lifecycle({ log }) {
  const [phase, setPhase] = React.useState('initial');
  React.useEffect(() => {
    log.push('effect:run');
    const timer = setTimeout(() => {
      log.push('timer:fired');
      setPhase('after-timer');
    }, 20);
    return () => {
      log.push('effect:cleanup');
      clearTimeout(timer);
    };
  }, []);
  return React.createElement('div', { 'data-testid': 'lifecycle' }, `phase=${phase}`);
}

test('an effect runs on mount and its cleanup runs on unmount', async () => {
  await withDom(async (dom) => {
    const log = [];
    const host = await dom.mount(React.createElement(Lifecycle, { log }));
    assert.deepEqual(log, ['effect:run'], 'the effect ran during mount');
    assert.match(host.innerHTML, /phase=initial/);

    await dom.unmountAll();
    assert.deepEqual(log, ['effect:run', 'effect:cleanup'], 'the cleanup ran on unmount');
  });
});

test('a timer started inside an effect fires and updates React state', async () => {
  await withDom(async (dom) => {
    const log = [];
    const host = await dom.mount(React.createElement(Lifecycle, { log }));
    assert.match(host.innerHTML, /phase=initial/);

    await dom.advance(40);

    assert.ok(log.includes('timer:fired'), 'the effect timer fired');
    assert.match(host.innerHTML, /phase=after-timer/, 'the timer update was flushed');
  });
});

test('effect cleanup runs at teardown even if the test forgets to unmount', async () => {
  const log = [];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Lifecycle, { log }));
    assert.deepEqual(log, ['effect:run']);
    // deliberately no unmountAll()
  });
  assert.deepEqual(log, ['effect:run', 'effect:cleanup'], 'teardown unmounted the root for us');
});

// ---------------------------------------------------------------------------
// 5. Animation frames: the controlled clock, and the playhead that used to hang
// ---------------------------------------------------------------------------

/**
 * The shape the transport playhead has: rAF -> setState -> rAF, forever. Under
 * happy-dom's own timer-driven rAF this cannot even be mounted — act() never reaches
 * quiescence and mount() hangs. The controlled frame clock is what makes it testable.
 */
function Playhead() {
  const [frame, setFrame] = React.useState(0);
  React.useEffect(() => {
    let id = requestAnimationFrame(function tick() {
      setFrame((n) => n + 1);
      id = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return React.createElement('div', { 'data-testid': 'playhead' }, `frame=${frame}`);
}

test('a continuous rAF -> setState playhead mounts and advances one frame at a time', async () => {
  await withDom(async (dom) => {
    // Mounting at all is the fix: this is the case that used to hang forever.
    await dom.mount(React.createElement(Playhead));
    const shown = () => dom.find('[data-testid="playhead"]').textContent;

    assert.equal(shown(), 'frame=0', 'no frame has run yet — frames are manual');
    assert.equal(dom.pendingFrames, 1, 'the effect scheduled exactly one frame');

    assert.equal(await dom.nextFrame(), 1, 'one callback ran');
    assert.equal(shown(), 'frame=1');
    assert.equal(dom.pendingFrames, 1, 'the loop re-scheduled itself for the next frame');

    await dom.frames(3);
    assert.equal(shown(), 'frame=4', 'the playhead advanced deterministically');
  });
});

test('cancelAnimationFrame in an effect cleanup stops the loop', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Playhead));
    await dom.frames(2);
    assert.equal(dom.find('[data-testid="playhead"]').textContent, 'frame=2');
    assert.equal(dom.pendingFrames, 1);

    await dom.unmountAll();

    assert.equal(dom.pendingFrames, 0, 'the cleanup cancelled the queued frame');
    assert.equal(await dom.nextFrame(), 0, 'and no callback runs afterwards');
  });
});

test('a one-shot rAF fires and its state update is flushed', async () => {
  await withDom(async (dom) => {
    const log = [];
    function OneFrame() {
      const [painted, setPainted] = React.useState(false);
      React.useEffect(() => {
        const id = requestAnimationFrame(() => {
          log.push('raf');
          setPainted(true);
        });
        return () => cancelAnimationFrame(id);
      }, []);
      return React.createElement('div', { 'data-testid': 'one-frame' }, `painted=${painted}`);
    }
    await dom.mount(React.createElement(OneFrame));
    assert.equal(dom.find('[data-testid="one-frame"]').textContent, 'painted=false');

    await dom.nextFrame();

    assert.deepEqual(log, ['raf'], 'the rAF callback ran exactly once');
    assert.equal(dom.find('[data-testid="one-frame"]').textContent, 'painted=true');
  });
});

test('realFrames: true restores happy-dom timer-driven frames', async () => {
  await withDom(async (dom) => {
    let fired = false;
    await dom.act(() => new Promise((resolve) => {
      dom.window.requestAnimationFrame(() => { fired = true; resolve(); });
    }));
    assert.equal(fired, true, 'the frame fired on its own, without nextFrame()');
  }, { realFrames: true });
});

// ---------------------------------------------------------------------------
// 6. Isolation: pollution must not reach the next test — additions AND changes
// ---------------------------------------------------------------------------

/** Bumped by a listener registered in the polluting test. Must never move again. */
let pollutingListenerHits = 0;

test('[polluter] scribbles on window, document, globals and a shared DOM prototype', async () => {
  // Every one of these is detected and reverted at teardown, so withDom rejects —
  // which is the point: pollution fails the test that caused it, not a later one.
  await assert.rejects(
    withDom(async (dom) => {
      dom.window.__harnessPollution = 'polluted';
      dom.window.localStorage.setItem('harness-pollution', 'yes');
      dom.document.body.setAttribute('data-polluted', 'yes');
      dom.document.body.appendChild(dom.document.createElement('section'));
      dom.window.addEventListener('keydown', () => { pollutingListenerHits += 1; });

      await dom.keydown(' ');
      assert.equal(pollutingListenerHits, 1, "the polluter's own listener fires inside its own test");

      // An added global, a MODIFIED existing global, and prototype pollution of a
      // class happy-dom shares between windows.
      globalThis.__harnessAddedGlobal = 'added';
      globalThis.fetch = () => 'HIJACKED';
      dom.window.Element.prototype.__harnessProtoLeak = 'leaked';
    }),
    (error) => {
      assert.match(error.message, /globalThis\.__harnessAddedGlobal was added/);
      assert.match(error.message, /globalThis\.fetch was modified/);
      assert.match(error.message, /Element\.prototype\.__harnessProtoLeak was added/);
      return true;
    },
  );

  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.localStorage, 'undefined');
});

test('[victim] sees a pristine DOM and pristine globals', async () => {
  const hitsBefore = pollutingListenerHits;
  await withDom(async (dom) => {
    assert.equal(dom.window.__harnessPollution, undefined, 'window properties did not carry over');
    assert.equal(dom.window.localStorage.getItem('harness-pollution'), null, 'localStorage did not carry over');
    assert.equal(dom.document.body.getAttribute('data-polluted'), null, 'body attributes did not carry over');
    assert.equal(dom.document.body.children.length, 0, 'the body is empty again');

    // The reverted global modification, and the reverted prototype pollution. Without
    // the descriptor-level revert, a stubbed fetch would still be live here and every
    // element in this "fresh" window would carry __harnessProtoLeak.
    assert.equal(globalThis.fetch, PRISTINE_FETCH, 'the hijacked fetch was reverted by identity');
    assert.equal(globalThis.__harnessAddedGlobal, undefined);
    assert.equal(dom.document.createElement('div').__harnessProtoLeak, undefined);

    await dom.keydown(' ');
    assert.equal(
      pollutingListenerHits,
      hitsBefore,
      "the previous test's window listener did not receive this test's keydown",
    );
  });
});

test('each withDom call gets a distinct window and document', async () => {
  const first = await withDom(async (dom) => ({ win: dom.window, doc: dom.document }));
  const second = await withDom(async (dom) => ({ win: dom.window, doc: dom.document }));
  assert.notEqual(first.win, second.win);
  assert.notEqual(first.doc, second.doc);
});

// ---------------------------------------------------------------------------
// 7. The harness fails safe — it must never turn a red test green, or wedge
// ---------------------------------------------------------------------------

test("a throwing body reaches the caller unchanged, even when teardown also complains", async () => {
  await assert.rejects(
    withDom(async (dom) => {
      await dom.mount(React.createElement(Transport));
      globalThis.__alsoLeaked = 'yes';
      throw new Error('THE REAL FAILURE');
    }),
    (error) => {
      // The body's error is the headline. Before the fix the caller saw only
      // "withDom() leaked globals: __alsoLeaked" and the real failure vanished.
      assert.equal(error.message, 'THE REAL FAILURE');
      assert.match(String(error.cause?.message), /__alsoLeaked was added/);
      return true;
    },
  );
  assert.equal(globalThis.__alsoLeaked, undefined, 'and the leak was still reverted');
  assert.equal(domIsActive(), false);
});

test('a teardown that reports problems still clears the active flag', async () => {
  await assert.rejects(withDom(async () => { globalThis.__wedge = 1; }), /__wedge was added/);
  assert.equal(domIsActive(), false, 'active was cleared despite the teardown throwing');
  // The real regression: the NEXT withDom in the same file must still work.
  assert.equal(await withDom(async () => 'still works'), 'still works');
});

test('an unrestorable global does not wedge the harness for the rest of the process', () => {
  // Making a global non-configurable is irreversible by nature, so this runs in its
  // own process: the point is that `active` is cleared and the next call proceeds,
  // rather than every later call rejecting with a misleading "already active".
  const script = `
    import { withDom, domIsActive } from ${JSON.stringify(HARNESS)};
    let first = 'no-throw';
    try {
      await withDom(async () => {
        Object.defineProperty(globalThis, 'localStorage', { value: {}, configurable: false });
      });
    } catch (e) { first = e.message; }
    let second = 'no-throw';
    try { await withDom(async () => 'ok'); } catch (e) { second = e.message; }
    console.log('active=' + domIsActive());
    console.log('secondBlamesNesting=' + /already active/.test(second));
    console.log('harnessCollected=' + /^withDom\\(\\) teardown problems: /.test(first));
    console.log('namesKeyAsHarnessDoes=' + /could not restore globalThis\\.localStorage/.test(first));
    console.log('blamesNesting=' + /already active/.test(first));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
  });
  // Every match is ANCHORED. An unanchored /active=false/ also matches inside
  // "blamesNesting=false" — the same substring trap these assertions had before:
  // /localStorage/ matched the raw "Cannot delete property 'localStorage'" just as
  // happily as the harness's own report, so removing the per-key restore guard
  // survived. The assertions below name the harness's OWN wording, which only the
  // guarded path produces.
  assert.match(out, /^active=false$/m, 'the active flag was cleared');
  assert.match(
    out,
    /^harnessCollected=true$/m,
    'the failure came back as a collected teardown report, not a raw escaping TypeError',
  );
  assert.match(
    out,
    /^namesKeyAsHarnessDoes=true$/m,
    'and the report names the offending key in the harness\'s own words',
  );
  assert.match(out, /^blamesNesting=false$/m, 'and does not blame nesting');
  // The next call in this process does NOT succeed, and must not be asserted to: a
  // non-configurable localStorage is irreversible, so install genuinely cannot run
  // again. What matters is that it fails for THAT reason and still not for nesting.
  assert.match(out, /^secondBlamesNesting=false$/m, 'nor does the call after it');
});

test('nested withDom is refused, and the outer call still tears down', async () => {
  await withDom(async () => {
    await assert.rejects(withDom(async () => {}), /already active/);
    assert.equal(typeof globalThis.window, 'object', 'the outer DOM survived the refusal');
  });
  assert.equal(domIsActive(), false);
  assert.equal(typeof globalThis.window, 'undefined');
});

// ---------------------------------------------------------------------------
// 8. Layout: absent, and stubbed honestly
// ---------------------------------------------------------------------------

test('every box metric is 0 — there is no layout engine', async () => {
  await withDom(async (dom) => {
    const el = dom.document.createElement('div');
    el.style.width = '360px';
    dom.document.body.appendChild(el);

    assert.equal(el.getBoundingClientRect().width, 0);
    assert.equal(el.offsetWidth, 0);
    assert.equal(el.clientWidth, 0);
    assert.equal(el.scrollWidth, 0);

    // The trap worth knowing about: computed style reports the DECLARED value, so a
    // test can read 360px here and wrongly believe layout happened.
    assert.equal(dom.window.getComputedStyle(el).width, '360px');
  });
});

test('stubRect supplies the rect AND the box metrics, including an overflow case', async () => {
  await withDom(async (dom) => {
    const el = dom.document.createElement('div');
    dom.document.body.appendChild(el);

    dom.stubRect(el, { left: 100, top: 0, width: 200, height: 20 });
    const rect = el.getBoundingClientRect();
    assert.equal(rect.left, 100);
    assert.equal(rect.width, 200);
    assert.equal(rect.right, 300, 'right is derived from left + width');
    assert.equal(el.offsetWidth, 200, 'the box metrics follow the rect');
    assert.equal(el.clientWidth, 200);
    assert.equal(el.scrollWidth, 200);

    // Diverging the metrics is how an overflow is expressed: content wider than box.
    const track = dom.document.createElement('div');
    dom.document.body.appendChild(track);
    dom.stubRect(track, { width: 334, height: 44, metrics: { scrollWidth: 347 } });
    assert.equal(track.clientWidth, 334);
    assert.equal(track.scrollWidth, 347);
    assert.ok(track.scrollWidth > track.clientWidth, 'an overflow case is now expressible');
  });
});

test('drag() rejects an empty point list rather than silently doing nothing', async () => {
  await withDom(async (dom) => {
    const el = dom.document.createElement('div');
    dom.document.body.appendChild(el);
    await assert.rejects(dom.drag(el, []), /at least one/);
  });
});

// ---------------------------------------------------------------------------
// 9. The gaps round 2 left open: each of these had a demonstrated false green
// ---------------------------------------------------------------------------

test('drag() fires pointerup at the LAST point, not the first', async () => {
  // Transport.tsx's onPointerUp does `commit(posAt(e.clientX))`, so a fader that
  // commits its value from the pointerup coordinate is verified against THAT
  // coordinate. Firing pointerup at points[0] used to pass every drag test here.
  await withDom(async (dom) => {
    const log = [];
    const el = dom.document.createElement('div');
    dom.document.body.appendChild(el);
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      el.addEventListener(type, (e) => log.push([e.type, e.clientX, e.clientY]));
    }

    await dom.drag(el, [[10, 1], [40, 2], [90, 3]]);
    assert.deepEqual(log, [
      ['pointerdown', 10, 1],
      ['pointermove', 40, 2],
      ['pointermove', 90, 3],
      ['pointerup', 90, 3],
    ], 'the pointerup carries the last point, which is what a commit handler reads');

    log.length = 0;
    await dom.drag(el, [[7, 8]]);
    assert.deepEqual(log, [
      ['pointerdown', 7, 8],
      ['pointerup', 7, 8],
    ], 'a one-point drag downs and ups at that same point');
  });
});

test('happyDOM.close() at teardown aborts timers the body left pending', async () => {
  // The header claims pending timers are cancelled at teardown "instead of firing
  // during the next test". That claim is true but was unpinned: skipping the close
  // entirely passed the whole suite.
  const fired = [];
  await withDom(async (dom) => {
    dom.window.setTimeout(() => fired.push('a'), 5);
    dom.window.setTimeout(() => fired.push('b'), 10);
    assert.deepEqual(fired, [], 'neither has fired inside the body');
  });

  // Real time, on Node's timers, well past both delays. If close() had not aborted
  // the window's task manager these would land here — i.e. in whatever test runs next.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(fired, [], '0 of 2 queued timers fired after teardown');
});

test('a frame callback receives a real clock timestamp, not 0', async () => {
  // A playhead doing `pos += v * (t - lastT)` gets t from here. Replacing the
  // timestamp with a constant 0 used to leave the whole suite green.
  await withDom(async (dom) => {
    const seen = [];
    dom.window.requestAnimationFrame((t) => seen.push(t));
    await dom.nextFrame();

    const [first] = seen;
    assert.equal(typeof first, 'number');
    assert.ok(Number.isFinite(first), 'finite');
    assert.ok(first > 0, 'a real clock reading, not 0 and not a fresh time origin');
    assert.ok(
      first <= dom.window.performance.now(),
      'taken from the same clock a component would read, no later than now',
    );

    dom.window.requestAnimationFrame((t) => seen.push(t));
    await dom.nextFrame();
    assert.ok(seen[1] >= seen[0], 'successive frames do not go backwards');
  });
  // NOT asserted, because it is not true: these advance by however long the test
  // took, not by ~16.67ms. See FRAMES in dom.mjs.
});

test('a symbol-keyed global is reported and reverted like any other', async () => {
  // `globalThis[Symbol.for('x')] = singleton` is a common caching idiom, and a
  // names-only snapshot let it cross withDom() calls with no teardown complaint.
  const key = Symbol.for('harness.test.symbolLeak');
  await assert.rejects(
    withDom(async () => { globalThis[key] = 'leaked'; }),
    /globalThis\.Symbol\(harness\.test\.symbolLeak\) was added/,
  );
  assert.equal(globalThis[key], undefined, 'and it was actually removed');
});

test('prototype pollution is caught on every class the window exposes, not six of them', async () => {
  // The watch list is derived from the window. These five were all unwatched, so
  // polluting them was neither detected nor reverted, and the residue was still live
  // in the next withDom() call. PointerEvent and KeyboardEvent are the two classes
  // this harness exists to exercise.
  for (const name of ['HTMLMediaElement', 'PointerEvent', 'KeyboardEvent', 'CSSStyleDeclaration', 'DOMRect']) {
    await assert.rejects(
      withDom(async (dom) => { dom.window[name].prototype.__protoLeak = name; }),
      new RegExp(`${name}\\.prototype\\.__protoLeak was added`),
      `${name}.prototype pollution is reported`,
    );
    const residue = await withDom(async (dom) => dom.window[name].prototype.__protoLeak);
    assert.equal(residue, undefined, `${name}.prototype carried no residue into the next call`);
  }
});

test('[launch path] a stubbed HTMLMediaElement.prototype.play cannot survive into the next test', async () => {
  // There is no AudioContext under happy-dom, so stubbing playback is the documented
  // route — and `HTMLMediaElement.prototype.play = ...` is how it gets written. Before
  // the derived watch list: teardown reported clean, the stub stayed live, and a later
  // test asserting "does NOT auto-play" stacked its own stub on top of one that was
  // still counting. Both green; one lying.
  const original = await withDom(async (dom) => dom.window.HTMLMediaElement.prototype.play);
  assert.equal(typeof original, 'function', 'happy-dom really does own play()');

  let playCalls = 0;
  await assert.rejects(
    withDom(async (dom) => {
      dom.window.HTMLMediaElement.prototype.play = () => { playCalls += 1; };
      const audio = dom.document.createElement('audio');
      audio.play();
      assert.equal(playCalls, 1, "the stub works inside its own test");
    }),
    /HTMLMediaElement\.prototype\.play was modified/,
    'the stub is reported to the test that installed it',
  );

  const callsAfter = playCalls;
  await withDom(async (dom) => {
    assert.equal(
      dom.window.HTMLMediaElement.prototype.play,
      original,
      'the next test sees happy-dom\'s own play(), by identity',
    );
    dom.document.createElement('audio').play();
  });
  assert.equal(playCalls, callsAfter, "the previous test's stub did not count this call");
});

test('an animation frame left queued at teardown fails the test by itself', async () => {
  // The mutation this kills: delete cancelAnimationFrame(id) from a playhead's effect
  // cleanup. Timers are aborted automatically by happyDOM.close() and globals and
  // prototypes are checked automatically, but the frame queue was simply abandoned —
  // so this defect was pure silence unless a test remembered to assert pendingFrames.
  function LeakyPlayhead() {
    const [frame, setFrame] = React.useState(0);
    React.useEffect(() => {
      let id = requestAnimationFrame(function tick() {
        setFrame((n) => n + 1);
        id = requestAnimationFrame(tick);
      });
      return () => { void id; /* the defect: no cancelAnimationFrame(id) */ };
    }, []);
    return React.createElement('div', null, `frame=${frame}`);
  }

  await assert.rejects(
    withDom(async (dom) => {
      await dom.mount(React.createElement(LeakyPlayhead));
      await dom.frames(2);
      await dom.unmountAll();
      assert.equal(dom.pendingFrames, 1, 'the cleanup did not cancel it');
    }),
    /1 animation frame callback\(s\) were still queued at teardown/,
  );

  // And with no explicit unmount either — teardown unmounts, the cleanup still
  // forgets, the frame is still reported.
  await assert.rejects(
    withDom(async (dom) => {
      await dom.mount(React.createElement(LeakyPlayhead));
      await dom.frames(2);
    }),
    /animation frame callback\(s\) were still queued at teardown/,
  );
  assert.equal(domIsActive(), false);
});

test('pendingFrames refuses to answer under realFrames instead of reading a vacuous 0', async () => {
  // frameQueue is never used under realFrames, so this used to be a permanent 0 and
  // `assert.equal(dom.pendingFrames, 0)` — the harness's own documented idiom for
  // "the cleanup cancelled the frame" — passed without checking anything.
  await withDom(async (dom) => {
    dom.window.requestAnimationFrame(() => {});
    assert.throws(() => dom.pendingFrames, /unavailable under \{ realFrames: true \}/);
  }, { realFrames: true });
});

test("a body that calls fetch() does not trip the globalThis check on Node's lazy dispatcher symbol", () => {
  // Node creates Symbol(undici.globalDispatcher.1) on globalThis on the process's
  // FIRST fetch(). Snapshotting symbol keys (which is what catches a Symbol.for
  // singleton leak) could therefore make a fetching body look like it added it — and
  // the harness would then DELETE it, breaking fetch for every later test in the file.
  // Child process, so this is measured from a known-clean process rather than after
  // 40 other tests. Note what the measurement actually shows: importing happy-dom
  // ALREADY creates the symbol, so the HARNESS_OWNED_SYMBOLS exemption is inert today
  // and removing it does not fail this test. What is pinned here is the invariant a
  // test author depends on, not the mechanism that currently provides it.
  const script = `
    import { withDom } from ${JSON.stringify(HARNESS)};
    const KEY = Symbol.for('undici.globalDispatcher.1');
    // Already true: the happy-dom import above created it.
    console.log('symbolAfterHarnessImport=' + (KEY in globalThis));
    let verdict = 'clean';
    try {
      await withDom(async () => {
        // Fails fast (nothing listens on port 1); creating the dispatcher is the point.
        await fetch('http://127.0.0.1:1/').catch(() => {});
      });
    } catch (e) { verdict = e.message; }
    console.log('symbolAfter=' + (KEY in globalThis));
    console.log('teardownClean=' + (verdict === 'clean'));
    console.log('fetchStillWorks=' + (typeof globalThis.fetch === 'function'));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
  });
  assert.match(
    out,
    /^symbolAfterHarnessImport=true$/m,
    "importing the harness already creates Node's dispatcher symbol",
  );
  assert.match(out, /^teardownClean=true$/m, "and the body's fetch is not reported as pollution");
  assert.match(out, /^symbolAfter=true$/m, 'the dispatcher was left in place, not deleted');
  assert.match(out, /^fetchStillWorks=true$/m);
});

test('a failure in the install phase does not wedge the harness for the rest of the file', async () => {
  // `new Window({ url })` ran outside any try/finally, so one typo'd option left
  // `active` true and every later call in the file failed with a misleading
  // "already active" — the wild-goose chase F1 was filed to eliminate.
  await assert.rejects(withDom(async () => {}, { url: 'not a url' }), /Invalid URL/);
  assert.equal(domIsActive(), false, 'the install-phase throw still cleared active');

  // The second bad url is the one that used to show the misleading error.
  await assert.rejects(withDom(async () => {}, { url: 'http://[' }), /Invalid URL/);
  assert.equal(domIsActive(), false);

  assert.equal(await withDom(async () => 'still works'), 'still works');
});

test('a non-Error throw plus a leak still reaches the caller as the body\'s failure', async () => {
  // Assigning `.cause` to a primitive throws in strict module code, and that
  // TypeError REPLACED the body's failure — so F2 was reinstated for non-Error
  // throws, in precisely the case F2 exists for (a throw AND pollution).
  for (const thrown of ['THE REAL FAILURE (string)', 42]) {
    await assert.rejects(
      withDom(async () => {
        globalThis.__nonErrorLeak = 'yes';
        throw thrown;
      }),
      (error) => {
        assert.ok(error instanceof Error, 'the caller gets an Error it can read');
        assert.match(error.message, /THE REAL FAILURE \(string\)|: 42 /, 'the thrown value survives');
        assert.match(
          error.message,
          /a non-Error value \((string|number)\)/,
          'and the message says it was a primitive, not an unwritable Error',
        );
        assert.match(error.message, /__nonErrorLeak was added/, 'and so does the teardown detail');
        assert.equal(error.cause, thrown, 'the original thrown value is reachable');
        return true;
      },
    );
    assert.equal(globalThis.__nonErrorLeak, undefined, 'and the leak was reverted');
  }

  // A non-Error throw with NOTHING to report still propagates completely unchanged.
  await assert.rejects(withDom(async () => { throw 'bare string'; }), (thrown) => {
    assert.equal(thrown, 'bare string');
    return true;
  });
});

test("a body error that already carries its own cause does not swallow the teardown detail", async () => {
  // `bodyError.cause ??= ...` silently DROPPED the teardown report whenever the body
  // threw `new Error(msg, { cause })`, so the leak went unreported.
  const own = new Error('my own cause');
  await assert.rejects(
    withDom(async () => {
      globalThis.__causeLeak = 'yes';
      throw new Error('THE REAL FAILURE', { cause: own });
    }),
    (error) => {
      assert.equal(error.message, 'THE REAL FAILURE', 'still the headline');
      assert.match(String(error.cause?.message), /__causeLeak was added/, 'teardown detail is reported');
      assert.equal(error.cause.cause, own, "and the body's own cause is kept one level down");
      return true;
    },
  );
  assert.equal(globalThis.__causeLeak, undefined);
});

test('prototypes reachable only from instances are watched too, not just window constructors', async () => {
  // watchedPrototypes() enumerates own properties OF THE WINDOW, so it cannot see a
  // class the window never exposes as a constructor. Measured: `window.Performance`,
  // `window.DOMTokenList` and `window.DOMStringMap` are all undefined, yet all three
  // prototypes are shared singletons a test can reach through an instance.
  await withDom(async (dom) => {
    for (const name of ['Performance', 'DOMTokenList', 'DOMStringMap']) {
      assert.equal(typeof dom.window[name], 'undefined', `${name} is not a window constructor`);
    }
  });

  const reach = {
    'Performance.prototype': (dom) => Object.getPrototypeOf(dom.window.performance),
    'DOMTokenList.prototype': (dom) => Object.getPrototypeOf(dom.document.createElement('div').classList),
    'DOMStringMap.prototype': (dom) => Object.getPrototypeOf(dom.document.createElement('div').dataset),
  };
  for (const [label, get] of Object.entries(reach)) {
    await assert.rejects(
      withDom(async (dom) => { get(dom).__instanceProtoLeak = label; }),
      new RegExp(`${label}\\.__instanceProtoLeak was added`),
      `${label} pollution is reported`,
    );
    const residue = await withDom(async (dom) => get(dom).__instanceProtoLeak);
    assert.equal(residue, undefined, `${label} carried no residue into the next call`);
  }
});

test('[frame clock] faking Performance.prototype.now cannot corrupt a later test\'s frames', async () => {
  // This is the sharp one. nextFrame() hands callbacks `window.performance.now()`, so
  // a body that fakes that prototype method used to corrupt THE FRAME CLOCK this
  // whole harness is built on — with no teardown complaint — and every later test's
  // rAF callbacks silently received the fake. Patching a clock prototype is an
  // ordinary way to make a playhead deterministic, so a real test will reach for it.
  const FAKE = 123456;
  await assert.rejects(
    withDom(async (dom) => {
      Object.getPrototypeOf(dom.window.performance).now = () => FAKE;
      assert.equal(dom.window.performance.now(), FAKE, 'the fake works inside its own test');
    }),
    /Performance\.prototype\.now was modified/,
  );

  await withDom(async (dom) => {
    assert.notEqual(dom.window.performance.now(), FAKE, 'the real clock is back');
    let stamp;
    dom.window.requestAnimationFrame((t) => { stamp = t; });
    await dom.nextFrame();
    assert.notEqual(stamp, FAKE, 'and the frame clock was not handed the fake');
    assert.ok(stamp > 0 && Number.isFinite(stamp));
  });
});

test('a static property on a shared constructor is reported and reverted', async () => {
  // `window.Element` is module-level shared state exactly like Element.prototype is,
  // and watching only `.prototype` left it leaking.
  await assert.rejects(
    withDom(async (dom) => { dom.window.Element.__staticLeak = 'yes'; }),
    /^(?!.*prototype).*Element\.__staticLeak was added/s,
  );
  const residue = await withDom(async (dom) => dom.window.Element.__staticLeak);
  assert.equal(residue, undefined);
});

test("a body error that cannot carry a cause still reaches the caller readable", async () => {
  // `instanceof Error` was not enough. Assigning `.cause` ALSO throws in strict module
  // code when the error is frozen, or when `cause` is already non-writable or
  // accessor-only — and that TypeError replaced the body's failure, which is the
  // original F2 defect wearing a different hat. It only bites when there is ALSO
  // pollution, i.e. precisely the case this branch exists for.
  const unattachable = [
    ['frozen', () => Object.freeze(new Error('FROZEN REAL'))],
    ['non-writable cause', () => Object.defineProperty(new Error('NONWRITABLE REAL'), 'cause', {
      value: 'preset', writable: false, configurable: false,
    })],
    ['getter-only cause', () => Object.defineProperty(new Error('GETTERONLY REAL'), 'cause', {
      get: () => 'preset', configurable: false,
    })],
  ];
  for (const [label, make] of unattachable) {
    const thrown = make();
    await assert.rejects(
      withDom(async () => {
        globalThis.__unattachableLeak = 'yes';
        throw thrown;
      }),
      (error) => {
        assert.ok(error instanceof Error, `${label}: the caller gets a readable Error`);
        assert.ok(
          !/^Cannot (add property|assign to|set property)/.test(error.message),
          `${label}: and not a bare TypeError from the cause assignment (got: ${error.message})`,
        );
        assert.match(error.message, new RegExp(thrown.message), `${label}: the body's failure survives`);
        assert.match(
          error.message,
          /an Error that cannot carry a cause/,
          `${label}: and the message says it was an Error, not a primitive`,
        );
        assert.match(error.message, /__unattachableLeak was added/, `${label}: with the teardown detail`);
        assert.equal(error.cause, thrown, `${label}: the original error is reachable`);
        return true;
      },
    );
    assert.equal(globalThis.__unattachableLeak, undefined, `${label}: and the leak was reverted`);
  }
});

// ---------------------------------------------------------------------------
// #813 item 3: a FAILED identity assert on a happy-dom node used to hang inside the
// assert call (Node inspects both sides at depth 1000 and walks the whole window), so
// the file was SIGKILLed and the assertion never reported. Before the fix each of the
// failing calls below never returns; now each throws a normal AssertionError at once.
// ---------------------------------------------------------------------------
const alertP = (dom) => {
  const p = dom.document.createElement('p');
  p.setAttribute('role', 'alert');
  p.textContent = 'Enter a valid email.';
  dom.body.appendChild(p);
  return p;
};
const rejectsWith = (fn, check) => {
  let caught;
  try { fn(); } catch (error) { caught = error; }
  assert.ok(caught instanceof assert.AssertionError, `throws an AssertionError, got ${caught?.constructor?.name}`);
  check(caught);
};

test('[#813] a failed assert.equal(node, null, msg) reports msg at once instead of hanging the file', async () => {
  await withDom(async (dom) => {
    const p = alertP(dom);
    rejectsWith(() => assert.equal(p, null, 'the old error is gone'), (e) => {
      assert.ok(e.message.split("\n")[0] === 'the old error is gone', `message: ${e.message}`);
      assert.ok(e.actual === '<p role="alert">Enter a valid email.</p>', `actual: ${e.actual}`);
      assert.ok(e.expected === 'null', `expected: ${e.expected}`);
      assert.ok(e.operator === 'strictEqual', `operator: ${e.operator}`);
    });
  });
});

test('[#813] without a message the failure names the node briefly; every identity assert is covered', async () => {
  const loose = (await import('node:assert')).default;
  await withDom(async (dom) => {
    const p = alertP(dom);
    const other = dom.document.createElement('div');
    rejectsWith(() => assert.strictEqual(null, p), (e) => {
      assert.ok(e.message.split("\n")[0] === 'null !== <p role="alert">Enter a valid email.</p>', `message: ${e.message}`);
    });
    rejectsWith(() => assert.notEqual(p, p), (e) => {
      assert.ok(e.message.split("\n")[0] === '<p role="alert">Enter a valid email.</p> is identical to <p role="alert">Enter a valid email.</p>', `message: ${e.message}`);
      assert.ok(e.operator === 'notStrictEqual', `operator: ${e.operator}`);
    });
    rejectsWith(() => assert.notStrictEqual(p, p, 'n'), (e) => assert.ok(e.message.split("\n")[0] === 'n'));
    rejectsWith(() => loose.equal(p, undefined, 'l'), (e) => {
      assert.ok(e.message.split("\n")[0] === 'l');
      assert.ok(e.operator === '==', `operator: ${e.operator}`);
    });
    rejectsWith(() => loose.notEqual(p, p, 'ln'), (e) => assert.ok(e.operator === '!=', `operator: ${e.operator}`));
    rejectsWith(() => loose.strictEqual(p, other, 'ls'), (e) => assert.ok(e.expected === '<div></div>', `expected: ${e.expected}`));
    rejectsWith(() => assert.equal(dom.window, null, 'w'), (e) => assert.ok(e.actual === '[happy-dom Window]', `actual: ${e.actual}`));
    rejectsWith(() => assert.equal(p.firstChild, 'x', 't'), (e) => {
      assert.ok(e.actual === '#text "Enter a valid email."', `actual: ${e.actual}`);
      assert.ok(e.expected === '"x"', `expected: ${e.expected}`);
    });
    const long = dom.document.createElement('p');
    long.textContent = 'a'.repeat(300);
    rejectsWith(() => assert.equal(long, null, 'long'), (e) => {
      assert.ok(e.actual === `<p>${'a'.repeat(197)}…`, `actual length ${e.actual.length}`);
    });
  });
});

test('[#813] passing identity asserts on nodes still pass, and plain-value failures keep Node\'s own message', async () => {
  const loose = (await import('node:assert')).default;
  await withDom(async (dom) => {
    const p = alertP(dom);
    assert.equal(p, p);
    assert.strictEqual(dom.find('[role="alert"]'), p);
    assert.notEqual(p, null);
    assert.notStrictEqual(p, dom.body);
    loose.equal(p, p);
    loose.notEqual(p, null);
    rejectsWith(() => assert.equal(1, 2), (e) => {
      assert.ok(e.message.startsWith('Expected values to be strictly equal'), `message: ${e.message}`);
      assert.ok(e.actual === 1 && e.expected === 2, 'plain values are passed through untouched');
    });
    rejectsWith(() => loose.equal(1, 2), (e) => assert.ok(e.message.split("\n")[0] === '1 == 2', `message: ${e.message}`));
    // Loose == still means ==: a node equals its own string form, as in node:assert.
    loose.equal(p, String(p));
    rejectsWith(() => assert.equal(p, String(p), 's'), (e) => assert.ok(e.message.split("\n")[0] === 's'));
    // An empty message is still the caller's message, not replaced by the default.
    rejectsWith(() => assert.equal(p, null, ''), (e) => assert.ok(!e.message.includes('!=='), `message: ${e.message}`));
    // Exactly 200 characters is shown whole; the ellipsis starts above 200.
    const edge = dom.document.createElement('p');
    edge.textContent = 'b'.repeat(193);
    rejectsWith(() => assert.equal(edge, null, 'edge'), (e) => {
      assert.ok(e.actual === `<p>${'b'.repeat(193)}</p>`, `actual: ${e.actual}`);
    });
    const own = new Error('caller error');
    let caught;
    try { assert.equal(p, null, own); } catch (error) { caught = error; }
    assert.ok(caught === own, 'an Error passed as the message is thrown as-is, like node:assert does');
  });
});

// ---------------------------------------------------------------------------
// 10. MUST BE LAST IN THIS FILE — see the "A THROWING EFFECT CLEANUP" note in
//     dom.mjs. React 18.3.1 does not recover from a cleanup that throws out of
//     act(): react-dom's module-level `executionContext` is left non-zero, and the
//     next test in the same PROCESS that goes through the async act path dies with
//     "Should not already be working." and a stack pointing only into React. The
//     harness cannot repair that from outside, so the rule is positional.
// ---------------------------------------------------------------------------

test('after a throwing effect cleanup, every later withDom is refused — synchronously', () => {
  // Child process: the refusal flag poisons the whole process by design, so this
  // cannot be asserted in-file without taking the rest of the file down with it.
  //
  // The SYNCHRONOUS part is the load-bearing part. React 18.3.1 leaves react-dom's
  // executionContext non-zero after a cleanup throws out of act(), which the harness
  // cannot repair — and left unguarded the next withDom() either died with an
  // inscrutable "Should not already be working." or, worse, was absorbed by a
  // matcher-less `await assert.rejects(withDom(...))` and PASSED while asserting
  // nothing. A rejected promise would still be absorbed; a throw raised before the
  // promise exists cannot be.
  const script = `
    import assert from 'node:assert/strict';
    import React from 'react';
    import { withDom } from ${JSON.stringify(HARNESS)};

    function Boom() {
      React.useEffect(() => () => { throw new Error('audioCtx.close() of null'); }, []);
      return React.createElement('div', null, 'boom');
    }
    let first = 'no-throw';
    try {
      await withDom(async (dom) => { await dom.mount(React.createElement(Boom)); });
    } catch (e) { first = e.message; }
    console.log('firstReportsTheCleanup=' + /effect cleanup threw during teardown/.test(first));

    let refusal = 'no-throw';
    try { withDom(async () => {}); } catch (e) { refusal = e.message; }
    console.log('refusesSynchronously=' + (refusal !== 'no-throw'));
    console.log('namesTheCause=' + /React effect cleanup/.test(refusal));
    console.log('namesTheOffendingError=' + /audioCtx\\.close\\(\\) of null/.test(refusal));
    console.log('namesTheRemedy=' + /END of the file/.test(refusal));

    // The false green this closes: a matcher-less assert.rejects must NOT absorb it.
    let absorbed = false;
    try { await assert.rejects(withDom(async () => {})); absorbed = true; } catch {}
    console.log('matcherlessRejectsAbsorbsIt=' + absorbed);
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
  });
  assert.match(out, /^firstReportsTheCleanup=true$/m, 'the cleanup throw is still reported as itself');
  assert.match(out, /^refusesSynchronously=true$/m, 'the next call is refused before a promise exists');
  assert.match(out, /^namesTheCause=true$/m, 'and the refusal explains why');
  assert.match(out, /^namesTheOffendingError=true$/m, 'and quotes the cleanup error that caused it');
  assert.match(out, /^namesTheRemedy=true$/m, 'and says what to do about it');
  assert.match(
    out,
    /^matcherlessRejectsAbsorbsIt=false$/m,
    'a matcher-less assert.rejects cannot turn the refusal into a pass',
  );
});

test('a throwing React effect cleanup at teardown fails the test instead of being swallowed', async () => {
  // This is the shape this codebase will have: `() => audioCtx.close()` where
  // audioCtx is null. Previously the test reported pass.
  await assert.rejects(
    withDom(async (dom) => {
      function Boom() {
        React.useEffect(() => () => {
          throw new Error('audioCtx.close() of null');
        }, []);
        return React.createElement('div', null, 'boom');
      }
      await dom.mount(React.createElement(Boom));
    }),
    /effect cleanup threw during teardown: audioCtx\.close\(\) of null/,
  );
  assert.equal(domIsActive(), false);
});
