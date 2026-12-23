// JW2 — practice events on the iPhone player path (#605, T2): a signed-out visitor on the
// iPhone 15 profile opens the demo song (/jobs/<demo id>), plays it, pauses, and the page goes
// away (pagehide). #605 put a heartbeat in the engine subscription (Player.tsx) and a
// sendBeacon queue behind it, so on the phone this checks:
//
//   1. playback is unchanged: Play really plays (the seek bar moves) and Pause stops it;
//   2. on pagehide the page sends ONE kind of thing: navigator.sendBeacon to /api/events with
//      a body that is exactly { events: [{ name, prop }] } on the closed list, carrying a
//      play_start for a demo song (prop "yes"), and no job id anywhere in the body;
//   3. the browser accepted the beacon (sendBeacon returned true), and the route stored a
//      signed-out row: practice_events gets a play_start "yes" with user_id NULL and an
//      anon_hash, after the journey started (database clock).
//
// Meant for WebKit (JOURNEY_BROWSER=webkit): WebKit's sendBeacon and pagehide are what a real
// iPhone uses. Under Chromium (JOURNEY_SUITE=ios) it proves the journey's own logic only. It is
// NOT a real iPhone (no lock screen, no iOS audio session).
//
// BEACON_PROBE wraps navigator.sendBeacon (an init script; the app is unchanged) and records
// each call's url, body and return value. judgePracticeEvents is pure, and
// test/jw2-practice-events.test.mjs runs both against fakes.
//
// SETUP: the newest processed demo song is reused, or made as j9 does. Needs the loopback stack.
import { makeDemo } from './j9-demo-signed-out.mjs';
import { engineCheck } from './player-trace.mjs';
import { ENGINE, getBrowser, Journey, newContext, sleep, sql } from './lib.mjs';

export const id = 'jw2-practice-events-ios';

/** The closed list (apps/web/src/lib/practice-allowlist.ts), repeated here on purpose: a journey must not import app code. */
export const PRACTICE_PROPS = Object.freeze({
  play_start: ['yes', 'no'],
  play_minutes: ['yes', 'no'],
  play_reach: ['demo1', 'demo10', 'demo20', 'demo30', 'demo45', 'demo60', 'own1', 'own10', 'own20', 'own30', 'own45', 'own60'],
  loop_set: null,
  speed_change: ['100', '90', '75'],
  part_mute: ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'],
  chords_view: ['simple', 'detailed'],
  set_list_add: null,
});

/** Seconds of real play before Pause: the heartbeat reads the engine once a second. */
export const PLAY_SEC = 3;
/** How long the stored row may take to appear after the beacon. */
export const ROW_WAIT_MS = 10_000;

/** Init script: record every navigator.sendBeacon call (url, body as text, accepted?). Self-contained. */
export const BEACON_PROBE = () => {
  const rec = [];
  window.__jwBeacons = rec;
  const nav = window.navigator;
  if (!nav || typeof nav.sendBeacon !== 'function') return;
  const orig = nav.sendBeacon.bind(nav);
  nav.sendBeacon = (url, data) => {
    let ok = false;
    try {
      ok = orig(url, data);
      return ok;
    } finally {
      rec.push({ url: String(url), body: typeof data === 'string' ? data : null, ok: ok === true });
    }
  };
};

const sameOn = (allowed, prop) => (allowed === null ? prop === null : typeof prop === 'string' && allowed.includes(prop));

/**
 * The verdicts, from what the page sent and what the database holds. Pure.
 * `beacons`: BEACON_PROBE records. `rows`: count of matching practice_events rows. `demoId`:
 * the song's job id (must never be in a body). `play`: { before, during, paused1, paused2 } seek positions.
 */
export function judgePracticeEvents({ beacons = [], rows = 0, demoId = '', play = {} } = {}) {
  const out = [];
  const add = (name, ok, detail) => out.push({ name, ok: !!ok, detail });
  const { before, during, paused1, paused2 } = play;
  add('Play really plays with the heartbeat in the subscription (the seek bar moves)', Number.isFinite(before) && Number.isFinite(during) && during - before >= 1, `before=${before} during=${during}`);
  add('Pause stops it (the seek bar holds)', Number.isFinite(paused1) && Number.isFinite(paused2) && Math.abs(paused2 - paused1) < 0.05, `paused ${paused1} → ${paused2}`);
  const ours = beacons.filter((b) => b.url === '/api/events' || /^https?:\/\/[^/]+\/api\/events$/.test(b.url));
  add('every beacon the page sent went to /api/events', beacons.length > 0 && ours.length === beacons.length, beacons.map((b) => b.url).join(', ') || 'no beacon');
  add('the browser accepted the beacon (sendBeacon returned true)', ours.length > 0 && ours.every((b) => b.ok), ours.map((b) => b.ok).join(', '));
  const events = [];
  let shapeOk = ours.length > 0;
  for (const b of ours) {
    let body = null;
    try {
      body = JSON.parse(b.body);
    } catch {
      shapeOk = false;
      continue;
    }
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length !== 1 || keys[0] !== 'events' || !Array.isArray(body.events) || body.events.length < 1 || body.events.length > 20) {
      shapeOk = false;
      continue;
    }
    for (const e of body.events) {
      const ek = e && typeof e === 'object' ? Object.keys(e).sort().join(',') : '';
      if (ek !== 'name,prop' || !Object.hasOwn(PRACTICE_PROPS, e.name) || !sameOn(PRACTICE_PROPS[e.name], e.prop)) shapeOk = false;
      else events.push(e);
    }
  }
  add('each body is exactly { events: [{ name, prop }] }, every event on the closed list', shapeOk, JSON.stringify(events));
  add('no body carries the job id', ours.length > 0 && !!demoId && ours.every((b) => typeof b.body === 'string' && !b.body.includes(demoId)), `demo=${demoId}`);
  add('a play_start for a demo song (prop "yes") was sent', events.some((e) => e.name === 'play_start' && e.prop === 'yes'), JSON.stringify(events));
  add('the route stored it signed out: a play_start "yes" row, user_id NULL, an anon_hash', Number(rows) >= 1, `rows=${rows}`);
  return out;
}

