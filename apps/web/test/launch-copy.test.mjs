// Paid-launch copy (gate row 11; Jon's D1, D3 and D6 of 2026-12-07, LEDGER-26A row 122).
//
// D1: BILLING_ENFORCED is on at launch, so a signed-in Free upload needs a credit and the Free
//     monthly allowance covers song links only. /terms and /pricing say so while the flag is on,
//     and fall back to the old sentences when it is off (a rollback deletes it, gate section 7).
// D3: live prices are tax-inclusive. /terms and /pricing say prices include tax.
// D6: the Free monthly quota goes back to 5 on 2027-01-31. /terms names the day with no figure;
//     /pricing shows a dated notice only while the Free row is above 5 and the day has not ended.
// Also #476 (JobView's client fallback no longer picks a checkout posture) and #453 item 3
// (TRIAL_EXHAUSTED no longer offers a credit pack, which never funds a link).
//
// Asserted on RENDERED output where a page is involved (test/helpers/render-*.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { renderPage } from './helpers/render-landing-page.mjs';
import { assertSays } from './legal-copy-shared.mjs';
import { renderPricingPage } from './helpers/render-pricing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const load = (p) => import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(read(p), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText).toString('base64'));

const pc = await load('src/lib/pricing-copy.ts');
const copy = await load('src/lib/error-copy.ts');
const TERMS = 'app/(landing)/terms/page.tsx';

const USER = { user_id: '22222222-2222-2222-2222-222222222222', email: 'u@x.co' };
const PACKS = [
  { pack_code: 'credits_20', credits: 20, price_cad_cents: 500, display_name: '20 credits' },
  { pack_code: 'credits_60', credits: 60, price_cad_cents: 1200, display_name: '60 credits' },
  { pack_code: 'credits_180', credits: 180, price_cad_cents: 3000, display_name: '180 credits' },
];
const plans = (freeQuota) => [
  { code: 'free', display_name: 'Free', price_cad_cents: 0, monthly_job_quota: freeQuota, services: ['youtube'], export_stems: false, export_wav24: false },
  { code: 'pro', display_name: 'Pro', price_cad_cents: 499, monthly_job_quota: 50, services: ['youtube'], export_stems: false, export_wav24: false },
  { code: 'studio', display_name: 'Studio', price_cad_cents: 1200, monthly_job_quota: 150, services: ['youtube'], export_stems: true, export_wav24: false },
];
const ENVS = [
  { BILLING_ENFORCED: 'true', BILLING_CHECKOUT_ENABLED: 'true' }, // launch
  { BILLING_ENFORCED: 'true', BILLING_CHECKOUT_ENABLED: undefined },
  { BILLING_ENFORCED: undefined, BILLING_CHECKOUT_ENABLED: 'true' },
  { BILLING_ENFORCED: undefined, BILLING_CHECKOUT_ENABLED: undefined },
];
const decode = (s) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/** Run fn with process.env keys set (undefined = deleted), then restore them. */
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  for (const [k, v] of Object.entries(vars)) set(k, v);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) set(k, v); }
}
/** Run fn with Date.now() fixed. */
async function at(iso, fn) {
  const real = Date.now;
  Date.now = () => Date.parse(iso);
  try { return await fn(); } finally { Date.now = real; }
}

// ── D1: the BILLING_ENFORCED rule is the gate's rule ─────────────────────────────────
test('D1: billingEnforcedNow() is the same rule as entitlements.ts billingEnforced()', () => {
  const ent = read('src/lib/billing/entitlements.ts');
  assert.match(ent, /export const billingEnforced = \(\): boolean => process\.env\.BILLING_ENFORCED === 'true';/,
    'entitlements.ts changed its rule: change billingEnforcedNow() in lib/pricing-copy.ts with it');
  for (const v of [undefined, '', 'TRUE', 'True', '1', 'yes', ' true', 'true ', 'false']) {
    assert.equal(pc.billingEnforcedNow({ BILLING_ENFORCED: v }), false, JSON.stringify(v));
  }
  assert.equal(pc.billingEnforcedNow({ BILLING_ENFORCED: 'true' }), true);
});

