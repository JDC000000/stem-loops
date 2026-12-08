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
 * Contract: for values with no DOM node in them it IS node:assert/strict.
 *   - Every call goes to node:assert/strict with its own arguments (so missing
 *     arguments, Error messages, getters, proxies, cycles and deep nesting behave
 *     as node) unless a DOM node is actually present. Presence is checked lazily:
 *       * equal / strictEqual / notEqual / notStrictEqual: Object.is first; only a
 *         FAILING call looks for a node (to pick the short message).
 *       * deep variants: an identical pair goes straight to node; otherwise an
 *         iterative walk (no recursion, no getter calls, proxies not entered) of
 *         arrays and Object-tagged objects (plain, null-prototype, class
 *         instances) looks for a node. Anything that throws in that walk means
 *         "no node": node:assert gets the call.
 *   - When a node IS present, the deep variants are still decided by node: both
 *     sides are copied with each node replaced by an identity token (same node,
 *     same token; prototypes, holes, symbol keys, extra own props and cycles kept)
 *     and util.isDeepStrictEqual compares the copies. So a node matches only the
 *     SAME node (stricter than node, which would compare two look-alike elements
 *     structurally) and nothing else is ever weaker than node.
 *   - notDeepEqual / notDeepStrictEqual also fail when the sides differ only by
 *     distinct look-alike nodes (Node#isEqualNode), which is what node:assert does
 *     for look-alikes. So for two distinct look-alike nodes BOTH deepEqual and
 *     notDeepEqual fail: assert what you mean with equal / notEqual.
 *   - Not walked: Map, Set, Error and other non-Object-tagged containers, accessor
 *     properties, proxies. A node inside one goes to node:assert as is (slow on
 *     fail, never wrong).
 */
import strict from 'node:assert/strict';
import { isDeepStrictEqual, types } from 'node:util';

const MAX = 160;
const ATTR_MAX = 40;

const isObj = (v) => v !== null && typeof v === 'object';

/** A happy-dom (or any DOM) node: has a numeric nodeType and a string nodeName. Never throws, never enters a proxy. */
export function isDomNode(v) {
  if (!isObj(v) || types.isProxy(v)) return false;
  try {
    return typeof v.nodeType === 'number' && typeof v.nodeName === 'string';
  } catch {
    return false;
  }
}

const isPlain = (v) => {
  if (!isObj(v) || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Walked for nodes: arrays and Object-tagged objects (plain, null-proto, class instances); never a proxy or a node. */
const walkable = (v) =>
  isObj(v) && !types.isProxy(v) && !isDomNode(v) && (Array.isArray(v) || Object.prototype.toString.call(v) === '[object Object]');

/** Own enumerable data-property values (string and symbol keys), read from descriptors: no getter runs. */
function ownValues(v) {
  const out = [];
  const ds = Object.getOwnPropertyDescriptors(v);
  for (const k of Reflect.ownKeys(ds)) if (ds[k].enumerable && 'value' in ds[k]) out.push(ds[k].value);
  return out;
}

/** True when `v` is a node, or an array / Object-tagged object holding one at any depth. Iterative. */
export function holdsNode(v) {
  if (!isObj(v)) return false;
  const seen = new Set();
  const stack = [v];
  while (stack.length) {
    const x = stack.pop();
    if (isDomNode(x)) return true;
    if (seen.has(x) || !walkable(x)) continue;
    seen.add(x);
    for (const y of ownValues(x)) if (isObj(y)) stack.push(y);
  }
  return false;
}

/** holdsNode, but anything that throws while looking means "no node": node:assert gets the call. */
const safeHolds = (v) => {
  try {
    return holdsNode(v);
  } catch {
    return false;
  }
};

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

/** Stands in for a node in the copies handed to util.isDeepStrictEqual. Tests cannot build one. */
class NodeToken {
  constructor(id) {
    this.id = id;
  }
}

/** node -> token; nodes that `nodeEq` says are equal share a token. */
function tokenizer(nodeEq) {
  const known = new Map();
  return (n) => {
    let t = known.get(n);
    if (t) return t;
    for (const [m, tm] of known) {
      if (nodeEq(m, n)) {
        t = tm;
        break;
      }
    }
    if (!t) t = new NodeToken(known.size);
    known.set(n, t);
    return t;
  };
}

/**
 * A copy of `root` with every node replaced by its token. Arrays and Object-tagged
 * objects are copied with the same prototype and every own property descriptor
 * (holes, symbol keys, extra props, non-enumerables kept; enumerable data values
 * mapped); cycles map to cycles. Everything else is kept as is. Iterative.
 */
function tokenized(root, tokenOf, memo) {
  const todo = [];
  const map = (x) => {
    if (isDomNode(x)) return tokenOf(x);
    if (!walkable(x)) return x;
    let c = memo.get(x);
    if (!c) {
      c = Array.isArray(x) ? new Array(x.length) : {};
      Object.setPrototypeOf(c, Object.getPrototypeOf(x));
      memo.set(x, c);
      todo.push(x);
    }
    return c;
  };
  const out = map(root);
  while (todo.length) {
    const src = todo.pop();
    const dst = memo.get(src);
    const ds = Object.getOwnPropertyDescriptors(src);
    for (const k of Reflect.ownKeys(ds)) {
      if (k === 'length' && Array.isArray(src)) continue;
      const d = ds[k];
      if (d.enumerable && 'value' in d) d.value = map(d.value);
      Object.defineProperty(dst, k, d);
    }
  }
  return out;
}

/**
 * Deep equality decided by util.isDeepStrictEqual (node's own algorithm), with
 * nodes compared by `nodeEq` (identity by default) through tokens.
 */
export function deepSame(a, b, nodeEq = identity) {
  const tokenOf = tokenizer(nodeEq);
  const memo = new Map();
  return isDeepStrictEqual(tokenized(a, tokenOf, memo), tokenized(b, tokenOf, memo));
}

function fail(message, want, actual, expected) {
  const detail = `${want}: expected ${describeNode(expected)}, got ${describeNode(actual)}`;
  if (message instanceof Error) throw message;
  strict.fail(message ? `${message}: ${detail}` : detail);
}

function guarded(name, base, negate, deep) {
  return function nodeSafe(...args) {
    const [actual, expected, message] = args;
    if (args.length < 2) return base(...args);
    if (Object.is(actual, expected) !== negate) {
      // equal / notEqual: node passes. deep*(x, x): node short-circuits on identity and passes.
      if (!deep || !negate) return base(...args);
    }
    // From here node would compare (deep) or fail (shallow): only now look for a node.
    if (!safeHolds(actual) && !safeHolds(expected)) return base(...args);
    if (!deep) return fail(message, negate ? `${name}, same node` : `${name}, different node`, actual, expected);
    let same;
    let alike;
    try {
      same = deepSame(actual, expected);
      alike = negate && !same && deepSame(actual, expected, lookAlike);
    } catch {
      return base(...args);
    }
    if (!negate) {
      if (!same) fail(message, `${name}, different node`, actual, expected);
      return;
    }
    if (same) fail(message, `${name}, same node`, actual, expected);
    if (alike) fail(message, `${name}, look-alike nodes`, actual, expected);
  };
}

/** Callable like assert(value, message): node's strict.ok, arguments forwarded as given. */
function assert(...args) {
  return strict.ok(...args);
}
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
