// JW1 — iPhone player path (#545, #547, #562): a signed-out visitor on the iPhone 15 profile
// opens the demo song (/jobs/<demo id>, signed out) and
//
//   Play → Pause → idle IDLE_MS → Play (resume) → play to the end → Replay
//
// Meant for WebKit (JOURNEY_BROWSER=webkit): #545 "Play after a song ends did nothing"
// passed headless Chromium (#547) and still failed on Jon's iPhone. Under Chromium
// (JOURNEY_SUITE=ios) it runs the same steps with the iPhone viewport/UA, which proves the
// journey's own logic but says nothing about WebKit.
//
// Every verdict is decided by player-trace.mjs from snapshots of: the transport's label and
// seek bar; the newest AudioContext's state and currentTime (the audio clock); the
// AudioBufferSourceNodes started and still sounding; the OUTPUT ROUTE (is the mix wired to a
// MediaStream destination, or straight to ctx.destination?); and the phone route's <audio>
// element (srcObject, paused, currentTime) — on the iPhone profile that element is what makes
// the sound, so a context that runs while the element sits paused is silence and fails. An
// init script wraps the AudioContext constructor, AudioBufferSourceNode.start,
// AudioNode.connect/disconnect and document.createElement to see them; the app is unchanged.
// #589: at Play, resume and Replay the phone route must also be AUDIBLE: the element is not
// muted and its volume is up, the stream's audio track is enabled and live, and an AnalyserNode
// tapped on the node feeding that element's stream reads a peak above a small threshold.
// The first check is which engine actually launched (browserType name + version), so a
// Chromium run can never be read as a WebKit result.
//
// "Play to the end" seeks to END_LEAD_SEC before the end through the seek bar's own
// input/commit path, then the song must run out on its own clock (asserted: the AudioContext
// clock moves at least the remaining song length between the seek and the end).
//
// SETUP. The newest processed demo song (is_demo, done) is reused; if there is none, one is
// made exactly as j9 does (makeDemo). Needs the loopback stack (stack/up.sh).
import { makeDemo } from './j9-demo-signed-out.mjs';
import { engineCheck, judgePlayerTrace } from './player-trace.mjs';
import { ENGINE, getBrowser, Journey, newContext, sleep, sql } from './lib.mjs';

export const id = 'jw1-player-ios';

const ADVANCE_WAIT_MS = 1500;
export const IDLE_MS = 5000;
export const END_LEAD_SEC = 3;

/**
 * Init script: see every AudioContext, every voice the engine starts, every <audio> element
 * the page creates, and where the mix is wired (MediaStream → <audio>, or ctx.destination).
 * Self-contained (it runs in the page); test/jw1-probe.test.mjs runs it against fakes.
 */
export const AUDIO_PROBE = () => {
  // Analyser window: 0.34 s at 48 kHz, 0.68 s at the player's 24 kHz. Each snapshot reports it in
  // seconds of the context's own clock (tapSec), and the judge requires the second sample of a
  // pair to come at least that much context time after the first, so its window is fresh.
  const TAP_FFT = 16384;
  const st = { ctxs: [], active: 0, started: 0, els: [], links: [] };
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
  // Output route: which nodes feed a MediaStream destination, and which feed the speakers directly.
  const N = window.AudioNode;
  if (N) {
    const origConnect = N.prototype.connect;
    const origDisconnect = N.prototype.disconnect;
    N.prototype.connect = function (target, ...a) {
      const MSD = window.MediaStreamAudioDestinationNode;
      const kind = MSD && target instanceof MSD ? 'stream' : target && target === this.context?.destination ? 'dest' : null;
      const link = kind ? { node: this, target, kind } : null;
      if (link) st.links.push(link);
      const r = origConnect.call(this, target, ...a);
      // #589: a level tap on the node AND output that feed this stream, so it reads exactly the
      // signal sent into the MediaStream (after the node's gain; a splitter's other outputs are
      // not read). An analyser is pulled by the graph without being wired to the speakers.
      if (kind === 'stream') {
        try {
          const tap = this.context.createAnalyser();
          try {
            tap.fftSize = TAP_FFT;
          } catch {
            /* keep the default window */
          }
          origConnect.call(this, tap, ...a.slice(0, 1)); // the SAME output the link uses
          link.tap = tap;
        } catch {
          /* no tap: peak reads NaN and the audible check fails */
        }
      }
      return r;
    };
    N.prototype.disconnect = function (...a) {
      st.links = st.links.filter((l) => l.node !== this || (a.length > 0 && a[0] !== l.target));
      return origDisconnect.apply(this, a);
    };
  }
  const origCreate = document.createElement;
  document.createElement = function (tag, ...a) {
    const el = origCreate.call(this, tag, ...a);
    if (String(tag).toLowerCase() === 'audio') st.els.push(el);
    return el;
  };
};