// ── /terms, all four switch combinations ─────────────────────────────────────────────
test('terms, D1 on + checkout on (launch): links-only allowance, uploads use credits, prices include tax', async () => {
  const page = await renderPage(TERMS, { env: { BILLING_ENFORCED: 'true', BILLING_CHECKOUT_ENABLED: 'true' } });
  assertSays(assert, page, 'The Free plan costs nothing and covers a monthly number of song links on your account', 'terms');
  assertSays(assert, page, 'On the Free plan, each file you upload while signed in uses one credit (credits do not add song links).', 'terms');
  assertSays(assert, page, 'Paid plans (Pro or Studio) cover more songs, from links and uploads alike.', 'terms');
  assertSays(assert, page, 'Prices are on the same page, in Canadian dollars, and include tax.', 'terms');
  assert.doesNotMatch(page.textSpaced, /monthly number of songs on your account/i);
  assert.doesNotMatch(page.textSpaced, /aren.t on sale/i);
  // #836 / PR #841: signed-out uploads are refused (401 AUTH_REQUIRED), so every job needs an account.
  assertSays(assert, page, 'You need an account to start a song: uploading a file or adding a song link on the home page asks you to sign in first.', 'terms');
});

test('terms, D1 on + checkout off: uploads still use credits, nothing on sale, no beta claim', async () => {
  const page = await renderPage(TERMS, { env: { BILLING_ENFORCED: 'true', BILLING_CHECKOUT_ENABLED: undefined } });
  assertSays(assert, page, 'covers a monthly number of song links on your account', 'terms');
  assertSays(assert, page, 'On the Free plan, each file you upload while signed in uses one credit (credits do not add song links).', 'terms');
  assertSays(assert, page, 'Paid plans (Pro or Studio) and credits aren’t on sale right now.', 'terms');
  assertSays(assert, page, 'and include tax.', 'terms');
});

test('terms, D1 off (rollback) + checkout off: the allowance covers songs, nothing on sale, no beta claim', async () => {
  const page = await renderPage(TERMS, { env: { BILLING_ENFORCED: undefined, BILLING_CHECKOUT_ENABLED: undefined } });
  assertSays(assert, page, 'The Free plan costs nothing and covers a monthly number of songs on your account', 'terms');
  assertSays(assert, page, 'cover more than that, but they aren’t on sale right now.', 'terms');
  assert.doesNotMatch(page.textSpaced, /during the beta/i, 'a rollback after launch must not call it the beta');
  assert.doesNotMatch(page.textSpaced, /uses one credit/i);
  assertSays(assert, page, 'Prices are on the same page, in Canadian dollars, and include tax.', 'terms');
});

test('terms, D1 off + checkout on: paid plan or credits for uploads, prices include tax', async () => {
  const page = await renderPage(TERMS, { env: { BILLING_ENFORCED: 'false', BILLING_CHECKOUT_ENABLED: 'true' } });
  assertSays(assert, page, 'covers a monthly number of songs on your account', 'terms');
  assertSays(assert, page, 'For more than that you need a paid plan (Pro or Studio), or credits for uploaded files (credits do not add song links).', 'terms');
  assertSays(assert, page, 'and include tax.', 'terms');
  assert.doesNotMatch(page.textSpaced, /uses one credit/i);
});

test('terms D6: the return day is named in every switch state, with no figure, and the date is bumped', async () => {
  for (const env of ENVS) {
    const page = await renderPage(TERMS, { env });
    const tag = `terms ${JSON.stringify(env)}`;
    assertSays(assert, page, 'The higher Free limit set for the beta ends on 31 January 2027; from then the Free limit is the standard one shown on the pricing page.', tag);
    // The old D6 default was 2026-12-14; the only 14 December left is the 'Last updated' day (launch moved to it).
    assert.doesNotMatch(page.textSpaced, /2026-12-14|14 December/, 'the old D6 default is gone');
    assert.match(page.html, /data-testid="terms-free-quota-notice"/, tag);
    // Paid launch moved to Mon 2026-12-14 (was Fri 2026-12-11, then Sat 2026-12-12).
    assertSays(assert, page, 'Last updated 23 December 2026', tag);
    assert.doesNotMatch(page.textSpaced, /1[12] December 2026/, tag);
  }
  assert.match(read(`src/${TERMS}`), /back on 2027-01-31/, 'the source note records the D6 day');
  assert.doesNotMatch(read(`src/${TERMS}`), /2026-12-14/);
});

