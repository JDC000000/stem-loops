// The plan button and the credit-pack checkout show the server's own sentence when a checkout is
// refused for too many attempts (429 RATE_LIMITED), and keep the general sentence for the rest.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY = 'site-key';
globalThis.__captcha = { resets: 0 };
const graph = buildModuleGraph({
  name: 'billing-button-rate-limit',
  entries: ['components/BillingButton.tsx'],
  packages: {
    '@hcaptcha/react-hcaptcha': `import React from 'react';
      export default class HCaptcha extends React.Component {
        resetCaptcha() { globalThis.__captcha.resets += 1; }
        render() { return React.createElement('button', { id: 'captcha', onClick: () => this.props.onVerify('token') }); }
      }`,
  },
});
const { default: BillingButton, CreditPackCheckout, PackBuyButton } = await import(graph.url('components/BillingButton.tsx'));
const React = (await import('react')).default;
const SENTENCE = 'You’ve opened checkout many times today. Please try again tomorrow.';
const LIMITED = [429, { error: SENTENCE, code: 'RATE_LIMITED' }];

async function answer([status, body], element, taps) {
  return withDom(async (dom) => {
    globalThis.__captcha.resets = 0;
    const real = globalThis.fetch;
    globalThis.fetch = async () => new Response(body && JSON.stringify(body), { status });
    try {
      await dom.mount(element);
      for (const sel of taps) await dom.act(async () => { document.querySelector(sel).click(); await new Promise((r) => setTimeout(r, 5)); });
      return { text: document.querySelector('[role=alert]')?.textContent, resets: globalThis.__captcha.resets };
    } finally { globalThis.fetch = real; }
  });
}
const plan = React.createElement(BillingButton, { label: 'Get Pro', endpoint: '/api/billing/checkout', body: { plan_code: 'pro' }, returnTo: '/pricing' });
const pack = React.createElement(CreditPackCheckout, { returnTo: '/pricing' }, React.createElement(PackBuyButton, { packCode: 'credits_20', label: 'Buy' }));

test('plan button: the limit sentence on 429, the general one otherwise', async () => {
  assert.equal((await answer(LIMITED, plan, ['button'])).text, SENTENCE);
  assert.equal((await answer([409, { error: 'Finish there.', code: 'CHECKOUT_SUPERSEDED' }], plan, ['button'])).text, 'Finish there.');
  for (const other of [[502, { error: 'x', code: 'CHECKOUT_FAILED' }], [429, null]]) {
    assert.match((await answer(other, plan, ['button'])).text, /^Billing is temporarily unavailable/);
  }
});

test('credit packs: the limit sentence on 429, with a fresh captcha', async () => {
  const r = await answer(LIMITED, pack, ['button', '#captcha']);
  assert.equal(r.text, SENTENCE);
  assert.equal(r.resets, 1);
});
