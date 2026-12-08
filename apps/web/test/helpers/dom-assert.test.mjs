// #810: the node-safe assert. A failing equality check on a happy-dom element must
// throw a short, named AssertionError at once, never hand the element itself to
// node:assert (which inspects it for seconds and lets the reporter OOM the file).
import test from 'node:test';
import strict from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import assert, { describeNode, isDomNode } from './dom-assert.mjs';
import { withDom } from './dom.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Run `fn`, expect an AssertionError, return it. */
function caught(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return strict.fail('expected the assertion to throw');
}

/**
 * Called first in every test that hands a REAL happy-dom node to the helper. If
 * the guard is broken, a real node would be inspected by node:assert and the file
 * OOM-killed with no test named (the very #810 failure), so check the guard on
 * cheap stand-ins and stop this test by name before touching a real node.
 */
function guardIsOn() {
  const fake = { nodeType: 1, nodeName: 'I', attributes: [], textContent: '' };
  for (const [what, fn] of [
    ['node as actual', () => assert.equal(fake, null)],
    ['node as expected', () => assert.equal(null, fake)],
    ['node in an array', () => assert.deepEqual([fake], [null])],
    ['negated', () => assert.notEqual(fake, fake)],
  ]) {
    const e = caught(fn);
    if (!/different node|same node/.test(e.message)) strict.fail(`the node guard is off (${what}): refusing to hand a real node to node:assert`);
  }
}

const mk = (dom, html) => {
  dom.document.body.innerHTML = html;
  return dom.document.body.firstElementChild;
};

// First, and on stand-ins that are cheap to inspect: if the guard were ever
// dropped, these fail by name instead of the file being OOM-killed on a real node.
test('the guard is on: node-shaped values never reach node:assert; other objects do', () => {
  const fake = (id) => ({ nodeType: 1, nodeName: 'DIV', attributes: [{ name: 'data-testid', value: id }], textContent: ' a\n   b ' });
  strict.equal(caught(() => assert.equal(fake('x'), null)).message, 'equal, different node: expected null, got <div data-testid="x"> text="a b"');
  strict.equal(caught(() => assert.equal(null, fake('y'))).message, 'equal, different node: expected <div data-testid="y"> text="a b", got null');
  // An object with a nodeType but no nodeName is not a node: plain deep equality applies.
  assert.deepEqual({ nodeType: 1 }, { nodeType: 1 });
});

test('a failing equal(node, null) throws a short AssertionError that names the element and carries no node', async () => {
  guardIsOn();
  await withDom(async (dom) => {
    const el = mk(dom, '<button data-testid="mix-reset" aria-disabled="true">Reset<span> mix</span></button>');
    const e = caught(() => assert.equal(el, null, 'desktop has its presets, not the phone Reset'));
    strict.equal(e.name, 'AssertionError');
    strict.equal(
      e.message,
      'desktop has its presets, not the phone Reset: equal, different node: expected null, got <button data-testid="mix-reset" aria-disabled="true"> text="Reset mix"',
    );
    strict.ok(!isDomNode(e.actual) && !isDomNode(e.expected), 'no node on the error for the reporter to walk');
    // With no message the detail alone is the message.
    strict.equal(caught(() => assert.strictEqual(el, null)).message, 'strictEqual, different node: expected null, got <button data-testid="mix-reset" aria-disabled="true"> text="Reset mix"');
  });
});

test('every guarded method: identity passes, a different node or null fails with a bounded message', async () => {
  guardIsOn();
  await withDom(async (dom) => {
    dom.document.body.innerHTML = '<p id="a">A</p><p id="b">B</p>';
    const [a, b] = [dom.document.getElementById('a'), dom.document.getElementById('b')];
    for (const m of ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual']) {
      assert[m](a, a);
      assert[m]([a, b], [a, b]);
      strict.match(caught(() => assert[m](a, b, m)).message, new RegExp(`^${m}: ${m}, different node: expected <p id="b"> text="B", got <p id="a"> text="A"$`));
      strict.match(caught(() => assert[m](null, a)).message, /expected <p id="a"> text="A", got null$/);
      strict.match(caught(() => assert[m]([a], [b])).message, /expected \[<p id="b"> text="B"\], got \[<p id="a"> text="A"\]$/);
      strict.match(caught(() => assert[m]([a], [a, b])).message, /different node/, 'length differs');
    }
    for (const m of ['notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual']) {
      assert[m](a, b);
      assert[m](a, null);
      assert[m]([a], [b]);
      strict.match(caught(() => assert[m](a, a)).message, new RegExp(`^${m}, same node: expected <p id="a"> text="A", got <p id="a"> text="A"$`));
    }
    // The focus idiom: a different active element fails by name, fast.
    a.tabIndex = 0;
    a.focus();
    strict.match(caught(() => assert.equal(dom.document.activeElement, b, 'focus stays on Reset')).message, /^focus stays on Reset: equal, different node: expected <p id="b">/);
  });
});

