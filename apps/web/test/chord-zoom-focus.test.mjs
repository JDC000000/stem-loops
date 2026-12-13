// The chart's zoom buttons must keep keyboard focus when they become unavailable (#737).
//
// THE BUG: Reset, Zoom out and Zoom in set the native `disabled` attribute as a RESULT of
// being pressed (Reset after it resets, Zoom out at the floor, Zoom in at the ceiling). A
// focused button that becomes disabled drops focus to <body>. The chart lives in a modal
// Sheet whose Escape and Tab handling hears keys only on the sheet, so afterwards Escape
// did not close it and Tab left it. Same class as #723 (fixed in #724 with aria-disabled).
//
// THE FIX: aria-disabled="true" while unavailable (attribute absent otherwise), a click
// guard, and an unavailable look (opacity 0.4, cursor not-allowed). The range slider keeps
// native `disabled`: nothing presses it into that state, so it never holds focus then.
//
// VERIFIED IN happy-dom ONLY. happy-dom does not model "focus is lost when the focused
// element becomes disabled", so the focus assertions pin the cause (the element is not
// natively disabled and stays the active element), not a browser's behaviour.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withDom } from './helpers/dom.mjs';
import { loadChordOverlay } from './helpers/load-chord-overlay.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAYLOAD = JSON.parse(readFileSync(join(HERE, 'fixtures/play-chords-3m33s.json'), 'utf8'));
const CONTAINER_PX = 872;
const MAX_PRESSES = 40;

/**
 * A sparse verse and a dense bridge (the shape chord-default-zoom.test.mjs uses): its zoom
 * ceiling is far above the floor, so before the chart is measured only `!measured` can make
 * the buttons unavailable (on the 3:33 fixture the floor and ceiling happen to coincide at
 * zero width and hide that term).
 */
const WIDE_RANGE_PAYLOAD = {
  segments: [
    ...Array.from({ length: 60 }, (_, i) => ({ start_sec: i * 4, end_sec: (i + 1) * 4, label: i % 2 ? 'G:maj' : 'C:maj' })),
    ...Array.from({ length: 55 }, (_, i) => ({ start_sec: 240 + i * 0.4, end_sec: 240 + (i + 1) * 0.4, label: i % 2 ? 'A:min' : 'F:maj' })),
  ].map((seg) => ({ ...seg, confidence: 1 })),
};

const ID = { out: 'zoom-out', in: 'zoom-in', reset: 'zoom-reset', slider: 'zoom-slider' };

/** Mount the real ChordOverlay in a container of `containerPx`, then run `body(d)`. */
async function withOverlay(containerPx, body, payload = PAYLOAD) {
  await withDom(async (dom) => {
    const React = (await import('react')).default;
    const { ChordOverlay } = await loadChordOverlay();
    const w = dom.window;
    const proto = Object.getOwnPropertyDescriptor(w.HTMLElement.prototype, 'getBoundingClientRect')
      ? w.HTMLElement.prototype
      : w.Element.prototype;
    const realDesc = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect');
    const realRect = proto.getBoundingClientRect;
    const hadFetch = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
    const realFetch = globalThis.fetch;
    proto.getBoundingClientRect = function patched() {
      if (this.dataset && this.dataset.testid === 'chord-timeline') {
        const box = { x: 0, y: 0, top: 0, left: 0, right: containerPx, bottom: 36, width: containerPx, height: 36 };
        return { ...box, toJSON: () => box };
      }
      return realRect.call(this);
    };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/play-chords')) {
        return { ok: true, status: 200, json: async () => ({ signed_url: '/signed', expires_in_sec: 60 }) };
      }
      return { ok: true, status: 200, json: async () => payload };
    };
    try {
      await dom.mount(React.createElement(ChordOverlay, { jobId: 'fixture-job' }));
      await dom.act();
      await body(dom);
    } finally {
      if (realDesc) Object.defineProperty(proto, 'getBoundingClientRect', realDesc);
      else delete proto.getBoundingClientRect;
      if (hadFetch) globalThis.fetch = realFetch;
      else delete globalThis.fetch;
      await dom.unmountAll();
    }
  });
}

const btn = (d, key) => d.find(`[data-testid="${ID[key]}"]`);
const pps = (d) => d.find('[data-testid="chord-timeline"]').dataset.pxPerSec;
const ariaDisabled = (el) => el.getAttribute('aria-disabled');
const press = (d, key) => d.act(() => btn(d, key).click());

/** Press `key` until it reports unavailable; fails if it never does. */
async function pressUntilUnavailable(d, key) {
  for (let i = 0; i < MAX_PRESSES && ariaDisabled(btn(d, key)) !== 'true'; i++) await press(d, key);
  assert.equal(ariaDisabled(btn(d, key)), 'true', `${key} never became unavailable`);
}

