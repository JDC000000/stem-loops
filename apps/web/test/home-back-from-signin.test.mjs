// Issue #771: a signed-out visitor submits a YouTube link, the browser goes to /login, and Back
// restores the static home page from the back/forward cache with its JS state intact (still busy
// on "Opening sign-in…"). The form must recover on a PERSISTED `pageshow`, and only then, and only
// from that left-for-sign-in state. Mounts the real ToolForm in happy-dom (same module graph and
// shape as section 3 of a4-home-link.test.mjs). Not verified in a real browser.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { PENDING_LINK_KEY } from '../src/lib/pending-link.ts';

const LINK = 'https://youtu.be/dQw4w9WgXcQ';
const CANON = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const LIVE = 'Your link is back in the box.';

const GRAPH = buildModuleGraph({
  name: 'home-back-toolform',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ctaText = (dom) => dom.find('#cta')?.textContent ?? '';
const liveText = (dom) => dom.find('#picked-live')?.textContent ?? '';
const boxValue = (dom) => dom.find('#source')?.value;

/**
 * Mount the real form. `inject: false` passes NO deps, so the production default seam
 * (window.localStorage, window.location.assign) is what runs; navigation is recorded by
 * replacing `location.assign` on the test window.
 */
async function withForm(body, { cookie = false, inject = true, jobs = null } = {}) {
  return withDom(async (dom) => {
    const w = dom.window;
    if (cookie) w.document.cookie = 'sb-test-auth-token=x';
    const calls = { assigns: [], posts: [], adds: [], removes: [] };
    const realAdd = w.addEventListener.bind(w);
    const realRemove = w.removeEventListener.bind(w);
    w.addEventListener = (t, ...r) => { calls.adds.push(t); return realAdd(t, ...r); };
    w.removeEventListener = (t, ...r) => { calls.removes.push(t); return realRemove(t, ...r); };
    const props = {};
    if (inject) {
      props.deps = {
        fetch: async (u, init = {}) => {
          if (u === '/api/auth/me') return new w.Response('{}', { status: 200 });
          if (u === '/api/jobs' && init.method === 'POST') {
            calls.posts.push(JSON.parse(init.body));
            return jobs ? jobs() : new w.Response('{}', { status: 500 });
          }
          throw new Error(`unexpected fetch ${u}`);
        },
        assign: (u) => calls.assigns.push(u),
        storage: () => w.localStorage,
        locks: () => null,
      };
    } else {
      Object.defineProperty(w.location, 'assign', { configurable: true, value: (u) => calls.assigns.push(u) });
    }
    await dom.mount(React.createElement(ToolForm, props));
    await dom.act(async () => { await sleep(10); });
    return body(dom, calls);
  });
}

const submit = async (dom, value) => {
  if (value !== undefined) {
    const input = dom.find('#source');
    const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
    await dom.act(async () => {
      set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }
  await dom.act(async () => { dom.find('#tool').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await dom.act(async () => { await sleep(10); });
};

const pageshow = async (dom, persisted) => {
  const e = new dom.window.Event('pageshow');
  Object.defineProperty(e, 'persisted', { value: persisted });
  await dom.act(async () => { dom.window.dispatchEvent(e); });
};

const stored = (dom) => dom.window.localStorage.getItem(PENDING_LINK_KEY);

async function submitSignedOut(dom, calls) {
  await submit(dom, LINK);
  assert.equal(calls.assigns.length, 1, 'sent to sign-in');
  assert.match(calls.assigns[0], /^\/login\?return_to=/);
  assert.equal(ctaText(dom).trim(), 'Opening sign-in…');
  assert.ok(stored(dom), 'the link is saved for the round trip');
}

for (const inject of [true, false]) {
  const seam = inject ? 'injected deps' : 'production default deps (no storage injected)';

  test(`Back from sign-in (persisted pageshow) frees the form, link kept, saved link taken out, second submit works [${seam}]`, async () => {
    await withForm(async (dom, calls) => {
      await submitSignedOut(dom, calls);
      await pageshow(dom, true);
      assert.equal(ctaText(dom).trim(), 'Separate and play');
      assert.equal(boxValue(dom), CANON, 'the link is still in the box');
      assert.equal(stored(dom), null, 'the saved link cannot start later for whoever signs in next');
      assert.equal(liveText(dom), LIVE);
      assert.equal(dom.find('#cta').disabled, false);
      // A second submit works end to end.
      await submit(dom);
      assert.equal(calls.assigns.length, 2, 'second submit went to sign-in again');
      assert.equal(ctaText(dom).trim(), 'Opening sign-in…');
      assert.ok(stored(dom), 'saved again for the second trip');
      assert.equal(calls.posts.length, 0, 'never a POST /api/jobs');
    }, { inject });
  });
}

test('a non-persisted pageshow after the same submit changes nothing', async () => {
  await withForm(async (dom, calls) => {
    await submitSignedOut(dom, calls);
    const before = stored(dom);
    await pageshow(dom, false);
    assert.equal(ctaText(dom).trim(), 'Opening sign-in…');
    assert.equal(stored(dom), before);
    assert.equal(liveText(dom), '');
    assert.equal(calls.assigns.length, 1);
    // And it did not disarm the real restore: a persisted one afterwards still recovers.
    await pageshow(dom, true);
    assert.equal(ctaText(dom).trim(), 'Separate and play');
    assert.equal(calls.posts.length, 0);
  });
});

test('a persisted pageshow only recovers once: a later one cannot reset a new in-flight state', async () => {
  await withForm(async (dom, calls) => {
    await submitSignedOut(dom, calls);
    await pageshow(dom, true);
    await submit(dom); // busy again, left for sign-in again
    await pageshow(dom, true);
    assert.equal(ctaText(dom).trim(), 'Separate and play');
    // Now an unrelated persisted pageshow with nothing left for sign-in: stays as it is.
    await dom.act(async () => { dom.window.localStorage.setItem(PENDING_LINK_KEY, 'sentinel'); });
    await pageshow(dom, true);
    assert.equal(stored(dom), 'sentinel', 'the ref was cleared: a repeat does not take storage again');
    assert.equal(liveText(dom), LIVE);
  });
});

test('a persisted pageshow during a signed-in job start in flight does NOT reset the phase or touch storage', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  await withForm(async (dom, calls) => {
    await submit(dom, LINK);
    assert.equal(calls.posts.length, 1, 'the start is in flight');
    assert.equal(ctaText(dom).trim(), 'Starting…');
    await dom.act(async () => { dom.window.localStorage.setItem(PENDING_LINK_KEY, 'sentinel'); });
    await pageshow(dom, true);
    assert.equal(ctaText(dom).trim(), 'Starting…', 'phase not reset');
    assert.equal(stored(dom), 'sentinel', 'storage not touched');
    assert.equal(liveText(dom), '');
    release();
    await dom.act(async () => { await sleep(10); });
    assert.deepEqual(calls.assigns, ['/jobs/11111111-1111-4111-8111-111111111111'], 'the start still completed');
  }, {
    cookie: true,
    jobs: async () => {
      await gate;
      return new globalThis.Response(JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', status: 'queued' }), { status: 201 });
    },
  });
});

test('a persisted pageshow on an idle form changes nothing: no live message, storage untouched', async () => {
  await withForm(async (dom) => {
    await dom.act(async () => { dom.window.localStorage.setItem(PENDING_LINK_KEY, 'sentinel'); });
    await pageshow(dom, true);
    assert.equal(ctaText(dom).trim(), 'Separate and play');
    assert.equal(liveText(dom), '');
    assert.equal(stored(dom), 'sentinel');
    assert.equal(boxValue(dom), '');
  });
});

test('persisted pageshow with nothing in storage keeps the box as it is and still frees the form', async () => {
  await withForm(async (dom, calls) => {
    await submitSignedOut(dom, calls);
    dom.window.localStorage.removeItem(PENDING_LINK_KEY);
    await pageshow(dom, true);
    assert.equal(ctaText(dom).trim(), 'Separate and play');
    assert.equal(boxValue(dom), LINK, 'box untouched (as typed) when no link came back');
    assert.equal(liveText(dom), LIVE);
  });
});

test('the pageshow listener is added on mount and removed on unmount', async () => {
  await withForm(async (dom, calls) => {
    assert.equal(calls.adds.filter((t) => t === 'pageshow').length, 1);
    await submitSignedOut(dom, calls);
    await dom.unmountAll();
    assert.equal(calls.removes.filter((t) => t === 'pageshow').length, 1, 'removed on unmount');
    // Behavioural: a late persisted pageshow after unmount must not reach the old handler.
    await pageshow(dom, true);
    assert.ok(stored(dom), 'a removed listener cannot take the saved link');
  });
});