async function findOrMakeDemo(j) {
  const existing = sql(`SELECT id FROM jobs WHERE is_demo AND status='done' ORDER BY created_at DESC LIMIT 1`);
  if (existing) {
    j.step('setup: reuse the processed demo song', 'info', existing);
    return existing;
  }
  return makeDemo(j);
}

const seekPos = (page) => page.evaluate(() => Number(document.querySelector('[data-testid="transport-seek"]')?.value));
const waitLabel = (page, want, timeout = 6_000) =>
  page
    .waitForFunction((w) => document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') === w, want, { timeout })
    .catch(() => {});

export default async function run() {
  const j = new Journey(id, `iPhone 15 profile (${ENGINE}): play → pause → pagehide sends the practice events (#605)`);
  j.note(`engine=${ENGINE}; ${ENGINE === 'webkit' ? 'WebKit with the iPhone 15 profile (not a real iPhone)' : 'Chromium with the iPhone 15 viewport/UA — journey-logic proof only, NOT a WebKit result'}`);
  let log = { console: [], http: [] };
  try {
    const demoId = await findOrMakeDemo(j);
    if (!demoId) return j.result(log);
    const browser = await getBrowser();
    const ec = engineCheck(ENGINE, { name: browser.browserType().name(), version: browser.version() });
    j.check(ec.name, ec.ok, ec.detail);
    const since = sql(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
    const c = await newContext({ iphone: true });
    log = c.log;
    await c.ctx.addInitScript(BEACON_PROBE);
    const page = await c.ctx.newPage();
    const play = page.locator('[data-testid="transport-play"]');
    const t = { beacons: [], rows: 0, demoId, play: {} };
    try {
      await page.goto(`/jobs/${demoId}`);
      await page
        .waitForSelector('[data-testid="player"][data-phase="ready"], [data-testid="player"][data-phase="load-error"], [data-testid="player"][data-phase="no-stems"]', { timeout: 60_000 })
        .catch(() => {});
      const phase = await page.getAttribute('[data-testid="player"]', 'data-phase').catch(() => null);
      if (!j.check('the demo player loads its stems on the iPhone profile', phase === 'ready', `phase=${phase}`)) {
        await j.shot(page, 'abort-load');
        return j.result(log);
      }
      await page.waitForFunction(() => document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') === 'Play', null, { timeout: 15_000 });
      t.play.before = await seekPos(page);
      await play.tap();
      await waitLabel(page, 'Pause');
      await sleep(PLAY_SEC * 1000);
      t.play.during = await seekPos(page);
      await play.tap();
      await waitLabel(page, 'Play');
      await sleep(300);
      t.play.paused1 = await seekPos(page);
      await sleep(1000);
      t.play.paused2 = await seekPos(page);
      await j.shot(page, '01-paused', { fullPage: false });
      // The page goes away: the queue flushes on pagehide (lib/practice-queue.ts).
      await page.evaluate(() => {
        const ev = typeof PageTransitionEvent === 'function' ? new PageTransitionEvent('pagehide', { persisted: false }) : new Event('pagehide');
        window.dispatchEvent(ev);
      });
      t.beacons = await page.evaluate(() => window.__jwBeacons ?? []);
      const q = `SELECT count(*) FROM practice_events WHERE name='play_start' AND prop='yes' AND user_id IS NULL AND anon_hash IS NOT NULL AND created_at >= '${since}'::timestamptz`;
      const deadline = Date.now() + ROW_WAIT_MS;
      while (Date.now() < deadline && Number((t.rows = sql(q))) < 1) await sleep(500);
    } catch (e) {
      j.step('aborted', 'fail', String(e).slice(0, 400));
      await j.shot(page, 'abort');
    } finally {
      j.note(`trace: ${JSON.stringify(t)}`);
      for (const r of judgePracticeEvents(t)) j.check(r.name, r.ok, r.detail);
      await c.ctx.close();
    }
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
  }
  return j.result(log);
}
