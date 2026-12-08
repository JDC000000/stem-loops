/**
 * `node:assert/strict`, made safe to hand a happy-dom node to (#810).
 *
 * WHY THIS EXISTS
 * ---------------
 * `assert.equal(dom.find('[data-testid="x"]'), null)` reads well, but when it
 * FAILS the actual value is a live happy-dom element. Building the
 * AssertionError inspects it (about 3 s and a ~600 kB message for one empty
 * <div>, measured on Node 22 + happy-dom 21.0.4), and node:test's reporter then
 * walks the same object graph again (window, document, every listener) until
 * the process is OOM-killed. A one-line regression therefore showed up as
 * "not ok 1 - test/<file>.test.mjs ... signal: 'SIGKILL'" after 30-60 s, with
 * no test named. Passing a message does not help: the cost is in `actual`.
 * A custom `util.inspect` hook on Node.prototype does not help either:
 * assert inspects with `customInspect: false`.
 *
 * WHAT IT DOES
 * ------------
 * Use it exactly like `node:assert/strict`:
 *
 *     import assert from './helpers/dom-assert.mjs';
 *
 * Every method is the strict one, unchanged, EXCEPT the equality family
 * (equal, strictEqual, notEqual, notStrictEqual, deepEqual, deepStrictEqual,
 * notDeepEqual, notDeepStrictEqual): when either side is a DOM node, or an
 * array / plain object holding one at any depth, the check is done here and a
 * failure is thrown with a short, readable description of the node(s) instead
 * of the node itself. The test fails at once, under its own name, with e.g.
 *
 *     desktop has its presets, not the phone Reset: expected null, got <button data-testid="mix-reset" ...>
 *
 * Semantics, never weaker than node:assert/strict:
 *   - equal / strictEqual / notEqual / notStrictEqual: Object.is, as node does.
 *   - deepEqual / deepStrictEqual: arrays and plain objects are walked; a node
 *     matches only the SAME node (identity: two elements that look alike are not
 *     "the same element" for a DOM test, so this is stricter than node); every
 *     other value is compared with util.isDeepStrictEqual, as node does.
 *   - notDeepEqual / notDeepStrictEqual: fail when the two sides are the same
 *     by the rule above OR differ only by distinct look-alike nodes
 *     (Node#isEqualNode), which is what node:assert does for look-alikes. So for
 *     two distinct look-alike nodes BOTH deepEqual and notDeepEqual fail: assert
 *     what you mean with equal / notEqual.
 *   - Only arrays and plain objects are walked for nodes. A Map, Set, NodeList
 *     or class instance holding a node goes to node:assert as is (slow on fail).
 * Values with no node in them go straight to node:assert/strict.
 */
import strict from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const MAX = 160;
const ATTR_MAX = 40;

/** A happy-dom (or any DOM) node: has a numeric nodeType and a string nodeName. */
export function isDomNode(v) {
  return v !== null && typeof v === 'object' && typeof v.nodeType === 'number' && typeof v.nodeName === 'string';
}

const isPlain = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** True when `v` is a node, or an array / plain object holding one at any depth. */
export function holdsNode(v, seen = new Set()) {
  if (isDomNode(v)) return true;
  if (!Array.isArray(v) && !isPlain(v)) return false;
  if (seen.has(v)) return false;
  seen.add(v);
  return (Array.isArray(v) ? v : Object.values(v)).some((x) => holdsNode(x, seen));
}

const clip = (s) => (s.length > MAX ? `${s.slice(0, MAX)}...` : s);

/** A short, bounded, human description of a value that may be a DOM node. Never throws. */
export function describeNode(v, depth = 0) {
  if (Array.isArray(v)) return depth > 3 ? '[...]' : clip(`[${v.map((x) => describeNode(x, depth + 1)).join(', ')}]`);
  if (isPlain(v) && !isDomNode(v)) {
    if (depth > 3) return '{...}';
    return clip(`{${Object.entries(v).map(([k, x]) => `${k}: ${describeNode(x, depth + 1)}`).join(', ')}}`);
  }
  if (!isDomNode(v)) {
    if (typeof v === 'string') return JSON.stringify(clip(v));
    if (v === null || typeof v !== 'object') return String(v);
    return clip(Object.prototype.toString.call(v));
  }
  try {
    if (v.nodeType === 1) {
      // The opening tag without `style` (inline styles can be long enough to push
      // data-testid out of the clipped message), each attribute value capped.
      const attrs = [...(v.attributes ?? [])]
        .filter((a) => a.name !== 'style')
        .map((a) => ` ${a.name}="${a.value.length > ATTR_MAX ? `${a.value.slice(0, ATTR_MAX)}...` : a.value}"`)
        .join('');
      const open = `<${String(v.nodeName).toLowerCase()}${attrs}>`;
      const text = String(v.textContent ?? '').replace(/\s+/g, ' ').trim();
      return clip(text ? `${open} text=${JSON.stringify(clip(text))}` : open);
    }
    return clip(`${v.nodeName}${v.nodeType === 3 ? ` ${JSON.stringify(String(v.textContent))}` : ''}`);
  } catch {
    return `<${String(v.nodeName)}>`;
  }
}

const identity = (a, b) => a === b;
const lookAlike = (a, b) => {
  if (a === b) return true;
  try {
    return typeof a.isEqualNode === 'function' && a.isEqualNode(b) === true;
  } catch {
    return false;
  }
};

/**
 * Deep equality where nodes are compared with `nodeEq`, arrays and plain
 * objects are walked, and everything else goes to util.isDeepStrictEqual.
 */
export function deepSame(a, b, nodeEq = identity, seen = new Map()) {
  if (isDomNode(a) || isDomNode(b)) return isDomNode(a) && isDomNode(b) && nodeEq(a, b);
  if (!holdsNode(a) && !holdsNode(b)) return isDeepStrictEqual(a, b);
  if (Array.isArray(a) !== Array.isArray(b) || isPlain(a) !== isPlain(b)) return false;
  if (seen.get(a) === b) return true;
  seen.set(a, b);
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepSame(x, b[i], nodeEq, seen));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepSame(a[k], b[k], nodeEq, seen));
}

function fail(message, want, actual, expected) {
  const detail = `${want}: expected ${describeNode(expected)}, got ${describeNode(actual)}`;
  if (message instanceof Error) throw message;
  strict.fail(message ? `${message}: ${detail}` : detail);
}

function guarded(name, base, negate, deep) {
  return function nodeSafe(actual, expected, message) {
    if (!holdsNode(actual) && !holdsNode(expected)) return base(actual, expected, message);
    if (!deep) {
      const same = Object.is(actual, expected);
      if (negate ? same : !same) fail(message, negate ? `${name}, same node` : `${name}, different node`, actual, expected);
      return;
    }
    if (!negate) {
      if (!deepSame(actual, expected)) fail(message, `${name}, different node`, actual, expected);
      return;
    }
    if (deepSame(actual, expected)) fail(message, `${name}, same node`, actual, expected);
    if (deepSame(actual, expected, lookAlike)) fail(message, `${name}, look-alike nodes`, actual, expected);
  };
}

const assert = (value, message) => strict.ok(value, message);
Object.assign(assert, strict);
for (const [name, negate] of [
  ['equal', false],
  ['strictEqual', false],
  ['deepEqual', false],
  ['deepStrictEqual', false],
  ['notEqual', true],
  ['notStrictEqual', true],
  ['notDeepEqual', true],
  ['notDeepStrictEqual', true],
]) {
  assert[name] = guarded(name, strict[name], negate, /deep/i.test(name));
}
assert.strict = assert;

export default assert;