test('Reset: pressing it makes it unavailable without disabling it or taking its focus', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    const defaultPps = pps(d);
    await press(d, 'in');
    assert.notEqual(pps(d), defaultPps, 'zoom in did not change the zoom');
    const reset = btn(d, 'reset');
    assert.equal(ariaDisabled(reset), null, 'Reset is flagged unavailable while a zoom is set');
    reset.focus();
    assert.equal(d.window.document.activeElement, reset);
    await press(d, 'reset');
    assert.equal(pps(d), defaultPps, 'Reset did not return to the default zoom');
    assert.equal(reset.disabled, false, 'Reset is natively disabled: focus would drop to <body>');
    assert.equal(reset.hasAttribute('disabled'), false);
    assert.equal(ariaDisabled(reset), 'true');
    assert.equal(d.window.document.activeElement, reset, 'Reset lost focus');
    assert.equal(btn(d, 'reset'), reset, 'Reset was re-created');
  });
});

test('Zoom out: reaching the floor makes it unavailable without disabling it or taking its focus', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    const out = btn(d, 'out');
    assert.equal(ariaDisabled(out), null, 'Zoom out is unavailable at the default zoom');
    out.focus();
    // Press until the NEXT press would reach the floor, then take that press with focus held.
    let guard = 0;
    for (;;) {
      assert.ok(guard++ < MAX_PRESSES, 'Zoom out never reached the floor');
      await press(d, 'out');
      if (ariaDisabled(out) === 'true') break;
    }
    assert.equal(out.disabled, false, 'Zoom out is natively disabled: focus would drop to <body>');
    assert.equal(out.hasAttribute('disabled'), false);
    assert.equal(d.window.document.activeElement, out, 'Zoom out lost focus at the floor');
  });
});

test('Zoom in: reaching the ceiling makes it unavailable without disabling it or taking its focus', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    const zin = btn(d, 'in');
    assert.equal(ariaDisabled(zin), null, 'Zoom in is unavailable at the default zoom');
    zin.focus();
    let guard = 0;
    for (;;) {
      assert.ok(guard++ < MAX_PRESSES, 'Zoom in never reached the ceiling');
      await press(d, 'in');
      if (ariaDisabled(zin) === 'true') break;
    }
    assert.equal(zin.disabled, false, 'Zoom in is natively disabled: focus would drop to <body>');
    assert.equal(zin.hasAttribute('disabled'), false);
    assert.equal(d.window.document.activeElement, zin, 'Zoom in lost focus at the ceiling');
  });
});

test('a click on an unavailable zoom button changes nothing', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    // Reset is unavailable at the default zoom.
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true');
    const atDefault = pps(d);
    await press(d, 'reset');
    assert.equal(pps(d), atDefault, 'Reset moved the zoom while unavailable');
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true');

    await pressUntilUnavailable(d, 'in');
    const atCeiling = pps(d);
    await press(d, 'in');
    await press(d, 'in');
    assert.equal(pps(d), atCeiling, 'Zoom in moved the zoom while unavailable');

    await pressUntilUnavailable(d, 'out');
    const atFloor = pps(d);
    assert.notEqual(atFloor, atCeiling);
    await press(d, 'out');
    await press(d, 'out');
    assert.equal(pps(d), atFloor, 'Zoom out moved the zoom while unavailable');
  });
});

test('while available, each button has no aria-disabled and still works', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    const start = pps(d);
    assert.equal(ariaDisabled(btn(d, 'in')), null);
    assert.equal(ariaDisabled(btn(d, 'out')), null);
    await press(d, 'in');
    const zoomedIn = pps(d);
    assert.ok(Number(zoomedIn) > Number(start), 'Zoom in did not zoom in');
    assert.equal(ariaDisabled(btn(d, 'reset')), null, 'Reset is flagged unavailable while a zoom is set');
    await press(d, 'out');
    assert.ok(Number(pps(d)) < Number(zoomedIn), 'Zoom out did not zoom out');
    await press(d, 'in');
    await press(d, 'reset');
    assert.equal(pps(d), start, 'Reset did not return to the default zoom');
    for (const k of ['in', 'out', 'reset']) assert.equal(btn(d, k).hasAttribute('disabled'), false, `${k} is natively disabled`);
  });
});

test('the slider keeps native disabled semantics', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    const slider = btn(d, 'slider');
    assert.equal(slider.disabled, false, 'the slider is disabled on a measured chart');
    assert.equal(slider.hasAttribute('aria-disabled'), false, 'the slider gained aria-disabled');
  });
  // Unmeasured (zero-width container): the slider is natively disabled, and the
  // three buttons are unavailable by aria-disabled and NOT natively disabled.
  await withOverlay(0, async (d) => {
    const slider = btn(d, 'slider');
    assert.equal(slider.disabled, true, 'the slider is enabled before the chart is measured');
    assert.equal(slider.hasAttribute('aria-disabled'), false, 'the slider gained aria-disabled');
    for (const k of ['in', 'out']) {
      assert.equal(ariaDisabled(btn(d, k)), 'true', `${k} is available before the chart is measured`);
      assert.equal(btn(d, k).disabled, false, `${k} is natively disabled`);
    }
  });
});

