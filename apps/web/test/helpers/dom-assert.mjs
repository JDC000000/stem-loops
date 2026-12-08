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
 * notDeepEqual, notDeepStrictEqual): when either side is a DOM node (or an array
 * holding one), the check is done here by identity and a failure is thrown with
 * a short, readable description of the node(s) instead of the node itself. The
 * test fails at once, under its own name, with e.g.
 *
 *     desktop has its presets, not the phone Reset: expected null, got <button data-testid="mix-reset" ...>
 *
 * Identity for the deep variants is deliberate: two different elements that
 * happen to look alike are not "the same element" for a DOM test.
 * Values with no node in them go straight to node:assert/strict.
 */
import strict from 'node:assert/strict';

const MAX = 160;
const ATTR_MAX = 40;

/** A happy-dom (or any DOM) node: has a numeric nodeType and a string nodeName. */
export function isDomNode(v) {
  return v !== null && typeof v === 'object' && typeof v.nodeType === 'number' && typeof v.nodeName === 'string';
}

const holdsNode = (v) => isDomNode(v) || (Array.isArray(v) && v.some(isDomNode));

const clip = (s) => (s.length > MAX ? `${s.slice(0, MAX)}...` : s);

/** A short, bounded, human description of a value that may be a DOM node. Never throws. */
export function describeNode(v) {
  if (Array.isArray(v)) return `[${v.map(describeNode).join(', ')}]`;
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

const sameRef = (a, b) =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;

function fail(message, want, actual, expected) {
  const detail = `${want}: expected ${describeNode(expected)}, got ${describeNode(actual)}`;
  if (message instanceof Error) throw message;
  strict.fail(message === undefined ? detail : `${message}: ${detail}`);
}

function guarded(name, base, negate) {
  return function nodeSafe(actual, expected, message) {
    if (!holdsNode(actual) && !holdsNode(expected)) return base(actual, expected, message);
    const same = sameRef(actual, expected);
    if (negate ? same : !same) fail(message, negate ? `${name}, same node` : `${name}, different node`, actual, expected);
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
  assert[name] = guarded(name, strict[name], negate);
}
assert.strict = assert;

export default assert;
