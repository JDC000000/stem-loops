// J16: buying a plan and leaving it, on a second web server that has checkout switched on
// (stack.sh shop) and talks to a local stand-in for Stripe (stack/mock_payments.py). No real
// payment service is reached and no money moves.
//
//   signed in on Free -> /pricing -> Get Pro -> the checkout page -> Back: the button works again
//   -> Get Pro -> Pay -> /success -> the account says Pro with Pro's songs -> /pricing says Current
//   plan -> Manage subscription -> Cancel plan -> still Pro until the paid month ends -> the month
//   ends -> Free again. A second person's payment message signed with another key changes nothing.
import { Journey, mintUser, newContext, sleep, sql, stack } from './lib.mjs';

export const id = 'j16-buy-and-cancel';

const oneLine = async (page) => (await page.locator('main').innerText()).replace(/\s+/g, ' ');
const pay = () => JSON.parse(stack('pay'));
const planInDb = (user) => sql(`SELECT coalesce((SELECT plan_code FROM public.entitlements WHERE user_id='${user.user_id}'), 'none')`);

/** The account page, once it says this plan (the payment message can land a moment after the page). */
async function accountSays(page, plan) {
  let t = '';
  for (let i = 0; i < 10; i += 1) {
    await page.goto('/account');
    t = await oneLine(page);
    if (new RegExp(`Plan ${plan}\\b`).test(t)) return { ok: true, t };
    await sleep(500);
  }
  return { ok: false, t };
}

async function openCheckout(page) {
  await page.goto('/pricing');
  await page.getByRole('button', { name: 'Get Pro' }).click();
  await page.waitForURL(/\/pay\/cs_test_/, { timeout: 20_000 });
}

export default async function run() {
  const j = new Journey(id, 'Buy Pro, use it, cancel it, back to Free');
  const shop = stack('shop').trim().split('\n').at(-1);
  const buyer = mintUser('j16');
  const other = mintUser('j16-other');
  const { ctx, log } = await newContext({ user: buyer, baseURL: shop });
  const page = await ctx.newPage();
  try {
    const before = await accountSays(page, 'Free');
    j.check('starts on Free with 5 songs a month', before.ok && /of 5 monthly songs/.test(before.t), before.t.slice(0, 160));

    await openCheckout(page);
    j.check('Get Pro opens the checkout page', true, page.url());
    await page.goBack();
    const again = page.getByRole('button', { name: 'Get Pro' });
    await again.waitFor({ timeout: 15_000 });
    j.check('Back from checkout: nothing was bought and Get Pro can be pressed', (await again.isEnabled()) && planInDb(buyer) === 'free', planInDb(buyer));
    await openCheckout(page);
    await j.shot(page, 'checkout');
    await page.getByRole('button', { name: 'Pay' }).click();
    await page.waitForURL(/\/success/, { timeout: 30_000 });
    const thanks = await oneLine(page);
    await j.shot(page, 'success');
    j.check('after paying: back on the site with a thank you for the plan', page.url().startsWith(shop) && /Thank you/.test(thanks) && /Your plan is active once the payment is confirmed/.test(thanks), thanks);
    j.check('a plan buyer is not told about credits', !/credits/i.test(thanks), thanks);

    const sent = pay().webhooks.filter((w) => w.user_id === buyer.user_id);
    j.check('the payment messages were accepted', sent.length > 0 && sent.every((w) => w.status === 200), sent);
    const pro = await accountSays(page, 'Pro');
    await j.shot(page, 'account-pro');
    j.check('the account says Pro, with Pro\'s 50 songs a month', pro.ok && /of 50 monthly songs/.test(pro.t), pro.t.slice(0, 200));
    await page.goto('/pricing');
    const card = page.locator('section[aria-label="Pro"]');
    j.check('the Pro card on Pricing no longer sells it', (await card.getByRole('button', { name: 'Get Pro' }).count()) === 0, (await card.innerText()).replace(/\s+/g, ' ').slice(-60));
    const twice = await page.evaluate(async () => {
      const r = await fetch('/api/billing/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plan_code: 'pro' }) });
      return { status: r.status, code: (await r.json()).code };
    });
    j.check('a second plan checkout is refused while one is active', twice.status === 409 && twice.code === 'PLAN_ALREADY_ACTIVE', twice);

    await page.goto('/account');
    await page.getByRole('button', { name: 'Manage subscription' }).click();
    await page.waitForURL(/\/portal\//, { timeout: 20_000 });
    await page.getByRole('button', { name: 'Cancel plan' }).click();
    await page.waitForURL(/\/account$/, { timeout: 20_000 });
    j.check('cancelling keeps Pro for the month that was paid for', (await accountSays(page, 'Pro')).ok, planInDb(buyer));
    const ending = page.getByTestId('plan-ends');
    j.check('and the account says when it ends, not when it resets', await ending.filter({ hasText: /won’t renew\. It ends on / }).waitFor({ timeout: 10_000 }).then(() => true, () => false)
      && !/resets/.test(await page.getByTestId('usage-line').innerText()), await ending.innerText().catch(() => 'nothing'));
    j.check('and the cancellation is recorded', sql(`SELECT cancel_at_period_end FROM public.subscriptions WHERE user_id='${buyer.user_id}' AND status='active'`) === 't');
    stack('pay', JSON.stringify({ end_period: buyer.user_id }));
    const free = await accountSays(page, 'Free');
    await j.shot(page, 'account-free-again');
    j.check('when the paid month ends the account is on Free again', free.ok && /of 5 monthly songs/.test(free.t), free.t.slice(0, 200));
    await page.goto('/pricing');
    j.check('and Pro can be bought again', await page.getByRole('button', { name: 'Get Pro' }).isEnabled());

    // A payment message only counts with the shop's own signature.
    stack('pay', JSON.stringify({ webhook_secret: 'whsec_not_the_shops' }));
    const b = await newContext({ user: other, baseURL: shop });
    const page2 = await b.ctx.newPage();
    await openCheckout(page2);
    await page2.getByRole('button', { name: 'Pay' }).click();
    await page2.waitForURL(/\/success/, { timeout: 30_000 });
    const refused = pay().webhooks.filter((w) => w.user_id === other.user_id);
    j.check('a payment message with another signature is refused and gives no plan', refused.length > 0 && refused.every((w) => w.status === 400) && planInDb(other) === 'free', { refused, plan: planInDb(other) });
    await b.ctx.close();
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
    await j.shot(page, 'abort');
  } finally {
    stack('pay', '{"webhook_secret": null}');
    stack('stopshop');
    await ctx.close();
  }
  return j.result(log);
}
