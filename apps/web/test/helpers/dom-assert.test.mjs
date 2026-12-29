// #810: the node-safe assert. A failing equality check on a happy-dom element must
// throw a short, named AssertionError at once, never hand the element itself to
// node:assert (which inspects it for seconds and lets the reporter OOM the file).
import test from 'node:test';
import strict from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import assert, { deepSame, describeNode, holdsNode, isDomNode } from './dom-assert.mjs';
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
    ['node not first in an array', () => assert.deepEqual([1, fake], [1, null])],
    ['node in a nested array', () => assert.deepEqual([[fake]], [[null]])],
    ['node in a plain object', () => assert.deepEqual({ x: { el: fake } }, { x: { el: null } })],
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
      const same = [a, b];
      assert[m](same, same);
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
    // Deep variants walk arrays and plain objects: every position, any depth, in order.
    for (const m of ['deepEqual', 'deepStrictEqual']) {
      assert[m]([a, b], [a, b]);
      assert[m]([a, { k: 1 }], [a, { k: 1 }], 'non-node members compare structurally, as node does');
      assert[m]({ el: a, list: [b, 'x'] }, { el: a, list: [b, 'x'] });
      for (const [act, exp, why] of [
        [[a, b], [a, a], 'differs after index 0'],
        [[b, a], [a, b], 'order'],
        [[1, a], [1, b], 'node not first'],
        [[[a]], [[b]], 'nested array'],
        [{ el: a }, { el: b }, 'plain object'],
        [{ el: a, k: 1 }, { el: a, k: 2 }, 'non-node member differs'],
        [{ el: a }, { el: a, k: 1 }, 'extra key'],
        [{ el: a, k: 1 }, { el: a, j: 1 }, 'different key'],
        [[a, { k: 1 }], [a, { k: '1' }], 'strict, not loose'],
        [[a], { 0: a }, 'array is not an object'],
        [{ el: a }, new Map([['el', a]]), 'plain object is not a Map'],
        [{ el: a, k: undefined }, { el: a, j: undefined }, 'different key, both undefined'],
        [[a], { 0: a, length: 1 }, 'array is not an array-like'],
        [{ el: a }, new (class Box { constructor() { this.el = a; } })(), 'plain object is not a class instance'],
        [[a], new (class Box { constructor() { this[0] = a; this.length = 1; } })(), 'array is not a class-instance array-like'],
        [new (class Box { constructor() { this[0] = a; this.length = 1; } })(), [a], 'class-instance array-like is not an array'],
      ]) {
        strict.match(caught(() => assert[m](act, exp)).message, new RegExp(`^${m}, different node: `), why);
      }
      strict.match(caught(() => assert[m]([a, b], [a, a])).message, /expected \[<p id="a"> text="A", <p id="a"> text="A"\], got \[<p id="a"> text="A", <p id="b"> text="B"\]$/);
      strict.match(caught(() => assert[m]({ el: a }, { el: b })).message, /expected \{el: <p id="b"> text="B"\}, got \{el: <p id="a"> text="A"\}$/);
      // A cycle is walked once, not forever.
      const o = { el: a };
      o.self = o;
      const p = { el: a };
      p.self = p;
      assert[m](o, p);
      strict.match(caught(() => assert[m](o, { el: b, self: o })).message, /different node/);
    }
    // The shallow variants are Object.is, exactly like node: a different array is a different value.
    for (const m of ['equal', 'strictEqual']) {
      strict.match(caught(() => assert[m]([a], [a])).message, new RegExp(`^${m}, different node: `));
    }
    for (const m of ['notEqual', 'notStrictEqual']) assert[m]([a], [a]);
    for (const m of ['notDeepEqual', 'notDeepStrictEqual']) {
      assert[m]([a, b], [a, a]);
      assert[m]({ el: a, k: 1 }, { el: a, k: 2 });
      strict.match(caught(() => assert[m]([a, b], [a, b])).message, new RegExp(`^${m}, same node: `));
      strict.match(caught(() => assert[m]({ x: [a] }, { x: [a] })).message, new RegExp(`^${m}, same node: `));
    }
    // The focus idiom: a different active element fails by name, fast.
    a.tabIndex = 0;
    a.focus();
    strict.match(caught(() => assert.equal(dom.document.activeElement, b, 'focus stays on Reset')).message, /^focus stays on Reset: equal, different node: expected <p id="b">/);
  });
});

