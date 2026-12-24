// Shared helpers for the W4 browser journeys (real Chromium via Playwright).
//
// These journeys drive a LOCAL stack only (next start + a worker + mocks on 127.0.0.1).
// They are deliberately outside CI's test glob (`test/*.test.mjs`): wiring them into CI
// needs ci.yml and a stack bring-up step, which is a separate decision.
//
// Two compromises, recorded in every result file:
//   1. `bypassCSP: true`. The app's CSP `connect-src` allows *.supabase.co and
//      *.r2.cloudflarestorage.com, not http://127.0.0.1:*, so against loopback mocks the
//      browser's direct PUT to the bucket and the Supabase client call are blocked. The
//      bypass exists ONLY for that loopback-host problem; CSP itself is not under test.
//      JOURNEY_ENFORCE_CSP=1 leaves the policy in force instead: the local stack's web server
//      names the loopback mocks in it (stack/loopback-hosts.cjs). WebKit needs this, because
//      Playwright's bypass has no effect there (#789).
//   2. Session by cookie injection, except in j15 and j17, which sign up and sign in through the
//      real forms (bot-check.mjs stands in for the hCaptcha widget). The cookie is minted by an
//      external command (JOURNEY_MINT_CMD, e.g. P0's mint_session.py) against a fake GoTrue.
//
// Environment:
//   JOURNEY_BASE_URL     web origin, must be http://127.0.0.1:<port>      (default http://127.0.0.1:3104)
//   JOURNEY_DB_URL       loopback Postgres URL for state reads/writes     (required by journeys that use it)
//   JOURNEY_MINT_CMD     command that takes `<email>` and prints JSON {cookie,user_id}
//   JOURNEY_STACK_CMD    command taking `worker [K=V..]` | `stopworker` | `ctl <json>` (fault injection)
//                        | `shop` | `stopshop` | `pay [json]` (the server with checkout on, the Stripe stand-in)
//   JOURNEY_MAIL_URL     the sign-in mock's outbox, e.g. http://127.0.0.1:54321/__mail  (j15, j17)
//   JOURNEY_ENFORCE_CSP  1 = do not bypass the page's Content-Security-Policy
//   JOURNEY_EVIDENCE_DIR where screenshots and result JSON go
//   JOURNEY_AUDIO        path to a ~40 s audio file to upload
//   JOURNEY_BROWSER      chromium (default) | webkit — see engine.mjs (webkit = iPhone 15 profile)
//   JOURNEY_SUITE        main | ios — which journey list run.mjs runs (default: ios on webkit)
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, devices, webkit } from 'playwright';
import { emulationOptions, launchOptions, resolveEngine } from './engine.mjs';

export const BASE = process.env.JOURNEY_BASE_URL ?? 'http://127.0.0.1:3104';
export const EVIDENCE = process.env.JOURNEY_EVIDENCE_DIR ?? join(process.cwd(), 'journey-evidence');
// Read at call time (uploadViaLanding): run.mjs may generate the file after this module loads.
export const AUDIO = process.env.JOURNEY_AUDIO ?? '';

function assertLoopback(url, what) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
    throw new Error(`${what} must be loopback, got ${u.hostname}`);
  }
}
assertLoopback(BASE, 'JOURNEY_BASE_URL');

/**
 * The same server by the name `localhost`. Next writes its own origin that way on a loopback stack
 * (redirects after a form post, the address inside an email), so a journey that follows those must
 * start there too: cookies belong to one host name.
 */
export const LOCALHOST_BASE = BASE.replace('//127.0.0.1', '//localhost');

let xffSeq = Math.floor(Math.random() * 200);
/** A distinct client IP per context, so the per-IP rate limits (5 jobs/min) don't couple journeys. */
export function nextClientIp() {
  xffSeq = (xffSeq + 1) % 250;
  return `10.44.${Math.floor(Math.random() * 250)}.${xffSeq + 1}`;
}

export function sql(query) {
  const url = process.env.JOURNEY_DB_URL;
  if (!url) throw new Error('JOURNEY_DB_URL is not set');
  assertLoopback(url.replace(/^postgres(ql)?:/, 'http:'), 'JOURNEY_DB_URL');
  return execFileSync('psql', [url, '-At', '-v', 'ON_ERROR_STOP=1', '-c', query], { encoding: 'utf8' }).trim();
}

