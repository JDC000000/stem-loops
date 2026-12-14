// Practice presets: the "Which part do you play?" question takes and returns focus (issue #720).
//
// The REAL Presets component (and the real lib/play/presets.ts) is transpiled and mounted under
// happy-dom (test/helpers/dom.mjs). Every assertion presses a button and reads where focus is.
// Focus is compared as a string (the label of document.activeElement), never as an element:
// a failing assert.equal on a DOM element makes node inspect the whole happy-dom graph.
//
// CANNOT COVER: a real screen reader announcement, or real browser focus semantics (happy-dom
// moves activeElement on .focus() but has no focus-visible ring or AT tree).

import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src, jsx = false) =>
  ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
      ...(jsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
    },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'presets-focus-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
writeFileSync(join(dir, 'presets-lib.mjs'), toJs(read('src/lib/play/presets.ts')));
writeFileSync(join(dir, 'styles.mjs'), 'export default new Proxy({}, { get: (_t, k) => String(k) });\n');
const js = toJs(read('src/components/play/Presets.tsx'), true)
  .replace(/from ['"]@\/lib\/play\/presets['"]/g, `from './presets-lib.mjs'`)
  .replace(/from ['"]\.\/Presets\.module\.css['"]/g, `from './styles.mjs'`);
assert.deepEqual([...js.matchAll(/from ['"](@\/[^'"]+|[^'"]*\.css)['"]/g)].map((m) => m[1]), [], 'an import was left unresolved');
writeFileSync(join(dir, 'Presets.mjs'), js);

const React = (await import('react')).default;
const { Presets } = await import(pathToFileURL(join(dir, 'Presets.mjs')).href);

const NAMES = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const stems = (over = {}) =>
  NAMES.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false, ...(over[name] ?? {}) }));

const el = (props) => React.createElement(Presets, { stems: stems(), part: null, onPreset() {}, onPart() {}, ...props });

/** A readable name for where focus is: button text, or BODY / NONE. Never the element itself. */
const at = (dom) => {
  const a = dom.window.document.activeElement;
  if (!a || a === dom.window.document.body) return 'BODY';
  return (a.textContent ?? '').trim();
};
const btn = (dom, text, root = dom.window.document) =>
  [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text) ?? null;
const press = async (dom, text, root) => {
  const b = btn(dom, text, root);
  assert.equal(b !== null, true, `a "${text}" button is on screen`);
  await dom.act(async () => { b.click(); });
};

test('Mute my part: the question opens with focus on Guitar (the pre-selected part)', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Mute my part');
    assert.equal(at(dom), 'Guitar');
    assert.equal(dom.find('[data-autofocus]').getAttribute('aria-pressed'), 'true');
  });
});

test('Solo my part: the question opens with focus on Guitar', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Solo my part');
    assert.equal(at(dom), 'Guitar');
  });
});

test('Change opens the question with focus on the remembered part, not the default', async () => {
  await withDom(async (dom) => {
    await dom.mount(el({ part: 'drums' }));
    await press(dom, 'Change');
    assert.equal(at(dom), 'Drums');
  });
});

test('Confirm from Mute my part returns focus to Mute my part and reports the choice', async () => {
  await withDom(async (dom) => {
    const calls = [];
    await dom.mount(el({ onPreset: (...a) => calls.push(['preset', ...a]), onPart: (p) => calls.push(['part', p]) }));
    await press(dom, 'Mute my part');
    await press(dom, 'Mute guitar');
    assert.equal(at(dom), 'Mute my part');
    assert.deepEqual(calls, [['part', 'guitar'], ['preset', 'mine', 'guitar']]);
  });
});

test('Confirm from Solo my part returns focus to Solo my part', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Solo my part');
    await press(dom, 'Solo guitar');
    assert.equal(at(dom), 'Solo my part');
  });
});

test('Cancel from Mute my part returns focus to Mute my part', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Mute my part');
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Mute my part');
  });
});

test('Cancel from Solo my part returns focus to Solo my part', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Solo my part');
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Solo my part');
  });
});

test('Change then Cancel returns focus to Change', async () => {
  await withDom(async (dom) => {
    await dom.mount(el({ part: 'bass' }));
    await press(dom, 'Change');
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Change');
  });
});

test('Change then Confirm: the parent remembers the part so Change is still there and takes focus back', async () => {
  await withDom(async (dom) => {
    await dom.mount(el({ part: 'bass' }));
    await press(dom, 'Change');
    await press(dom, 'Mute bass');
    assert.equal(at(dom), 'Change');
  });
});

test('the opener "Change" is gone after close (blocked note replaces it): focus falls back to the first preset button', async () => {
  await withDom(async (dom) => {
    const host = await dom.mount(el({ part: 'bass' }));
    await press(dom, 'Change');
    // While the question is open the part's stem becomes unavailable: the note becomes the blocked note.
    await dom.rerender(host, el({ part: 'bass', stems: stems({ bass: { availability: 'unavailable' } }) }));
    assert.equal(at(dom), 'Bass', 'a props-only change did not move focus');
    await press(dom, 'Cancel');
    assert.equal(btn(dom, 'Change') === null, true, 'Change is replaced by the blocked note');
    assert.equal(at(dom), 'Mute my part');
  });
});

test('the opener Change is not rendered after close (no remembered part any more): focus falls back to the first preset button', async () => {
  await withDom(async (dom) => {
    const host = await dom.mount(el({ part: 'bass' }));
    await press(dom, 'Change');
    await dom.rerender(host, el({ part: null }));
    await press(dom, 'Cancel');
    assert.equal(btn(dom, 'Change') === null, true, 'no Change button without a remembered part');
    assert.equal(at(dom), 'Mute my part');
  });
});