// ── /pricing ─────────────────────────────────────────────────────────────────────────
test('pricing D3: every render says prices are in CAD and include tax', async () => {
  for (const env of ENVS) {
    await withEnv(env, async () => {
      for (const user of [null, USER]) {
        // Live plans, and the degraded fallback catalogs (Postgres down: plans and/or packs empty).
        for (const [p, k] of [[plans(5), PACKS], [[], PACKS], [plans(5), []], [[], []]]) {
          const html = decode(await renderPricingPage({ user, plans: p, packs: k }));
          const tag = `${JSON.stringify(env)} user=${!!user} plans=${p.length} packs=${k.length}`;
          if (!p.length || !k.length) assert.match(html, /live plan data is temporarily unavailable/, `degraded not reached: ${tag}`);
          assert.match(html, /data-testid="prices-include-tax">All prices are in Canadian dollars and include tax\.</, tag);
        }
      }
    });
  }
});

test('pricing D1: the Free card says links-only + uploads use credits only while BILLING_ENFORCED is on', async () => {
  const freeCard = (html) => html.match(/<section[^>]*aria-label="Free"[\s\S]*?<\/section>/)?.[0] ?? '';
  const otherCards = (html) => html.replace(/<section[^>]*aria-label="Free"[\s\S]*?<\/section>/, '');
  // The money claim itself, by literal (not the constant against itself).
  assert.equal(pc.FREE_ENFORCED_BULLET, 'Monthly songs are song links; each file you upload uses 1 credit');
  // Rendered: the bullet follows BILLING_ENFORCED alone, whatever checkout says, signed in or out.
  for (const env of ENVS) {
    await withEnv(env, async () => {
      for (const user of [null, USER]) {
        const html = decode(await renderPricingPage({ user, plans: plans(5), packs: PACKS }));
        const tag = `${JSON.stringify(env)} user=${!!user}`;
        if (env.BILLING_ENFORCED === 'true') {
          assert.ok(freeCard(html).includes('<li>Monthly songs are song links; each file you upload uses 1 credit</li>'), `Free card lacks the D1 bullet: ${tag}`);
        } else {
          assert.ok(!html.includes('uses 1 credit'), `bullet shown with D1 off: ${tag}`);
        }
        assert.ok(!otherCards(html).includes('uses 1 credit'), `the D1 bullet leaked onto a paid card: ${tag}`);
      }
    });
  }
  await withEnv({ BILLING_ENFORCED: 'true', BILLING_CHECKOUT_ENABLED: 'true' }, async () => {
    const html = decode(await renderPricingPage({ user: USER, plans: plans(5), packs: PACKS }));
    assert.ok(freeCard(html).includes(`<li>${pc.FREE_ENFORCED_BULLET}</li>`), 'Free card lacks the D1 bullet');
    assert.ok(!otherCards(html).includes(pc.FREE_ENFORCED_BULLET), 'the D1 bullet leaked onto a paid card');
  });
  for (const v of [undefined, 'TRUE', '1']) {
    await withEnv({ BILLING_ENFORCED: v, BILLING_CHECKOUT_ENABLED: 'true' }, async () => {
      const html = decode(await renderPricingPage({ user: USER, plans: plans(5), packs: PACKS }));
      assert.ok(!html.includes(pc.FREE_ENFORCED_BULLET), `bullet shown with BILLING_ENFORCED=${JSON.stringify(v)}`);
    });
  }
  // The pure function: Free only, flag only, appended after the link bullet.
  const free = plans(5)[0];
  assert.deepEqual(pc.features(free, true), ['Link import: YouTube', pc.FREE_ENFORCED_BULLET, 'Loop download — 24-bit WAV', pc.RETENTION_BULLET.free]);
  assert.deepEqual(pc.features(free), ['Link import: YouTube', 'Loop download — 24-bit WAV', pc.RETENTION_BULLET.free]);
  assert.deepEqual(pc.features({ ...plans(5)[1], code: 'pro' }, true), pc.features({ ...plans(5)[1], code: 'pro' }, false));
});