export function stack(...args) {
  const cmd = process.env.JOURNEY_STACK_CMD;
  if (!cmd) throw new Error('JOURNEY_STACK_CMD is not set');
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 60_000 });
}

/** Mint a signed-in user. Returns { cookies, user_id, email }. */
export function mintUser(tag, base = BASE) {
  const cmd = process.env.JOURNEY_MINT_CMD;
  if (!cmd) throw new Error('JOURNEY_MINT_CMD is not set');
  const email = `w4-${tag}-${Date.now().toString(36)}@example.test`;
  const out = JSON.parse(execFileSync(cmd, [email], { encoding: 'utf8' }));
  const host = new URL(base).hostname;
  const cookies = out.cookie.split(/;\s*/).filter(Boolean).map((kv) => {
    const i = kv.indexOf('=');
    return { name: kv.slice(0, i), value: kv.slice(i + 1), domain: host, path: '/', httpOnly: false, sameSite: 'Lax' };
  });
  return { cookies, user_id: out.user_id, email };
}

/** The engine this run uses (JOURNEY_BROWSER; default chromium). Throws on an unknown value. */
export const ENGINE = resolveEngine(process.env);
const BROWSER_TYPES = { chromium, webkit };

/** True when the page's own Content-Security-Policy stays in force (see the header). */
export const CSP_ENFORCED = process.env.JOURNEY_ENFORCE_CSP === '1';

/** What the sign-in mock "emailed" to an address, oldest first: [{ to, kind, link }]. */
export async function mailTo(email) {
  const url = process.env.JOURNEY_MAIL_URL;
  if (!url) throw new Error('JOURNEY_MAIL_URL is not set');
  assertLoopback(url, 'JOURNEY_MAIL_URL');
  return (await fetch(`${url}?email=${encodeURIComponent(email)}`)).json();
}

let browser = null;
export async function getBrowser() {
  if (!browser) {
    browser = await BROWSER_TYPES[ENGINE].launch(launchOptions(ENGINE));
  }
  return browser;
}
export async function closeBrowser() {
  if (browser) await browser.close();
  browser = null;
}

/**
 * A fresh context. `user` (from mintUser) signs it in by cookie; omit for anonymous.
 * `iphone: true` uses the iPhone 15 profile (UA, viewport, DPR, touch) instead of the
 * viewport options. Records every console error and failed/5xx response for the result file.
 */
export async function newContext({ user = null, iphone = false, viewport, deviceScaleFactor, isMobile, hasTouch, baseURL = BASE } = {}) {
  assertLoopback(baseURL, 'baseURL');
  const b = await getBrowser();
  const ctx = await b.newContext({
    baseURL,
    bypassCSP: !CSP_ENFORCED, // see header: loopback mock hosts only
    ...emulationOptions({ iphone, devices, viewport, deviceScaleFactor, isMobile, hasTouch }),
    acceptDownloads: true,
    extraHTTPHeaders: { 'x-forwarded-for': nextClientIp() },
  });
  if (user) await ctx.addCookies(user.cookies);
  const log = { console: [], http: [] };
  ctx.on('page', (p) => attachLog(p, log));
  return { ctx, log };
}

function attachLog(page, log) {
  page.on('console', (m) => {
    if (m.type() === 'error') log.console.push(m.text().slice(0, 300));
  });
  page.on('pageerror', (e) => log.console.push(`pageerror: ${String(e).slice(0, 300)}`));
  page.on('response', (r) => {
    if (r.status() >= 400) log.http.push(`${r.status()} ${r.request().method()} ${r.url().replace(/X-Amz-[^&]+/g, '')}`.slice(0, 200));
  });
}

/**
 * "What do you play?" stands over the chord stage the first time a song opens, and what it covers is not
 * drawn. A person answers it or closes it; this closes it, and says whether it was there and went away.
 */
