// "Signed in as <email>", once, after a one-time link sign-in (lib/auth/signed-in-note.ts).
//
// The REAL SignedInNote and cookie helper are transpiled and mounted under happy-dom; only the
// sign-out clean-up is a stand-in that records its call, and fetch answers like /api/auth/me.
// POST /api/auth/confirm setting the cookie is pinned in test/auth-confirm.test.mjs; the root
// layout mount in test/web-analytics.test.mjs.

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import React from 'react';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({
  name: 'signed-in-note',
  entries: ['components/SignedInNote.tsx'],
  overrides: {
    'lib/forget-local-state.ts': 'export const forgetLocalUserState = () => { globalThis.__forgot.calls += 1; };',
  },
});
const { default: SignedInNote } = await import(graph.url('components/SignedInNote.tsx'));
const { hasSignedInNote, SIGNED_IN_NOTE_COOKIE } = await import(graph.url('lib/auth/signed-in-note.ts'));

globalThis.__forgot = { calls: 0 };
const ME = { id: 'u1', email: 'ana@example.com' };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Mount the note with `cookie` in the jar and fetch answering `answer`. */
async function mountNote({ cookie, answer = () => json(200, ME) }, more) {
  const fetches = [];
  return withDom(async (dom) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (...a) => { fetches.push(a); return answer(); };
    try {
      if (cookie) dom.document.cookie = cookie;
      await dom.mount(React.createElement(SignedInNote));
      for (let i = 0; i < 3; i++) await dom.act(settle);
      const note = dom.find('[data-testid="signed-in-note"]');
      const out = { fetches, text: note?.textContent ?? null, role: note?.getAttribute('role') ?? null, jar: dom.document.cookie };
      if (more) await more(dom, out);
      return out;
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

test('after a one-time link: "Signed in as <email>" from the session, and the cookie is cleared', async () => {
  const out = await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` });
  assert.equal(out.text, 'Signed in as ana@example.com.Not you? Sign out×');
  assert.equal(out.role, 'status');
  assert.equal(out.fetches.length, 1);
  assert.equal(out.fetches[0][0], '/api/auth/me');
  assert.equal(out.fetches[0][1].cache, 'no-store');
  assert.ok(!hasSignedInNote(out.jar), `cookie still there: ${out.jar}`);
});

test('"Not you? Sign out" is the same-origin sign-out form and clears this browser first', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom) => {
    const form = dom.find('[data-testid="signed-in-note"] form');
    assert.equal(form.getAttribute('method'), 'post');
    assert.equal(form.getAttribute('action'), '/api/auth/signout');
    assert.equal(form.querySelector('button[type="submit"]').textContent, 'Not you? Sign out');
    globalThis.__forgot.calls = 0;
    form.addEventListener('submit', (e) => e.preventDefault());
    await dom.act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.equal(globalThis.__forgot.calls, 1);
  });
});

test('dismiss hides the note', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom) => {
    await dom.act(async () => { dom.find('button[aria-label="Dismiss"]').click(); });
    assert.equal(dom.find('[data-testid="signed-in-note"]'), null);
  });
});

test('no cookie (password, Google, sign-up or reset sign-in, or a later page): nothing shown, nothing asked', async () => {
  for (const cookie of [null, 'other=1; path=/', `${SIGNED_IN_NOTE_COOKIE}=0; path=/`, `x${SIGNED_IN_NOTE_COOKIE}=1; path=/`]) {
    const out = await mountNote({ cookie });
    assert.equal(out.text, null, String(cookie));
    assert.equal(out.fetches.length, 0, String(cookie));
  }
});

test('shown once: a second page load after the first sees no cookie and shows nothing', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom, first) => {
    assert.ok(first.text);
    await dom.unmountAll();
    await dom.mount(React.createElement(SignedInNote));
    for (let i = 0; i < 3; i++) await dom.act(settle);
    assert.equal(dom.find('[data-testid="signed-in-note"]'), null);
    assert.equal(first.fetches.length, 1);
  });
});

test('no session, a failing lookup or no email: nothing shown, and the cookie is still cleared', async () => {
  for (const answer of [() => json(401, { error: 'unauthenticated' }), () => json(500, {}), () => { throw new Error('down'); }, () => json(401, ME), () => json(200, { id: 'u1' }), () => json(200, { id: 'u1', email: '' }), () => json(200, { id: 'u1', email: 42 })]) {
    const out = await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/`, answer });
    assert.equal(out.text, null);
    assert.ok(!hasSignedInNote(out.jar));
  }
});