test('pricing: the Pro and Studio cards say uploads need no credits, in every switch state; Free never does', async () => {
  const card = (html, name) => html.match(new RegExp(`<section[^>]*aria-label="${name}"[\\s\\S]*?</section>`))?.[0] ?? '';
  const li = '<li>Uploads need no credits; they count toward your monthly songs.</li>';
  for (const env of ENVS) {
    await withEnv(env, async () => {
      for (const user of [null, USER]) {
        const html = decode(await renderPricingPage({ user, plans: plans(5), packs: PACKS }));
        const tag = `${JSON.stringify(env)} user=${!!user}`;
        for (const name of ['Pro', 'Studio']) assert.equal(card(html, name).split(li).length - 1, 1, `${name}: ${tag}`);
        assert.ok(card(html, 'Free'), `no Free card: ${tag}`);
        assert.ok(!card(html, 'Free').includes('need no credits'), `Free: ${tag}`);
      }
    });
  }
});

test('pricing D6: the dated notice shows only while Free is above 5 and the return day has not ended', async () => {
  const notice = /data-testid="free-quota-notice"/;
  for (const env of ENVS) {
    for (const user of [null, USER]) {
      const tag = `${JSON.stringify(env)} user=${!!user}`;
      await withEnv(env, () => at('2026-12-11T21:00:00Z', async () => {
        const html = decode(await renderPricingPage({ user, plans: plans(30), packs: PACKS }));
        assert.match(html, notice, tag);
        assert.ok(html.includes("Beta: the Free plan's monthly limit is raised for now. It goes back to 5 songs a month on 31 January 2027, and songs already used this month still count."), tag);
        // Jon wrote 5 early: no notice.
        assert.doesNotMatch(decode(await renderPricingPage({ user, plans: plans(5), packs: PACKS })), notice, tag);
        // The FALLBACK catalog (DB down) carries 5: no notice.
        assert.doesNotMatch(decode(await renderPricingPage({ user, plans: [], packs: PACKS })), notice, tag);
      }));
      await withEnv(env, () => at('2027-02-01T06:59:59.999Z', async () => {
        assert.match(decode(await renderPricingPage({ user, plans: plans(30), packs: PACKS })), notice, `last ms of 2027-01-31 Vancouver: ${tag}`);
      }));
      await withEnv(env, () => at('2027-02-01T07:00:00Z', async () => {
        assert.doesNotMatch(decode(await renderPricingPage({ user, plans: plans(30), packs: PACKS })), notice, `00:00 2027-02-01 Vancouver: ${tag}`);
      }));
    }
  }
});

test('freeQuotaNotice: boundaries pinned', () => {
  // Vancouver is UTC-7 all year since 2026-11-01 (tzdata 2026e), so 00:00 on 2027-02-01 is 07:00Z.
  const before = Date.parse('2027-02-01T06:59:59.999Z');
  const end = Date.parse('2027-02-01T07:00:00Z');
  assert.equal(pc.FREE_QUOTA_NOTICE_UNTIL, end);
  // Cross-check with the runtime's own tz database when it knows the 2026 change (tzdata 2026b+).
  // An older tzdata would still say UTC-8 for December; then the literal pins above carry it.
  const day = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' });
  const knowsUtc7 = day(Date.parse('2027-02-01T07:30:00Z')) === '2027-02-01';
  if (knowsUtc7) {
    assert.equal(day(pc.FREE_QUOTA_NOTICE_UNTIL - 1), '2027-01-31');
    assert.equal(day(pc.FREE_QUOTA_NOTICE_UNTIL), '2027-02-01');
  } else {
    console.log('# tzdata predates 2026b (Vancouver still UTC-8 here): Vancouver-day cross-check skipped; literal pins hold');
  }
  assert.equal(pc.FREE_QUOTA_RETURN_DAY, '2027-01-31');
  assert.equal(pc.STANDARD_FREE_QUOTA, 5);
  assert.match(pc.freeQuotaNotice(6, before), /goes back to 5 songs a month on 31 January 2027/);
  assert.equal(pc.freeQuotaNotice(5, before), null, 'at the standard quota there is nothing to announce');
  assert.equal(pc.freeQuotaNotice(4, before), null);
  assert.equal(pc.freeQuotaNotice(30, end), null, 'the notice may not outlive its day');
  assert.equal(pc.freeQuotaNotice(null, before), null);
  assert.equal(pc.freeQuotaNotice(undefined, before), null);
  assert.equal(pc.freeQuotaNotice(Number.NaN, before), null);
});

