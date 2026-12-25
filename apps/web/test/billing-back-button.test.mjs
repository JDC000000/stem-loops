// Back from Stripe (or the billing portal) to a page the browser kept whole (bfcache, usual on
// iPhone Safari): the button left at "Redirecting…" must be live again. The REAL BillingButton.tsx
// in happy-dom, with a restored `pageshow`; a real restore needs a real Safari.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY = 'test-site-key';
const graph = buildModuleGraph({
  name: 'billing-back-button',
  entries: ['components/BillingButton.tsx'],
  packages: {
    '@hcaptcha/react-hcaptcha': `import React from 'react';
      export default React.forwardRef(function HCaptcha(props, ref) {
        React.useImperativeHandle(ref, () => ({ resetCaptcha: () => { globalThis.__captcha.resets += 1; } }));
        globalThis.__captcha.verify = props.onVerify;
        return null;
      });`,
  },
});
const React = (await import('react')).default;
const { default: BillingButton, CreditPackCheckout, PackBuyButton } = await import(graph.url('components/BillingButton.tsx'));
const h = React.createElement;

/** Mounts `el` with a checkout that answers; `went` collects where the page was sent. */
async function drive(el, body) {
  globalThis.__captcha = { resets: 0, verify: null };
  await withDom(async (dom) => {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push([url, JSON.parse(init.body)]);
      return { ok: true, status: 200, json: async () => ({ checkout_url: '#stripe', portal_url: '#stripe' }) };
    };
    try {
      await dom.mount(el);
      const pageshow = (persisted) => dom.act(() => {
        const e = new dom.window.Event('pageshow');
        Object.defineProperty(e, 'persisted', { value: persisted });
        dom.window.dispatchEvent(e);
      });
      await body({ dom, calls, pageshow });
    } finally {
      globalThis.fetch = real;
      await dom.unmountAll();
    }
  });
  delete globalThis.__captcha;
}

for (const [label, endpoint] of [['Get Pro', '/api/billing/checkout'], ['Manage subscription', '/api/billing/portal']]) {
  test(`${label}: a page restored by Back has a live button again, and it works`, async () => {
    await drive(h(BillingButton, { label, endpoint, returnTo: '/pricing' }), async ({ dom, calls, pageshow }) => {
      const btn = dom.find('button');
      await dom.act(() => btn.click());
      await dom.act();
      assert.deepEqual([btn.textContent, btn.disabled], ['Redirecting…', true], 'on its way to Stripe');
      await pageshow(false);
      assert.equal(btn.disabled, true, 'an ordinary pageshow is not a return');
      await pageshow(true);
      assert.deepEqual([btn.textContent, btn.disabled], [label, false], 'live again after Back');
      await dom.act(() => btn.click());
      await dom.act();
      assert.equal(calls.length, 2, 'and a second press asks again');
    });
  });
}

test('credit packs: Back gives live buttons and a fresh bot check (its token was spent)', async () => {
  const tree = h(CreditPackCheckout, { returnTo: '/pricing' }, h(PackBuyButton, { packCode: 'p10', label: 'Buy Credits' }));
  await drive(tree, async ({ dom, calls, pageshow }) => {
    const buy = dom.find('button');
    await dom.act(() => buy.click());
    await pageshow(true);
    assert.equal(globalThis.__captcha.resets, 0, 'a check not yet used is left alone');
    await dom.act(() => globalThis.__captcha.verify('t1'));
    await dom.act();
    assert.equal(buy.disabled, true, 'on its way to Stripe');
    await pageshow(true);
    assert.equal(buy.disabled, false, 'live again after Back');
    assert.equal(globalThis.__captcha.resets, 1, 'the spent check is reset');
    await dom.act(() => globalThis.__captcha.verify('t2'));
    await dom.act();
    assert.deepEqual(calls.map(([, b]) => b.hcaptcha_token), ['t1', 't2']);
  });
});
