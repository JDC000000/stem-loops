// JW1 — iPhone player path (#545, #547, #562): a signed-out visitor on the iPhone 15 profile
// opens the demo song and
//
//   Play → Pause → idle IDLE_MS → Play (resume) → play to the end → Replay
//
// Meant for WebKit (JOURNEY_BROWSER=webkit): #545 "Play after a song ends did nothing"
// passed headless Chromium (#547) and still failed on Jon's iPhone. Under Chromium
// (JOURNEY_SUITE=ios) it runs the same steps with the iPhone viewport/UA, which proves the
// journey's own logic but says nothing about WebKit.
//
// Every verdict is about REAL player state, decided by player-trace.mjs from snapshots of:
// the transport's label and seek bar, the newest AudioContext's state and currentTime (the
// audio clock), and the AudioBufferSourceNodes started and still sounding. An init script
// wraps the AudioContext constructor and AudioBufferSourceNode.start to see them; nothing in
// the app is changed.
//
// "Play to the end" seeks to END_LEAD_SEC before the end through the seek bar's own
// input/commit path, then lets the song play out on its own clock.
//
// SETUP. The newest processed demo song (is_demo, done) is reused; if there is none, one is
// made exactly as j9 does (makeDemo). Needs the loopback stack (stack/up.sh).
import { makeDemo } from './j9-demo-signed-out.mjs';
import { judgePlayerTrace } from './player-trace.mjs';
import { ENGINE, Journey, newContext, sleep, sql } from './lib.mjs';

export const id = 'jw1-player-ios';

const ADVANCE_WAIT_MS = 1500;
const IDLE_MS = 5000;
const END_LEAD_SEC = 3;

/** Init script: see every AudioContext and every voice the engine starts. */
export const AUDIO_PROBE = () => {
  const st = { ctxs: [], active: 0, started: 0 };
  window.__jw = st;
  for (const name of ['AudioContext', 'webkitAudioContext']) {
    const Orig = window[name];
    if (typeof Orig !== 'function') continue;
    const Probed = class extends Orig {
      constructor(...a) {
        super(...a);
        st.ctxs.push(this);
      }
    };
    window[name] = Probed;
  }
  const B = window.AudioBufferSourceNode;
  if (B) {
    const origStart = B.prototype.start;
    B.prototype.start = function (...a) {
      st.started += 1;
      if (!this.__jwLive) {
        this.__jwLive = true;
        st.active += 1;
        this.addEventListener('ended', () => {
          if (this.__jwLive) {
            this.__jwLive = false;
            st.active -= 1;
          }
        });
      }
      return origStart.apply(this, a);
    };
  }
};

async function snap(page) {
  return page.evaluate(() => {
    const st = window.__jw ?? { ctxs: [], active: NaN, started: NaN };
    const ctx = st.ctxs[st.ctxs.length - 1];
    const seek = document.querySelector('[data-testid="transport-seek"]');
    return {
      label: document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') ?? null,
      pos: seek ? Number(seek.value) : NaN,
      dur: seek ? Number(seek.max) : NaN,
      ctxState: ctx?.state ?? null,
      ctxTime: ctx ? ctx.currentTime : NaN,
      active: st.active,
      started: st.started,
      ctxCount: st.ctxs.length,
      time: (document.querySelector('[data-testid="transport-time"]')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
    };
  });
}

async function findOrMakeDemo(j) {
  const existing = sql(`SELECT id FROM jobs WHERE is_demo AND status='done' ORDER BY created_at DESC LIMIT 1`);
  if (existing) {
    j.step('setup: reuse the processed demo song', 'info', existing);
    return existing;
  }
  return makeDemo(j);
}

async function seekTo(page, sec) {
  await page.evaluate((v) => {
    const el = document.querySelector('[data-testid="transport-seek"]');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, sec);
}

export default async function run() {
  const j = new Journey(id, `iPhone 15 profile (${ENGINE}): play → pause → idle → resume → end → Replay (#545)`);
  j.note(`engine=${ENGINE}; ${ENGINE === 'webkit' ? 'WebKit with the iPhone 15 profile (not a real iPhone)' : 'Chromium with the iPhone 15 viewport/UA — journey-logic proof only, NOT a WebKit result'}`);
  let log = { console: [], http: [] };
  try {
    const demoId = await findOrMakeDemo(j);
    if (!demoId) return j.result(log);
    const c = await newContext({ iphone: true });
    log = c.log;
    const ctx = c.ctx;
    await ctx.addInitScript(AUDIO_PROBE);
    const page = await ctx.newPage();
    const play = page.locator('[data-testid="transport-play"]');
    const label = () => play.getAttribute('aria-label');
    const t = {};
    try {
      await page.goto(`/demo/${demoId}`);
      await page
        .waitForSelector('[data-testid="player"][data-phase="ready"], [data-testid="player"][data-phase="load-error"], [data-testid="player"][data-phase="no-stems"]', { timeout: 60_000 })
        .catch(() => {});
      const phase = await page.getAttribute('[data-testid="player"]', 'data-phase').catch(() => null);
      if (!j.check('the demo player loads its stems on the iPhone profile', phase === 'ready', `phase=${phase} ua=${await page.evaluate(() => navigator.userAgent)}`)) {
        await j.shot(page, 'abort-load');
        return j.result(log);
      }
      await play.waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') === 'Play', null, { timeout: 15_000 });

      // 1. Play
      await play.tap();
      await page.waitForFunction(() => document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') === 'Pause', null, { timeout: 5_000 }).catch(() => {});
      await sleep(400);
      t.play0 = await snap(page);
      await sleep(ADVANCE_WAIT_MS);
      t.play1 = await snap(page);
      await j.shot(page, '01-playing', { fullPage: false });

      // 2. Pause
      await play.tap();
      await sleep(500);
      t.paused0 = await snap(page);
      await sleep(1000);
      t.paused1 = await snap(page);

      // 3. Idle
      await sleep(IDLE_MS);
      t.idle = await snap(page);

      // 4. Resume
      await play.tap();
      await sleep(400);
      t.resume0 = await snap(page);
      await sleep(ADVANCE_WAIT_MS);
      t.resume1 = await snap(page);

      // 5. Play to the end
      const dur = t.resume1.dur;
      await seekTo(page, Math.max(0, dur - END_LEAD_SEC));
      const deadline = Date.now() + (END_LEAD_SEC + 10) * 1000;
      while (Date.now() < deadline && (await label()) !== 'Replay') await sleep(250);
      await sleep(500); // let the last voices' `ended` events land
      t.ended = await snap(page);
      await j.shot(page, '02-ended', { fullPage: false });

      // 6. Replay after the end (#545)
      await play.tap();
      await sleep(400);
      t.replay0 = await snap(page);
      await sleep(ADVANCE_WAIT_MS);
      t.replay1 = await snap(page);
      await j.shot(page, '03-replaying', { fullPage: false });
    } catch (e) {
      j.step('aborted', 'fail', String(e).slice(0, 400));
      await j.shot(page, 'abort');
    } finally {
      j.note(`trace: ${JSON.stringify(t)}`);
      for (const r of judgePlayerTrace(t)) j.check(r.name, r.ok, r.detail);
      await ctx.close();
    }
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
  }
  return j.result(log);
}