test('a long element is clipped: the message stays bounded however big the page is', async () => {
  guardIsOn();
  await withDom(async (dom) => {
    const el = mk(dom, `<div data-testid="big" title="${'t'.repeat(5000)}">${'word '.repeat(5000)}</div>`);
    const e = caught(() => assert.equal(el, null));
    strict.ok(e.message.length < 400, `message is ${e.message.length} chars`);
    strict.ok(e.message.startsWith(`equal, different node: expected null, got <div data-testid="big" title="${'t'.repeat(40)}..."> text="word word`), e.message);
    // A long inline style is left out, so the test id is always in view.
    const styled = mk(dom, `<span style="${'color: red; '.repeat(40)}" data-testid="phone-countdown-text">3s</span>`);
    strict.equal(caught(() => assert.equal(styled, null)).message, 'equal, different node: expected null, got <span data-testid="phone-countdown-text"> text="3s"');
  });
});

test('values with no node in them behave exactly like node:assert/strict', () => {
  assert.equal(1, 1);
  assert.deepEqual({ a: [1, 2] }, { a: [1, 2] });
  assert.notEqual(1, 2);
  assert.notDeepEqual([1], [2]);
  const e = caught(() => assert.equal(1, 2, 'one is two'));
  strict.equal(e.message, caught(() => strict.equal(1, 2, 'one is two')).message, 'the same message node:assert builds');
  strict.match(e.message, /^one is two/);
  strict.equal(e.actual, 1);
  strict.equal(e.expected, 2);
  strict.equal(e.operator, 'strictEqual', 'the strict variant, not loose');
  strict.throws(() => assert.equal('1', 1), { name: 'AssertionError' });
  strict.throws(() => assert.deepEqual({ a: 1 }, { a: '1' }), { name: 'AssertionError' });
  strict.throws(() => assert({}.missing, 'callable like assert()'), { message: 'callable like assert()' });
  strict.equal(assert.match, strict.match);
  strict.equal(assert.rejects, strict.rejects);
  strict.equal(assert.strict, assert, 'assert.strict is the node-safe one too');
  // An Error passed as the message is thrown as is, like node:assert.
  const boom = new Error('custom');
  strict.equal(caught(() => assert.equal({ nodeType: 1, nodeName: 'X', outerHTML: '<x>' }, null, boom)), boom);
});

test('describeNode is bounded and never throws', () => {
  strict.equal(describeNode(null), 'null');
  strict.equal(describeNode(undefined), 'undefined');
  strict.equal(describeNode('x'.repeat(500)).length, MAXLEN_QUOTED);
  strict.equal(describeNode({ nodeType: 3, nodeName: '#text', textContent: 'hi' }), '#text "hi"');
  strict.equal(describeNode({ nodeType: 9, nodeName: '#document' }), '#document');
  const hostile = { nodeType: 1, nodeName: 'DIV', get attributes() { throw new Error('no'); } };
  strict.equal(describeNode(hostile), '<DIV>');
});
const MAXLEN_QUOTED = 160 + 3 + 2;

test('#810: the player DOM test files use the node-safe assert, not node:assert directly', () => {
  for (const f of ['play-player-screen.test.mjs', 'chord-stage-phase-a.test.mjs']) {
    const src = readFileSync(join(HERE, '..', f), 'utf8');
    strict.match(src, /^import assert from '\.\/helpers\/dom-assert\.mjs';/m, f);
    strict.doesNotMatch(src, /from 'node:assert/, `${f} imports node:assert directly`);
  }
});