test('before the chart is measured, a click on Zoom in or Zoom out does nothing', async () => {
  await withOverlay(0, async (d) => {
    const before = pps(d);
    await press(d, 'in');
    await press(d, 'out');
    assert.equal(pps(d), before);
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true');
  });
});

test('the unavailable look is applied only while unavailable', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    const look = (k) => ({ opacity: btn(d, k).style.opacity, cursor: btn(d, k).style.cursor });
    const UNAVAILABLE = { opacity: '0.4', cursor: 'not-allowed' };
    // Default zoom: Reset unavailable, Zoom in and out available.
    assert.deepEqual(look('reset'), UNAVAILABLE);
    for (const k of ['in', 'out']) {
      assert.notDeepEqual(look(k), UNAVAILABLE, `${k} looks unavailable while available`);
      assert.equal(look(k).opacity, '', `${k} carries an opacity while available`);
      assert.equal(look(k).cursor, 'pointer');
    }
    await press(d, 'in');
    assert.equal(look('reset').opacity, '', 'Reset still looks unavailable once a zoom is set');
    assert.equal(look('reset').cursor, 'pointer');
    await pressUntilUnavailable(d, 'in');
    assert.deepEqual(look('in'), UNAVAILABLE);
    await pressUntilUnavailable(d, 'out');
    assert.deepEqual(look('out'), UNAVAILABLE);
    assert.equal(look('in').opacity, '', 'Zoom in still looks unavailable after zooming out');
    assert.equal(look('in').cursor, 'pointer');
  });
});

test('unmeasured chart on a wide-range song: Zoom in and Zoom out are unavailable and inert', async () => {
  // Here the floor and ceiling alone would leave both buttons usable, so the
  // `!measured` term is the only thing that makes them unavailable.
  await withOverlay(
    0,
    async (d) => {
      const before = pps(d);
      for (const k of ['in', 'out']) {
        assert.equal(ariaDisabled(btn(d, k)), 'true', `${k} is available before the chart is measured`);
        assert.equal(btn(d, k).style.opacity, '0.4', `${k} does not look unavailable before the chart is measured`);
        await press(d, k);
      }
      assert.equal(pps(d), before, 'a zoom button acted before the chart was measured');
    },
    WIDE_RANGE_PAYLOAD,
  );
  // The same song once measured: both are available.
  await withOverlay(
    CONTAINER_PX,
    async (d) => {
      for (const k of ['in', 'out']) assert.equal(ariaDisabled(btn(d, k)), null, `${k} is unavailable on a measured wide-range song`);
    },
    WIDE_RANGE_PAYLOAD,
  );
});

/**
 * A sparse song (four long chords): the readable default zoom is at or under the floor, so the
 * chart opens AT the floor with no zoom set. A click on the unavailable Zoom out must not set a
 * zoom either: Reset would turn available for a zoom the user never chose (26B self-check,
 * mutant "Zoom out guard without the floor term").
 */
const SPARSE_PAYLOAD = {
  segments: ['C:maj', 'G:maj', 'A:min', 'F:maj'].map((label, i) => ({ start_sec: i * 50, end_sec: (i + 1) * 50, label, confidence: 1 })),
};

test('a chart that opens at the floor: a click on the unavailable Zoom out sets no zoom', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    assert.equal(ariaDisabled(btn(d, 'out')), 'true', 'precondition: the chart opens at the floor');
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true', 'precondition: no zoom is set');
    const before = pps(d);
    await press(d, 'out');
    assert.equal(pps(d), before);
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true', 'Zoom out set a zoom while unavailable: Reset turned available');
  }, SPARSE_PAYLOAD);
});

/**
 * A short clip (four 2 s chords at 872 px): the whole track fits, so floor = ceiling = default
 * = 80 px/sec and the chart opens at the ceiling with no zoom set. A click on the unavailable
 * Zoom in must not set a zoom either: Reset would turn available for a zoom the user never
 * chose (fable and sonnet reviews of 0cfefd1b, mutant I8 "Zoom in guard without the ceiling term").
 */
const SHORT_CLIP_PAYLOAD = {
  segments: ['C:maj', 'G:maj', 'A:min', 'F:maj'].map((label, i) => ({ start_sec: i * 2, end_sec: (i + 1) * 2, label, confidence: 1 })),
};

test('a short clip that opens at the ceiling: a click on the unavailable Zoom in sets no zoom', async () => {
  await withOverlay(CONTAINER_PX, async (d) => {
    assert.equal(ariaDisabled(btn(d, 'in')), 'true', 'precondition: the chart opens at the ceiling');
    assert.equal(ariaDisabled(btn(d, 'out')), 'true', 'precondition: floor = ceiling');
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true', 'precondition: no zoom is set');
    const before = pps(d);
    await press(d, 'in');
    assert.equal(pps(d), before);
    assert.equal(ariaDisabled(btn(d, 'reset')), 'true', 'Zoom in set a zoom while unavailable: Reset turned available');
  }, SHORT_CLIP_PAYLOAD);
});