/** Snapshot of the player, the newest AudioContext, its route and the phone route's <audio>. Self-contained (page.evaluate). */
export const SNAPSHOT = () => {
  const st = window.__jw ?? { ctxs: [], active: NaN, started: NaN, els: [], links: [] };
  const ctx = st.ctxs[st.ctxs.length - 1];
  const seek = document.querySelector('[data-testid="transport-seek"]');
  const mine = st.links.filter((l) => l.node.context === ctx);
  const toStream = mine.some((l) => l.kind === 'stream');
  const toDest = mine.some((l) => l.kind === 'dest');
  // The watched <audio> must play the stream the newest context's mix actually feeds — not
  // just any MediaStream (an element on a second, unfed stream is silence).
  const fed = mine.filter((l) => l.kind === 'stream').map((l) => l.target.stream);
  const streamEls = st.els.filter((e) => e.srcObject && fed.includes(e.srcObject));
  const el = streamEls[streamEls.length - 1] ?? null;
  // #589: is that <audio> actually audible? Its own mute/volume, the stream's audio track, and
  // the signal level on the node(s) feeding exactly that element's stream (never another node).
  let peak = NaN;
  let tapSec = NaN;
  for (const l of mine) {
    if (!el || l.target.stream !== el.srcObject || typeof l.tap?.getFloatTimeDomainData !== 'function') continue;
    const buf = new Float32Array(l.tap.fftSize);
    l.tap.getFloatTimeDomainData(buf);
    let m = 0;
    for (const v of buf) if (Math.abs(v) > m) m = Math.abs(v);
    peak = Number.isNaN(peak) ? m : Math.max(peak, m);
    const w = l.tap.fftSize / l.tap.context.sampleRate;
    tapSec = Number.isNaN(tapSec) ? w : Math.max(tapSec, w);
  }
  const tracks = el ? el.srcObject.getAudioTracks() : null; // el's srcObject is a fed MediaStream
  return {
    at: Date.now(),
    label: document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') ?? null,
    pos: seek ? Number(seek.value) : NaN,
    dur: seek ? Number(seek.max) : NaN,
    ctxState: ctx?.state ?? null,
    ctxTime: ctx ? ctx.currentTime : NaN,
    active: st.active,
    started: st.started,
    ctxCount: st.ctxs.length,
    route: toDest ? 'destination' : toStream ? 'element' : 'none',
    elSrc: !!el,
    elPaused: el ? el.paused : null,
    elTime: el ? el.currentTime : NaN,
    elMuted: el ? el.muted : null,
    elVolume: el ? el.volume : NaN,
    trackOn: tracks ? tracks.some((k) => k.enabled === true && k.readyState === 'live') : null,
    peak,
    tapSec,
    elCount: st.els.length,
    time: (document.querySelector('[data-testid="transport-time"]')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
  };
};

const snap = (page) => page.evaluate(SNAPSHOT);

/** Bounded wait for the transport label; the sample after it is taken either way (the judge decides). */
const waitLabel = (page, want, timeout = 6_000) =>
  page
    .waitForFunction((w) => document.querySelector('[data-testid="transport-play"]')?.getAttribute('aria-label') === w, want, { timeout })
    .catch(() => {});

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
    const browser = await getBrowser();
    const ran = { name: browser.browserType().name(), version: browser.version() };
    const ec = engineCheck(ENGINE, ran);
    j.check(ec.name, ec.ok, ec.detail);
    const c = await newContext({ iphone: true });
    log = c.log;
    const ctx = c.ctx;
    await ctx.addInitScript(AUDIO_PROBE);
    const page = await ctx.newPage();
    const play = page.locator('[data-testid="transport-play"]');
    const label = () => play.getAttribute('aria-label');
    const t = {};
    try {
      // /jobs/<id>, not /demo/<id>: /demo resolves through the CACHED demo list, so a demo just
      // made on a fresh database (CI) 404s there until the cache expires. /jobs/<demo id> opens
      // the same player signed out through the uncached isDemoJob gate (j9 checks both routes).
      await page.goto(`/jobs/${demoId}`);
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
      // Design audit #4 (2026-11-30): the iPhone is on the light-audio path, and a first visit
      // shows no "Phones get lighter audio" notice bar; the card asks what you play.
      const seen = (id) => page.evaluate((t) => { const el = document.querySelector(`[data-testid="${t}"]`); return el?.checkVisibility() ? el.textContent : null; }, id);
      const notice = await seen('player-notice');
      const card = await seen('start-card');
      j.check('design audit #4: no notice bar on a first visit, and the card asks what you play', notice === null && !!card, JSON.stringify({ notice, card }));

      // 1. Play
      await play.tap();
      await waitLabel(page, 'Pause');
      await sleep(300);
      t.play0 = await snap(page);
      const line = await seen('part-line-text');
      j.check('while it plays the card is gone and the line by Play says who is playing', !!line && (await seen('start-card')) === null, `"${line}"`);
      await sleep(ADVANCE_WAIT_MS);
      t.play1 = await snap(page);
      await j.shot(page, '01-playing', { fullPage: false });

      // 2. Pause
      await play.tap();
      await waitLabel(page, 'Play');
      await sleep(300);
      t.paused0 = await snap(page);
      await sleep(1000);
      t.paused1 = await snap(page);

      // 3. Idle
      await sleep(IDLE_MS);
      t.idle = await snap(page);

      // 4. Resume
      await play.tap();
      await waitLabel(page, 'Pause');
      await sleep(300);
      t.resume0 = await snap(page);
      await sleep(ADVANCE_WAIT_MS);
      t.resume1 = await snap(page);

      // 5. Play to the end: seek END_LEAD_SEC before it, then the song runs out on its own clock
      const dur = t.resume1.dur;
      const target = Math.max(0, dur - END_LEAD_SEC);
      await seekTo(page, target);
      await page
        .waitForFunction((v) => Number(document.querySelector('[data-testid="transport-seek"]')?.value) >= v - 0.5, target, { timeout: 3_000 })
        .catch(() => {});
      t.seek = await snap(page);
      const deadline = Date.now() + (END_LEAD_SEC + 10) * 1000;
      while (Date.now() < deadline && (await label()) !== 'Play again') await sleep(250);
      await sleep(500); // let the last voices' `ended` events land
      t.ended = await snap(page);
      await j.shot(page, '02-ended', { fullPage: false });
      // At the end the big button says "Play again", and no second arrow beside it says the same.
      const restarts = await page.locator('[data-testid="transport-restart"]').count();
      const again = (await play.innerText().catch(() => '')).trim();
      j.check('at the end the button reads "Play again" and stands alone', restarts === 0 && again === 'Play again', `"${again}", ${restarts} restart arrows`);

      // 6. Replay after the end (#545)
      await play.tap();
      await waitLabel(page, 'Pause');
      await sleep(300);
      t.replay0 = await snap(page);
      await sleep(ADVANCE_WAIT_MS);
      t.replay1 = await snap(page);
      await j.shot(page, '03-replaying', { fullPage: false });

      // 7. Design audit #6 (#617) on WebKit: the phone Mix sheet has no presets and one
      // Reset, unavailable on a clean mix; a mute alone makes it live; Reset undoes it.
      await page.locator('[data-testid="transport-mix"]').tap();
      await page.locator('[data-testid="mix-sheet-backdrop"]:not([hidden])').waitFor({ timeout: 10_000 }).catch(() => {});
      const reset = page.locator('[data-testid="mix-sheet"] [data-testid="mix-reset"]:visible');
      const presets = await page.locator('[data-testid="mix-sheet"] [data-preset]').count();
      const resets = await reset.count();
      j.check('Mix sheet (WebKit): no presets, one visible Reset (design audit #6)', presets === 0 && resets === 1, `${presets} preset buttons, ${resets} visible Reset`);
      if (resets === 1) {
        j.check('Mix sheet (WebKit): Reset is unavailable on a clean mix', (await reset.getAttribute('aria-disabled')) === 'true', `aria-disabled=${await reset.getAttribute('aria-disabled')}`);
        const mute = page.locator('[data-testid="mix-sheet"] button[aria-label^="Mute "]:not([disabled])').first();
        await mute.tap();
        // #823: the sheet redraws after the tap, so wait for it before reading the state.
        await page.waitForFunction(() => document.querySelector('[data-testid="mix-reset"]')?.getAttribute('aria-disabled') !== 'true', null, { timeout: 5_000 }).catch(() => {});
        const live = await reset.getAttribute('aria-disabled');
        await reset.tap();
        await page.waitForFunction(() => document.querySelector('[data-testid="mix-reset"]')?.getAttribute('aria-disabled') === 'true', null, { timeout: 5_000 }).catch(() => {});
        const after = await reset.getAttribute('aria-disabled');
        const pressed = await mute.getAttribute('aria-pressed');
        j.check('Mix sheet (WebKit): a mute makes Reset live; Reset unmutes', live === null && after === 'true' && pressed === 'false', `live=${live} after=${after} mute aria-pressed=${pressed}`);
      }
      await j.shot(page, '04-mix-sheet', { fullPage: false });
      await page.keyboard.press('Escape').catch(() => {});
    } catch (e) {
      j.step('aborted', 'fail', String(e).slice(0, 400));
      await j.shot(page, 'abort');
    } finally {
      j.note(`trace: ${JSON.stringify(t)}`);
      for (const r of judgePlayerTrace(t)) j.check(r.name, r.ok, r.detail);
      j.step('route and engine under test', 'info', `engine=${ran.name} ${ran.version}; route=${t.play1?.route ?? 'unknown'}`);
      await ctx.close();
    }
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
  }
  return j.result(log);
}
