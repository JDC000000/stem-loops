/**
 * #706: a modal Sheet closes on a backdrop CLICK (not pointerdown), and only when
 * the press also started on the backdrop. Closing on pointerdown unmounted the
 * backdrop with the finger still down, so the click landed on the page control
 * behind it. These tests mount the real Sheet with its production defaults.
 *
 * Rule for a click with NO preceding pointerdown on the backdrop (assistive-tech
 * or scripted click): it does NOT close the sheet. Escape and Close still do.
 */
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'sheet-backdrop', entries: ['components/play/Sheet.tsx'] });
const React = (await import('react')).default;
const { Sheet } = await import(graph.url('components/play/Sheet.tsx'));

async function mountSheet(dom, extra = {}) {
  let closes = 0;
  await dom.mount(
    React.createElement(
      Sheet,
      { open: true, onClose: () => { closes += 1; }, labelledBy: 't', testId: 'sh', ...extra },
      React.createElement('h2', { id: 't' }, 'Title'),
      React.createElement('button', { 'data-testid': 'child' }, 'Child'),
    ),
  );
  return {
    backdrop: dom.find('[data-testid="sh-backdrop"]'),
    content: dom.find('[data-testid="sh"]'),
    child: dom.find('[data-testid="child"]'),
    closes: () => closes,
  };
}
const click = (dom, el) => dom.act(() => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));

for (const pointerType of ['touch', 'mouse', 'pen']) {
  test(`#706 regression (${pointerType}): pointerdown alone on the backdrop does not close a modal sheet`, async () => {
    await withDom(async (dom) => {
      const s = await mountSheet(dom);
      await dom.pointer('pointerdown', s.backdrop, { pointerType });
      assert.equal(s.closes(), 0);
      await dom.pointer('pointerup', s.backdrop, { pointerType });
      assert.equal(s.closes(), 0, 'still open until the click');
      await dom.unmountAll();
    });
  });

  test(`pointerdown then click on the backdrop closes it, exactly once (${pointerType})`, async () => {
    await withDom(async (dom) => {
      const s = await mountSheet(dom);
      await dom.pointer('pointerdown', s.backdrop, { pointerType });
      await dom.pointer('pointerup', s.backdrop, { pointerType });
      assert.equal(s.closes(), 0);
      await click(dom, s.backdrop);
      assert.equal(s.closes(), 1);
      await dom.unmountAll();
    });
  });
}

test('pointercancel on the backdrop disarms: a later click does not close', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    await dom.pointer('pointerdown', s.backdrop, { pointerType: 'touch' });
    await dom.pointer('pointercancel', s.backdrop, { pointerType: 'touch' });
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0);
    await dom.unmountAll();
  });
});

test('pointercancel on the swipe handle still ends the drag and also disarms the backdrop', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    const handle = dom.find('[data-testid="sh"] > div');
    await dom.pointer('pointerdown', s.backdrop, {});
    await dom.pointer('pointercancel', handle, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0, 'bubbled pointercancel disarms');
    await dom.pointer('pointerdown', handle, { clientY: 0 });
    await dom.pointer('pointercancel', handle, { clientY: 0 });
    await dom.pointer('pointerup', handle, { clientY: 200 });
    assert.equal(s.closes(), 0, 'handle drag was cancelled, so no swipe close');
    await dom.unmountAll();
  });
});

test('pointerdown on the swipe handle then click on the backdrop does not close it', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    const handle = dom.find('[data-testid="sh"] > div');
    await dom.pointer('pointerdown', s.backdrop, {});
    await dom.pointer('pointerdown', handle, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0);
    await dom.unmountAll();
  });
});

test('a press that starts inside the sheet and ends on the backdrop does not close it', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    await dom.pointer('pointerdown', s.content, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0);
    await dom.pointer('pointerdown', s.child, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0, 'a press on a child also disarms');
    await dom.unmountAll();
  });
});

test('a press that starts on the backdrop, then a press inside the sheet, disarms the earlier one', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    await dom.pointer('pointerdown', s.backdrop, {});
    await dom.pointer('pointerdown', s.content, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0);
    await dom.unmountAll();
  });
});

test('a click on a child (bubbling to the backdrop) does not close it, even after a backdrop pointerdown', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    await click(dom, s.child);
    assert.equal(s.closes(), 0);
    await dom.pointer('pointerdown', s.backdrop, {});
    await click(dom, s.child);
    assert.equal(s.closes(), 0, 'target check on click');
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0, 'a click on a child also used up the armed flag');
    await dom.unmountAll();
  });
});

test('modal={false}: pointerdown + click on the backdrop never closes it', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom, { modal: false });
    await dom.pointer('pointerdown', s.backdrop, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0);
    await dom.unmountAll();
  });
});

test('the armed flag is used up by one click: a second bare click does not close', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom, { keepMounted: true });
    await dom.pointer('pointerdown', s.backdrop, {});
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 1);
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 1, 'no pointerdown since the last click');
    await dom.unmountAll();
  });
});

test('a click with no preceding pointerdown (assistive tech, script) does not close it', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    await click(dom, s.backdrop);
    assert.equal(s.closes(), 0);
    await dom.unmountAll();
  });
});

test('a sheet with no hold does not read the clock: set back while it is open, a tap beside it still closes it', async () => {
  await withDom(async (dom) => {
    const s = await mountSheet(dom);
    const real = Date.now;
    Date.now = () => real() - 60_000;
    try {
      await dom.pointer('pointerdown', s.backdrop, { pointerType: 'touch' });
      await click(dom, s.backdrop);
      assert.equal(s.closes(), 1);
    } finally {
      Date.now = real;
    }
    await dom.unmountAll();
  });
});