test('a page where cookies cannot be read: nothing shown, no crash', async () => {
  const fetches = [];
  await withDom(async (dom) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (...a) => { fetches.push(a); return json(200, ME); };
    try {
      Object.defineProperty(dom.document, 'cookie', { configurable: true, get() { throw new Error('blocked'); } });
      await dom.mount(React.createElement(SignedInNote));
      for (let i = 0; i < 3; i++) await dom.act(settle);
      assert.equal(dom.find('[data-testid="signed-in-note"]'), null);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  assert.equal(fetches.length, 0);
});

test('hasSignedInNote reads only its own cookie set to 1', () => {
  assert.equal(hasSignedInNote(''), false);
  assert.equal(hasSignedInNote(`${SIGNED_IN_NOTE_COOKIE}=1`), true);
  assert.equal(hasSignedInNote(`a=b; ${SIGNED_IN_NOTE_COOKIE}=1; c=d`), true);
  assert.equal(hasSignedInNote(`a=b;${SIGNED_IN_NOTE_COOKIE}=1`), true);
  assert.equal(hasSignedInNote(`${SIGNED_IN_NOTE_COOKIE}=10`), false);
  assert.equal(hasSignedInNote(`my-${SIGNED_IN_NOTE_COOKIE}=1`), false);
});

test('"Not you? Sign out" sends its origin from any page, a shared set (no-referrer) included', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom, out) => {
    const form = dom.find('[data-testid="signed-in-note"] form');
    const submit = new dom.window.Event('submit', { bubbles: true, cancelable: true });
    await dom.act(async () => { form.dispatchEvent(submit); await settle(); });
    assert.equal(submit.defaultPrevented, true, 'a form POST from /s/ carries Origin: null');
    const [url, init] = out.fetches.at(-1);
    assert.equal(url, '/api/auth/signout');
    assert.equal(init.method, 'POST');
    assert.equal(init.referrerPolicy, 'strict-origin');
  });
});

test('the note is centred on the full width and a long email wraps', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom) => {
    const note = dom.find('[data-testid="signed-in-note"]');
    assert.equal(note.style.width, 'fit-content');
    assert.equal(note.style.transform, '', 'left:50% halves the width the note can use on a phone');
    assert.equal(note.querySelector('span').style.overflowWrap, 'anywhere');
  });
});

test('sign out waits for the answer and then goes home, also when the request fails', async () => {
  for (const outcome of ['answered', 'failed']) {
    let calls = 0;
    let finish;
    const pending = () => new Promise((resolve, reject) => {
      finish = () => (outcome === 'failed' ? reject(new TypeError('offline')) : resolve(new Response(null, { status: 200 })));
    });
    const answer = () => (calls++ === 0 ? json(200, ME) : pending());
    await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/`, answer }, async (dom) => {
      const went = [];
      const realAssign = dom.window.location.assign;
      dom.window.location.assign = (to) => { went.push(to); };
      try {
        const form = dom.find('[data-testid="signed-in-note"] form');
        await dom.act(async () => {
          form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
          await settle();
        });
        assert.deepEqual(went, [], `${outcome}: leaving before the answer can cancel the sign-out request`);
        await dom.act(async () => { finish(); await settle(); });
        assert.deepEqual(went, ['/'], outcome);
      } finally {
        dom.window.location.assign = realAssign;
      }
    });
  }
});

test('the note spans both edges and centres itself with auto margins', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom) => {
    const { style } = dom.find('[data-testid="signed-in-note"]');
    assert.equal(style.left, '0px');
    assert.equal(style.right, '0px');
    assert.equal(style.marginLeft, 'auto');
    assert.equal(style.marginRight, 'auto');
  });
});

test('"Not you? Sign out" goes home once the route has answered, and also when it cannot be reached', async () => {
  for (const reply of [() => json(200, {}), () => { throw new Error('down'); }]) {
    let answer = () => json(200, ME);
    await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/`, answer: () => answer() }, async (dom) => {
      const went = [];
      Object.defineProperty(window.location, 'assign', { configurable: true, value: (to) => went.push(to) });
      let release;
      const held = new Promise((r) => { release = r; });
      answer = () => held.then(reply);
      const form = dom.find('[data-testid="signed-in-note"] form');
      await dom.act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await settle(); });
      assert.deepEqual(went, [], 'leaving before the answer can cancel the sign-out');
      await dom.act(async () => { release(); await settle(); await settle(); });
      assert.deepEqual(went, ['/']);
    });
  }
});

test('the note spans both edges with auto side margins, which is what centres it', async () => {
  await mountNote({ cookie: `${SIGNED_IN_NOTE_COOKIE}=1; path=/` }, async (dom) => {
    const { left, right, marginLeft, marginRight } = dom.find('[data-testid="signed-in-note"]').style;
    assert.deepEqual([parseFloat(left), parseFloat(right), marginLeft, marginRight], [0, 0, 'auto', 'auto']);
  });
});