test('no focus is taken on first mount', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    assert.equal(at(dom), 'BODY');
    await dom.mount(el({ part: 'bass' }));
    assert.equal(at(dom), 'BODY');
  });
});

test('a props-only re-render (stems, part) does not steal focus, closed or open', async () => {
  await withDom(async (dom) => {
    const host = await dom.mount(el());
    const outside = dom.window.document.createElement('button');
    outside.textContent = 'Elsewhere';
    dom.window.document.body.appendChild(outside);
    await dom.act(async () => { outside.focus(); });
    await dom.rerender(host, el({ stems: stems({ guitar: { muted: true } }) }));
    assert.equal(at(dom), 'Elsewhere');
    await press(dom, 'Mute my part');
    assert.equal(at(dom), 'Guitar');
    await dom.act(async () => { outside.focus(); });
    await dom.rerender(host, el({ stems: stems({ keys: { gain: 0.5 } }) }));
    assert.equal(at(dom), 'Elsewhere', 'open question, new stems: focus left alone');
  });
});

test('picking another part inside the question does not move focus', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Mute my part');
    assert.equal(at(dom), 'Guitar');
    // happy-dom's click() does not focus; park focus on Drums, then pick Keys: the component must not move it.
    await dom.act(async () => { btn(dom, 'Drums').focus(); });
    await press(dom, 'Keys');
    assert.equal(btn(dom, 'Mute keys') !== null, true, 'the choice changed');
    assert.equal(at(dom), 'Drums', 'focus stayed where it was');
  });
});

test('two instances do not cross-focus', async () => {
  await withDom(async (dom) => {
    const a = await dom.mount(el({ idPrefix: 'a' }));
    const b = await dom.mount(el({ idPrefix: 'b' }));
    const inA = (t) => btn(dom, t, a);
    const inB = (t) => btn(dom, t, b);
    await dom.act(async () => { inB('Solo my part').click(); });
    assert.equal(dom.window.document.activeElement?.closest('fieldset')?.getAttribute('data-testid'), 'b');
    assert.equal(at(dom), 'Guitar');
    await dom.act(async () => { inA('Mute my part').click(); });
    assert.equal(dom.window.document.activeElement?.closest('fieldset')?.getAttribute('data-testid'), 'a');
    await dom.act(async () => { btn(dom, 'Cancel', a).click(); });
    assert.equal(dom.window.document.activeElement?.closest('fieldset')?.getAttribute('data-testid'), 'a');
    assert.equal(at(dom), 'Mute my part');
    await dom.act(async () => { btn(dom, 'Cancel', b).click(); });
    assert.equal(dom.window.document.activeElement?.closest('fieldset')?.getAttribute('data-testid'), 'b');
    assert.equal(at(dom), 'Solo my part');
  });
});

test('the fallback never reaches outside this component: a preset-like button elsewhere is ignored', async () => {
  await withDom(async (dom) => {
    const decoy = dom.window.document.createElement('button');
    decoy.setAttribute('data-preset', 'mine');
    decoy.textContent = 'Decoy';
    dom.window.document.body.prepend(decoy);
    const host = await dom.mount(el({ part: 'bass' }));
    await press(dom, 'Change');
    await dom.rerender(host, el({ part: 'bass', stems: stems({ bass: { availability: 'unavailable' } }) }));
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Mute my part');
  });
});

test('the opener after Solo then reopening via Mute is the new opener (opener is remembered per open)', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Solo my part');
    await press(dom, 'Cancel');
    await press(dom, 'Mute my part');
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Mute my part');
  });
});

test('opening the question in a second instance while the first is already open focuses the second one\'s part', async () => {
  await withDom(async (dom) => {
    const a = await dom.mount(el({ idPrefix: 'a' }));
    const b = await dom.mount(el({ idPrefix: 'b' }));
    await dom.act(async () => { btn(dom, 'Mute my part', a).click(); });
    await dom.act(async () => { btn(dom, 'Solo my part', b).click(); });
    assert.equal(dom.window.document.activeElement?.closest('fieldset')?.getAttribute('data-testid'), 'b');
    assert.equal(at(dom), 'Guitar');
  });
});

test('reopening the SAME question after Cancel takes focus again, and closes back to its opener', async () => {
  await withDom(async (dom) => {
    await dom.mount(el());
    await press(dom, 'Mute my part');
    assert.equal(at(dom), 'Guitar');
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Mute my part');
    await press(dom, 'Mute my part');
    assert.equal(at(dom), 'Guitar', 'second open of the same preset takes focus again');
    await press(dom, 'Cancel');
    assert.equal(at(dom), 'Mute my part');
  });
});

// A parent that remembers the part (as PlayerScreen does), so "Change" is rendered right after Confirm.
const Parent = () => {
  const [part, setPart] = React.useState(null);
  return React.createElement(Presets, { stems: stems(), part, onPreset() {}, onPart: setPart });
};

test('Confirm from Mute my part with a parent that stores the part: focus returns to Mute my part, not Change', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Parent));
    await press(dom, 'Mute my part');
    await press(dom, 'Mute guitar');
    assert.equal(btn(dom, 'Change') !== null, true, 'Change is rendered after the part is remembered');
    assert.equal(at(dom), 'Mute my part');
  });
});

test('Confirm from Solo my part with a parent that stores the part: focus returns to Solo my part, not Change', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Parent));
    await press(dom, 'Solo my part');
    await press(dom, 'Solo guitar');
    assert.equal(btn(dom, 'Change') !== null, true, 'Change is rendered after the part is remembered');
    assert.equal(at(dom), 'Solo my part');
  });
});