test('two distinct look-alike nodes: notDeep* fails like node:assert; notEqual passes like node:assert; deep* fails (identity)', async () => {
  guardIsOn();
  await withDom(async (dom) => {
    dom.document.body.innerHTML = '<div></div><div></div><div class="z"></div>';
    const [x, y, z] = dom.document.body.children;
    strict.notEqual(x, y);
    for (const m of ['notDeepEqual', 'notDeepStrictEqual']) {
      strict.equal(caught(() => assert[m](x, y, 'twins')).message, `twins: ${m}, look-alike nodes: expected <div>, got <div>`);
      strict.match(caught(() => assert[m]([1, { el: x }], [1, { el: y }])).message, new RegExp(`^${m}, look-alike nodes: `));
      assert[m](x, z);
      assert[m]([x], [z]);
    }
    for (const m of ['notEqual', 'notStrictEqual']) assert[m](x, y);
    for (const m of ['deepEqual', 'deepStrictEqual']) strict.match(caught(() => assert[m](x, y)).message, new RegExp(`^${m}, different node: `));
    // Pure functions behind it.
    strict.equal(deepSame([x], [y]), false, 'identity by default');
    strict.equal(deepSame([x], [x]), true);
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
  // A plain object with a string nodeName but no numeric nodeType is not a node.
  strict.equal(isDomNode({ nodeName: 'X' }), false);
  strict.equal(isDomNode({ nodeType: '1', nodeName: 'X' }), false);
  strict.equal(isDomNode({ nodeType: 1, nodeName: 'X' }), true);
  assert.deepEqual({ nodeName: 'X' }, { nodeName: 'X' });
  assert.deepStrictEqual([{ nodeName: 'X' }], [{ nodeName: 'X' }]);
  strict.equal(holdsNode({ a: [{ b: { nodeType: 1, nodeName: 'X' } }] }), true);
  strict.equal(holdsNode(Object.assign(Object.create(null), { el: { nodeType: 1, nodeName: 'X' } })), true, 'a null-prototype object is plain');
  strict.equal(holdsNode(new Map([['a', { nodeType: 1, nodeName: 'X' }]])), false, 'a Map is not walked');
  const cyc = [];
  cyc.push(cyc);
  strict.equal(holdsNode(cyc), false, 'a cycle terminates');
  const fake = { nodeType: 1, nodeName: 'X', attributes: [], textContent: '' };
  // An empty message reads like no message (node also falls back to its own message for '').
  strict.equal(caught(() => assert.equal(fake, null, '')).message, 'equal, different node: expected null, got <x>');
  strict.equal(caught(() => assert.equal(fake, null, 'why')).message, 'why: equal, different node: expected null, got <x>');
  const boom = new Error('custom');
  strict.equal(caught(() => assert.equal({ nodeType: 1, nodeName: 'X', outerHTML: '<x>' }, null, boom)), boom);
});

test('describeNode is bounded and never throws', () => {
  strict.equal(describeNode(null), 'null');
  strict.equal(describeNode(undefined), 'undefined');
  strict.equal(describeNode('x'.repeat(500)).length, MAXLEN_QUOTED);
  // Clip boundaries: exactly at the cap is kept whole, one over is cut.
  strict.equal(describeNode('x'.repeat(160)), JSON.stringify('x'.repeat(160)));
  strict.equal(describeNode('x'.repeat(161)), JSON.stringify(`${'x'.repeat(160)}...`));
  const withAttr = (n) => ({ nodeType: 1, nodeName: 'A', attributes: [{ name: 't', value: 'v'.repeat(n) }], textContent: '' });
  strict.equal(describeNode(withAttr(40)), `<a t="${'v'.repeat(40)}">`);
  strict.equal(describeNode(withAttr(41)), `<a t="${'v'.repeat(40)}...">`);
  // Arrays and plain objects are described, bounded, and a cycle does not hang.
  strict.equal(describeNode([1, { el: withAttr(1) }]), '[1, {el: <a t="v">}]');
  strict.equal(describeNode(Array(500).fill(1)).length, 163);
  const deep = { a: { b: { c: { d: { e: 1 } } } } };
  strict.equal(describeNode(deep), '{a: {b: {c: {d: {...}}}}}');
  const loop = { n: 1 };
  loop.self = loop;
  strict.ok(describeNode(loop).length <= 163);
  strict.equal(describeNode({ nodeType: 3, nodeName: '#text', textContent: 'hi' }), '#text "hi"');
  strict.equal(describeNode({ nodeType: 9, nodeName: '#document' }), '#document');
  const hostile = { nodeType: 1, nodeName: 'DIV', get attributes() { throw new Error('no'); } };
  strict.equal(describeNode(hostile), '<DIV>');
});
const MAXLEN_QUOTED = 160 + 3 + 2;

const METHODS = ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual'];
/** What a call does: 'pass', or the thrown error's name, code and message. */
const outcome = (fn) => {
  try {
    fn();
    return 'pass';
  } catch (e) {
    return `${e?.name}|${e?.code}|${e?.message}`;
  }
};

test('non-DOM values: every method does exactly what node:assert/strict does (outcome, message, getter calls)', () => {
  let calls = 0;
  const getter = () => ({ get k() { calls += 1; return 1; } });
  const thrower = { get k() { throw new Error('getter ran'); } };
  const badTag = { get [Symbol.toStringTag]() { throw new Error('tag getter ran'); } };
  const hidden = { nodeType: 1, nodeName: 'HIDDEN', attributes: [], textContent: '' };
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const noKeys = new Proxy({}, { ownKeys() { throw new Error('ownKeys trap ran'); } });
  let deep = [];
  for (let i = 0; i < 20000; i += 1) deep = [deep];
  const holes = [, 1]; // eslint-disable-line no-sparse-arrays
  const extra = [1];
  extra.extra = 1;
  const sym = Symbol('s');
  const cycA = [1];
  cycA.push(cycA);
  const cycB = [1];
  const cycC = [1, cycB];
  cycB.push(cycC);
  class Box { constructor() { this[0] = 1; this.length = 1; } }
  const pairs = [
    ['getter, same object', () => { const o = getter(); return [o, o]; }],
    ['getter vs plain', () => [getter(), { k: 1 }]],
    ['throwing getter, same object', () => [thrower, thrower]],
    ['throwing getter vs empty', () => [thrower, {}]],
    ['revoked proxy, same', () => [revoked, revoked]],
    ['revoked proxy vs empty', () => [revoked, {}]],
    ['throwing ownKeys proxy, same', () => [noKeys, noKeys]],
    ['throwing ownKeys proxy vs empty', () => [noKeys, {}]],
    ['20000-deep array, same', () => [deep, deep]],
    ['20000-deep array vs empty', () => [deep, []]],
    ['hole vs undefined', () => [holes, [undefined, 1]]],
    ['null prototype vs plain', () => [Object.assign(Object.create(null), { a: 1 }), { a: 1 }]],
    ['symbol keys differ', () => [{ [sym]: 1 }, { [sym]: 2 }]],
    ['extra own prop on an array', () => [extra, [1]]],
    ['class array-like vs array', () => [new Box(), [1]]],
    ['array vs class array-like', () => [[1], new Box()]],
    ['differently shaped cycles', () => [cycA, cycB]],
    ['throwing toStringTag, same object', () => [badTag, badTag]],
    ['throwing toStringTag vs empty', () => [badTag, {}]],
    ['a node only in a non-enumerable prop', () => [Object.defineProperty({}, 'el', { value: hidden, enumerable: false }), {}]],
    ['NaN', () => [NaN, NaN]],
    ['+0 vs -0', () => [0, -0]],
    ['loose types', () => ['1', 1]],
    ['an Error message is thrown as is', () => [1, 2, new Error('mine')]],
  ];
  for (const m of METHODS) {
    for (const [what, make] of pairs) {
      calls = 0;
      const mine = outcome(() => assert[m](...make()));
      const mineCalls = calls;
      calls = 0;
      const theirs = outcome(() => strict[m](...make()));
      // node's own inspect of a 20000-deep array stops where the stack runs out, so its tail depends on
      // call depth: compare the error and the first line there, the whole message everywhere else.
      const norm = what.startsWith('20000') ? (o) => o.split('\n')[0] : (o) => o;
      strict.equal(norm(mine), norm(theirs), `${m}: ${what}`);
      strict.equal(mineCalls, calls, `${m}: ${what}: getter calls`);
    }
    strict.equal(outcome(() => assert[m](1)), outcome(() => strict[m](1)), `${m}: one argument is ERR_MISSING_ARGS`);
    strict.equal(outcome(() => assert[m]()), outcome(() => strict[m]()), `${m}: no arguments`);
  }
  // Lazy: a passing identity call, and a passing shallow call, never look inside the value.
  let tagReads = 0;
  const tagged = { get [Symbol.toStringTag]() { tagReads += 1; return 'Object'; }, k: [1] };
  for (const m of ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual']) assert[m](tagged, tagged);
  for (const m of ['notEqual', 'notStrictEqual']) assert[m](tagged, { k: [1] });
  strict.equal(tagReads, 0, 'no walk on a passing identity / shallow call');
  strict.match(outcome(() => assert.equal(1)), /ERR_MISSING_ARGS/);
  strict.equal(outcome(() => assert()), outcome(() => strict.ok()), 'assert() with no value is ERR_MISSING_ARGS');
  // An object whose nodeType getter throws, or a proxy around a node shape, is not a node.
  strict.equal(isDomNode({ nodeName: 'X', get nodeType() { throw new Error('no'); } }), false);
  strict.equal(isDomNode(new Proxy({ nodeType: 1, nodeName: 'X' }, {})), false);
});

test('node-holding deep*: decided by node:assert with the node as an identity token (holes, prototypes, symbols, extra props, cycles)', () => {
  const el = { nodeType: 1, nodeName: 'I', attributes: [], textContent: '' };
  const token = { stand: 'in' };
  const sym = Symbol('s');
  class Box { constructor(x) { this[0] = x; this.length = 1; } }
  class Holder { constructor(x) { this.el = x; } }
  const cases = [
    ['hole vs undefined', (x) => [[, x], [undefined, x]]], // eslint-disable-line no-sparse-arrays
    ['undefined vs hole', (x) => [[undefined, x], [, x]]], // eslint-disable-line no-sparse-arrays
    ['null prototype vs plain', (x) => [Object.assign(Object.create(null), { a: x }), { a: x }]],
    ['symbol values differ', (x) => [{ a: x, [sym]: 1 }, { a: x, [sym]: 2 }]],
    ['symbol key missing', (x) => [{ a: x, [sym]: 1 }, { a: x }]],
    ['extra own prop on an array', (x) => { const y = [x]; y.extra = 1; return [y, [x]]; }],
    ['class array-like vs array', (x) => [new Box(x), [x]]],
    ['array vs class array-like', (x) => [[x], new Box(x)]],
    ['same class instance shape', (x) => [new Holder(x), new Holder(x)]],
    ['class instance vs plain', (x) => [new Holder(x), { el: x }]],
    ['differently shaped cycles', (x) => { const a = [x]; a.push(a); const b = [x]; const c = [x, b]; b.push(c); return [a, b]; }],
    ['self cycles', (x) => { const a = [x]; a.push(a); const b = [x]; b.push(b); return [a, b]; }],
    ['undefined-valued key vs missing key', (x) => [{ el: x, k: undefined }, { el: x }]],
    ['equal', (x) => [[x, { k: [1] }], [x, { k: [1] }]]],
    ['node only under a symbol key', (x) => [{ [sym]: x }, { [sym]: [x] }]],
    ['array vs object with Array.prototype', (x) => [[x], Object.setPrototypeOf({ 0: x }, Array.prototype)]],
  ];
  for (const m of ['deepEqual', 'deepStrictEqual', 'notDeepEqual', 'notDeepStrictEqual']) {
    for (const [what, make] of cases) {
      const theirs = outcome(() => strict[m](...make(token))) === 'pass';
      const e = caught(() => { assert[m](...make(el)); throw new Error('passed'); });
      strict.equal(e.message === 'passed', theirs, `${m}: ${what}`);
      if (!theirs) strict.match(e.message, new RegExp(`^${m}, (different|same) node: `), `${m}: ${what}: short message`);
    }
  }
  strict.equal(holdsNode(new Holder(el)), true, 'class instances are walked');
  strict.equal(holdsNode(new Proxy({ el }, {})), false, 'proxies are not entered');
  // A getter beside a node runs once node compares: its error is node's error, not a pass.
  const getterThrows = () => ({ el, get k() { throw new Error('getter ran'); } });
  for (const m of ['deepEqual', 'notDeepEqual']) {
    strict.equal(outcome(() => assert[m](getterThrows(), { el, k: 1 })), 'Error|undefined|getter ran', m);
  }
  strict.equal(holdsNode({ get el() { throw new Error('no'); } }), false, 'accessors are not run');
});

test('notDeep* on two distinct nodes whose isEqualNode throws: not look-alikes, so it passes', () => {
  const hostile = () => ({ nodeType: 1, nodeName: 'X', isEqualNode() { throw new Error('boom'); } });
  const [p, q] = [hostile(), hostile()];
  for (const m of ['notDeepEqual', 'notDeepStrictEqual']) {
    assert[m](p, q);
    assert[m]([p], [q]);
    strict.match(caught(() => assert[m](p, p)).message, new RegExp(`^${m}, same node: `));
  }
  const truthy = () => ({ nodeType: 1, nodeName: 'X', isEqualNode: () => 1 });
  assert.notDeepEqual([truthy()], [truthy()], 'only isEqualNode() === true is a look-alike');
  const twin = () => ({ nodeType: 1, nodeName: 'X', isEqualNode: (o) => o.nodeName === 'X' });
  strict.match(caught(() => assert.notDeepEqual([twin()], [twin()])).message, /^notDeepEqual, look-alike nodes: /);
});

test('one node-shaped argument: every method throws ERR_MISSING_ARGS, exactly like node:assert/strict', async () => {
  const fake = { nodeType: 1, nodeName: 'X', attributes: [], textContent: '' };
  for (const m of METHODS) {
    strict.throws(() => assert[m](fake), { code: 'ERR_MISSING_ARGS' }, `${m}(node-shape)`);
    strict.equal(outcome(() => assert[m](fake)), outcome(() => strict[m](fake)), `${m}(node-shape): same as node`);
  }
  guardIsOn();
  await withDom(async (dom) => {
    const el = mk(dom, '<p id="one">one</p>');
    for (const m of METHODS) {
      strict.throws(() => assert[m](el), { code: 'ERR_MISSING_ARGS', name: 'TypeError' }, `${m}(element)`);
    }
  });
});

test('#810: the player DOM test files use the node-safe assert, not node:assert directly', () => {
  for (const f of ['play-player-screen.test.mjs', 'chord-stage-phase-a.test.mjs']) {
    const src = readFileSync(join(HERE, '..', f), 'utf8');
    strict.match(src, /^import assert from '\.\/helpers\/dom-assert\.mjs';/m, f);
    strict.doesNotMatch(src, /from 'node:assert/, `${f} imports node:assert directly`);
  }
});

// #813 item 3: a failing `assert.equal(node, null, msg)` from node's own assert inside
// withDom() OOM-hangs the file (SIGKILL after 20-45 s, no test named): the hang is in the
// assert call, not in dom.mjs teardown. So every file that uses withDom() takes its `assert`
// from this helper, and gets node's assert by NO other route either.

/** Every way a file can reach node's assert module, as `spelling` labels. */
const NODE_ASSERT_ROUTES = [
  // static import of any shape: default, `{ strict as assert }`, `{ equal }`, `* as assert`
  ['import … from', /\bfrom\s*['"](?:node:)?assert(?:\/strict)?['"]/],
  // bare side-effect import
  ['import "…"', /\bimport\s*['"](?:node:)?assert(?:\/strict)?['"]/],
  ['require(…)', /\brequire\s*\(\s*['"`](?:node:)?assert(?:\/strict)?['"`]\s*\)/],
  ['import(…)', /\bimport\s*\(\s*['"`](?:node:)?assert(?:\/strict)?['"`]\s*\)/],
  // #880 M12: node 22's process.getBuiltinModule() returns a builtin with no import at all;
  // the optional call `getBuiltinModule?.(…)` too (PR964 review note)
  ['getBuiltinModule(…)', /\bgetBuiltinModule\s*(?:\?\.\s*)?\(\s*['"`](?:node:)?assert(?:\/strict)?['"`]\s*\)/],
];
// #880 M13, an accepted limit: a COMPUTED specifier (`import('node:' + 'assert')`, `require(name)`,
// `process.getBuiltinModule(spec)`, a template literal with a `${…}` in it) is known only at run
// time, so no source scan can see it. The guard names that limit here and pins it in the
// self-test below (COMPUTED_NOT_CAUGHT) instead of claiming to catch it; review is the only
// check for that shape.
const nodeAssertRoutes = (src) => NODE_ASSERT_ROUTES.filter(([, re]) => re.test(src)).map(([label]) => label);
const DOM_ASSERT_IMPORT = /\bimport\s+assert\b[^;]*?from\s*['"][^'"]*dom-assert\.mjs['"]/;
/** What is wrong with one withDom() file's assert wiring: [] when it is right. */
const assertWiringProblems = (src) => {
  const routes = nodeAssertRoutes(src);
  if (routes.length) return routes;
  return DOM_ASSERT_IMPORT.test(src) ? [] : ['no dom-assert import'];
};

/**
 * The only withDom() test file allowed to reach node's assert: this one. It imports
 * node:assert/strict as `strict` to compare the helper with node, and its withDom() calls use
 * the helper's own `assert`. (dom-assert.mjs wraps node:assert/strict too, but it is not a
 * test file and never calls withDom(), so the scan never reaches it.)
 */
const NODE_ASSERT_ALLOWED = new Set(['test/helpers/dom-assert.test.mjs']);

/**
 * withDom() files in apps/web: the scan must find EXACTLY this many. Hand-kept: adding or
 * removing a withDom file means changing this number in the same PR (RETRO880 M11: a floor
 * that never rises lets later deletions go unseen).
 */
const WITHDOM_FILES_FLOOR = 92; // +1 QA round 3 (29C: demo-layer-escape), +2 in 29B round 2 (#1174: home-demo-early-tap, demo-layer-same-page-link), +1 (#1173: signup-signin-qa2), +1 (signed-in-note)

test('[#813] the node-assert detector catches every spelling, and not the dom-assert import', () => {
  const caught = [
    `import assert from 'node:assert';`,
    `import assert from 'assert';`,
    `import assert from 'node:assert/strict';`,
    `import assert from "assert/strict";`,
    `import { strict as assert } from 'node:assert';`,
    `import { equal } from 'node:assert/strict';`,
    `import { equal, ok } from 'assert/strict';`,
    `import * as assert from 'node:assert/strict';`,
    `import 'node:assert';`,
    `const assert = require('node:assert/strict');`,
    `const assert = require("assert");`,
    `const { strict: assert } = require('assert');`,
    'const a = require(`node:assert`);', // RETRO880 M8: the backtick quote of the require route
    "const assert = (await import('node:assert/strict')).default;",
    'const { equal } = await import(`assert`);',
    `const a = await import( "node:assert" );`,
    // #880 M12: process.getBuiltinModule, every spelling of the specifier
    `const assert = process.getBuiltinModule('node:assert');`,
    `const assert = process.getBuiltinModule("assert");`,
    'const { strict } = process.getBuiltinModule(`node:assert/strict`);',
    `const a = globalThis.process.getBuiltinModule( 'assert/strict' );`,
    // the optional-call spelling (PR964 review note)
    `const a = process?.getBuiltinModule?.('node:assert');`,
    `const a = process.getBuiltinModule?.( "assert/strict" );`,
    `const a = process.getBuiltinModule ?. ('node:assert');`,
  ];
  for (const src of caught) {
    strict.ok(nodeAssertRoutes(src).length > 0, `not caught: ${src}`);
  }
  const clean = [
    `import assert from './helpers/dom-assert.mjs';`,
    `import assert from './dom-assert.mjs';`,
    `import assert, { deepSame } from '../../../test/helpers/dom-assert.mjs';`,
    `import { assertNever } from './assert-never.mjs';`,
    `const x = require('assertion-lib');`,
    `import test from 'node:test';`,
    `const fs = process.getBuiltinModule('node:fs');`,
    `const x = process.getBuiltinModule('assertion-lib');`,
    `const fs = process?.getBuiltinModule?.('node:fs');`,
  ];
  for (const src of clean) {
    strict.deepEqual(nodeAssertRoutes(src), [], `false alarm: ${src}`);
  }
  // The route is named, so an offender line says which way it reached node's assert.
  strict.deepEqual(nodeAssertRoutes(`const a = process.getBuiltinModule('node:assert');`), ['getBuiltinModule(…)']);
  // #880 M13: what the scan CANNOT see. These do reach node's assert at run time, but the
  // specifier is computed, so a source scan finds no route. This pins the accepted limit: if a
  // later change starts catching one, move it to `caught` above.
  const COMPUTED_NOT_CAUGHT = [
    "const a = await import('node:' + 'assert');",
    'const a = await import(`node:${"assert"}`);',
    "const name = 'node:assert'; const a = require(name);",
    "const a = process.getBuiltinModule(['node', 'assert'].join(':'));",
  ];
  for (const src of COMPUTED_NOT_CAUGHT) {
    strict.deepEqual(nodeAssertRoutes(src), [], `now caught, move it to \`caught\`: ${src}`);
  }
  // A withDom file must also actually take `assert` from the helper, and from nowhere else.
  strict.deepEqual(assertWiringProblems(`import assert from './helpers/dom-assert.mjs';`), []);
  strict.deepEqual(assertWiringProblems(`import { strict as assert } from './helpers/dom-assert.mjs';`), ['no dom-assert import']);
  strict.deepEqual(assertWiringProblems(`import assert from './helpers/other.mjs';`), ['no dom-assert import']);
  strict.deepEqual(assertWiringProblems(`import assert from './helpers/dom-assert.mjs';\nconst a = require('assert');`), ['require(…)']);
  strict.deepEqual(
    assertWiringProblems(`import assert from './helpers/dom-assert.mjs';\nconst a = process.getBuiltinModule('node:assert');`),
    ['getBuiltinModule(…)'],
  );
});

/** Directories the walk never enters: installed packages and build or tool output. */
const SKIP_DIR = (name) => name === 'node_modules' || name.startsWith('.');

/**
 * #880 note 4: every `.test.mjs` file under `root`, at any depth (not one directory level),
 * as `/`-separated paths relative to `root`, sorted. node_modules and dot directories (.next,
 * .turbo) are skipped; symlinks are not followed.
 */
const testFilesUnder = (root, readdirSync) => {
  const out = [];
  const walk = (rel) => {
    for (const ent of readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })) {
      const path = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!SKIP_DIR(ent.name)) walk(path);
      } else if (ent.isFile() && ent.name.endsWith('.test.mjs')) {
        out.push(path);
      }
    }
  };
  walk('');
  return out.sort();
};

test('[#880] the test-file walk goes to any depth, takes .test.mjs only, and skips node_modules and dot dirs', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'dom-assert-walk-'));
  try {
    for (const f of [
      'top.test.mjs',
      'a-sibling.test.mjs', // sorts before 'a/…' as a string, after it in a depth-first walk
      'a/one.test.mjs',
      'a/b/c/deep.test.mjs',
      'a/b/not-a-test.mjs',
      'a/b/other.test.js',
      'a/b/other.spec.mjs',
      'a/b/test.mjs',
      'node_modules/pkg/dep.test.mjs',
      'a/node_modules/pkg/dep.test.mjs',
      '.next/cache/built.test.mjs',
      'a/.turbo/x.test.mjs',
    ]) {
      mkdirSync(join(root, dirname(f)), { recursive: true });
      writeFileSync(join(root, f), '');
    }
    // A directory whose name ends in .test.mjs is entered, not counted.
    mkdirSync(join(root, 'dir.test.mjs'));
    writeFileSync(join(root, 'dir.test.mjs', 'inner.test.mjs'), '');
    (await import('node:fs')).symlinkSync(join(root, 'top.test.mjs'), join(root, 'link.test.mjs'));
    strict.deepEqual(testFilesUnder(root, readdirSync), [
      'a-sibling.test.mjs',
      'a/b/c/deep.test.mjs',
      'a/one.test.mjs',
      'dir.test.mjs/inner.test.mjs',
      'top.test.mjs',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('[#813] every withDom() test file imports assert from dom-assert.mjs and reaches node:assert no other way', async () => {
  const { readdirSync } = await import('node:fs');
  const web = join(HERE, '..', '..');
  const offenders = [];
  const allowedSeen = [];
  let checked = 0;
  // #880 note 4: all of apps/web, at any depth (was a fixed list of five directories).
  for (const rel of testFilesUnder(web, readdirSync)) {
    const src = readFileSync(join(web, rel), 'utf8');
    // A withDom file: names withDom AND imports the harness (any relative path to dom.mjs).
    if (!/\bwithDom\b/.test(src) || !/['"`](?:\.{1,2}\/)[^'"`]*?\bdom\.mjs['"`]/.test(src)) continue;
    checked += 1;
    if (NODE_ASSERT_ALLOWED.has(rel)) { allowedSeen.push(rel); continue; }
    const problems = assertWiringProblems(src);
    if (problems.length) offenders.push(`${rel}: ${problems.join(', ')}`);
  }
  strict.equal(checked, WITHDOM_FILES_FLOOR, `the scan found ${checked} withDom files, WITHDOM_FILES_FLOOR says ${WITHDOM_FILES_FLOOR}: update the constant if a withDom file was added or removed`);
  strict.deepEqual(allowedSeen, ['test/helpers/dom-assert.test.mjs'], 'the allow-list is still needed');
  strict.deepEqual(offenders, [], 'withDom files must take assert from ./helpers/dom-assert.mjs only');
});