export async function closeStartCard(page) {
  const card = page.locator('[data-testid="start-card"]');
  const asked = await card.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  if (asked) await page.locator('[data-testid="start-close"]').click();
  return asked && (await card.waitFor({ state: 'detached', timeout: 5_000 }).then(() => true, () => false));
}

/** Records the GainNode targets the play engine asks for, so mute/solo/volume can be checked as audio, not just as aria state. */
export const GAIN_PROBE = () => {
  const gains = [];
  window.__w4gains = gains;
  const origCreate = AudioContext.prototype.createGain;
  AudioContext.prototype.createGain = function (...a) {
    const g = origCreate.apply(this, a);
    const rec = { idx: gains.length, target: 1 };
    gains.push(rec);
    const p = g.gain;
    for (const m of ['setValueAtTime', 'setTargetAtTime', 'linearRampToValueAtTime']) {
      const orig = p[m].bind(p);
      p[m] = (v, ...rest) => {
        rec.target = v;
        return orig(v, ...rest);
      };
    }
    return g;
  };
};

/** A journey's step recorder. */
export class Journey {
  constructor(id, title) {
    this.id = id;
    this.title = title;
    this.steps = [];
    this.notes = [];
    this.dir = join(EVIDENCE, id);
    mkdirSync(this.dir, { recursive: true });
    this.started = new Date().toISOString();
    this.session = 'cookie injection (fake GoTrue)';
  }
  /** status: 'pass' | 'fail' | 'not-reached' | 'info' */
  step(name, status, detail = '') {
    this.steps.push({ name, status, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    const tag = { pass: 'PASS', fail: 'FAIL', 'not-reached': 'N/R ', info: 'INFO' }[status] ?? status;
    console.log(`  [${tag}] ${this.id} · ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`.slice(0, 600));
  }
  check(name, cond, detail = '') {
    this.step(name, cond ? 'pass' : 'fail', detail);
    return !!cond;
  }
  note(s) {
    this.notes.push(s);
  }
  async shot(page, name, opts = {}) {
    const p = join(this.dir, `${name}.png`);
    await page.screenshot({ path: p, fullPage: opts.fullPage ?? true }).catch((e) => this.note(`screenshot ${name} failed: ${e}`));
    return p;
  }
  async text(page, name) {
    const t = await page.locator('main, body').first().innerText().catch(() => '');
    writeFileSync(join(this.dir, `${name}.txt`), t);
    return t;
  }
  result(log) {
    const failed = this.steps.filter((s) => s.status === 'fail').length;
    const passed = this.steps.filter((s) => s.status === 'pass').length;
    const nr = this.steps.filter((s) => s.status === 'not-reached').length;
    const r = {
      id: this.id,
      title: this.title,
      started: this.started,
      finished: new Date().toISOString(),
      verdict: failed ? 'FAIL' : passed ? (nr ? 'PASS (partial: not-reached steps)' : 'PASS') : 'NOT RUN',
      csp_bypassed: !CSP_ENFORCED,
      session: this.session,
      steps: this.steps,
      notes: this.notes,
      console_errors: log?.console ?? [],
      http_errors: log?.http ?? [],
    };
    writeFileSync(join(this.dir, 'result.json'), JSON.stringify(r, null, 2));
    return r;
  }
}

/** Upload AUDIO through the landing page's real file input and wait for the job page. Returns the job id. */
export async function uploadViaLanding(page, j, audioPath = process.env.JOURNEY_AUDIO, { expectJobPage = true } = {}) {
  await page.goto('/');
  await page.locator('#file').setInputFiles(audioPath);
  await page.locator('#picked-name').waitFor({ state: 'visible', timeout: 10_000 });
  // the duration probe holds submit shut; the CTA label returns to "Play along"
  await page.waitForFunction(() => document.querySelector('#cta-label')?.textContent === 'Play along', null, { timeout: 15_000 });
  await page.locator('#cta').click();
  if (!expectJobPage) return null;
  await page.waitForURL(/\/jobs\/[0-9a-f-]{36}/, { timeout: 60_000 });
  const id = page.url().match(/\/jobs\/([0-9a-f-]{36})/)[1];
  j.step('landing upload → job page', 'pass', `job ${id}`);
  return id;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