test('D6: STANDARD_FREE_QUOTA is the Free quota migration 034 seeds', () => {
  const m = read('../worker/migrations/034_v3_pricing_model_truth.sql');
  const row = m.match(/\(\s*'free'[^)]*\)/);
  assert.ok(row, 'no free row in 034');
  assert.ok(new RegExp(`\\b${pc.STANDARD_FREE_QUOTA}\\b`).test(row[0]), `034 free row does not carry ${pc.STANDARD_FREE_QUOTA}: ${row[0]}`);
});

// ── #453 item 3 and #476 ─────────────────────────────────────────────────────────────
test('#453 item 3: checkout-on refusals offer only what can fund the refused thing', () => {
  const trial = copy.errorCopy('TRIAL_EXHAUSTED', true);
  assert.equal(trial.action, 'Pick a plan to keep adding songs.');
  assert.doesNotMatch(`${trial.headline} ${trial.action}`, /credit/i, 'a credit never funds a link (013 trigger)');
  const credits = copy.errorCopy('CREDIT_BALANCE_INSUFFICIENT', true);
  assert.equal(credits.action, 'Buy a credit pack or pick a plan to upload more songs.');
});

test('#476: JobView falls back to a posture-free sentence, never the server-only switch', () => {
  const src = read('src/app/jobs/[id]/JobView.tsx');
  assert.match(src, /info\.message \?\? RETRY_TRIAL_USED_FALLBACK_MSG/);
  assert.doesNotMatch(src, /retryTrialUsedMessage/, 'a client component cannot read BILLING_CHECKOUT_ENABLED');
  const m = copy.RETRY_TRIAL_USED_FALLBACK_MSG;
  assert.equal(m, "The trial song we gave back has been used since, so this one can't be tried again.");
  assert.doesNotMatch(m, /beta|plan|credit|buy/i);
  assert.ok(copy.RETRY_TRIAL_USED_MSG.startsWith(m) && copy.RETRY_TRIAL_USED_MSG_CHECKOUT_OFF.startsWith(m));
});

// ── #836 (Jon, 2026-12-07; code side PR #841): uploads need an account ──────────────────
test('#836: /terms says every job needs an account, in every switch state, and never that a file starts signed out', async () => {
  for (const env of ENVS) {
    const page = await renderPage(TERMS, { env });
    const tag = `terms ${JSON.stringify(env)}`;
    assertSays(assert, page, 'You need an account to start a song: uploading a file or adding a song link on the home page asks you to sign in first.', tag);
    assert.doesNotMatch(page.textSpaced, /uploaded file without an account/i, tag);
    assert.doesNotMatch(page.textSpaced, /upload[^.]*without (an account|signing in)/i, tag);
  }
});

test('#836: ANON_UPLOAD_DAILY_MSG is marked unused, used by no link path, and kept for admission.ts', () => {
  const src = read('src/lib/error-copy.ts');
  const decl = src.match(/\/\*\*[\s\S]*?\*\/\s*export const ANON_UPLOAD_DAILY_MSG =/);
  assert.ok(decl, 'ANON_UPLOAD_DAILY_MSG lost its doc comment');
  assert.match(decl[0], /@deprecated UNUSED once PR #841 merges/);
  // Still exported: lib/admission.ts imports it and PR #841 leaves that file alone.
  assert.equal(typeof copy.ANON_UPLOAD_DAILY_MSG, 'string');
  const adm = read('src/lib/admission.ts');
  // Its only use is the signed-out UPLOAD presign cap, never a link-job cap.
  const uses = adm.split('\n').filter((l) => l.includes('ANON_UPLOAD_DAILY_MSG') && !/^\s*ANON_UPLOAD_DAILY_MSG,\s*$/.test(l));
  assert.equal(uses.length, 1, uses.join('\n'));
  assert.match(uses[0], /reason: 'anon_upload_daily'/);
  assert.notEqual(copy.ANON_UPLOAD_DAILY_MSG, copy.ANON_JOB_DAILY_MSG, 'links have their own message');
});
