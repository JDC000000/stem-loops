// Browser-engine selection for the journeys. Pure: no Playwright import, no globals read at
// import time, so test/journey-engine.test.mjs can check every branch under node:test.
//
//   JOURNEY_BROWSER   chromium (default) | webkit
//   JOURNEY_SUITE     main (default for chromium) | ios (default for webkit)
//
// WebKit runs with Playwright's iPhone 15 profile (iOS Safari UA, 393×659 viewport, DPR 3,
// touch, isMobile). It is the closest thing CI has to Jon's iPhone: #545 passed headless
// Chromium (#547) and still failed on the phone. It is NOT a real iPhone (no iOS audio
// session, no lock screen), and nobody should quote a WebKit pass as one.
//
// Chromium with JOURNEY_SUITE=ios runs the iPhone journeys with the same iPhone 15 viewport/UA
// on Chromium's engine: that proves the journeys' own logic where WebKit is not installed.

import { shardOf } from './shard.mjs';

export const ENGINES = Object.freeze(['chromium', 'webkit']);
export const IPHONE_DEVICE = 'iPhone 15';

/** The existing real-Chromium suite, in order (the CI job "Browser journeys (real Chromium)"). */
export const MAIN_JOURNEYS = Object.freeze([
  'j1-first-run',
  'j2-anonymous',
  'j3-job-states',
  'j4-capacity',
  'j5-account',
  'j6-pricing',
  'j7-mobile',
  'j8-a11y',
  // Slice 2a: a signed-out visitor plays a demo song at 390×844 and 360×800.
  'j9-demo-signed-out',
  'j10-link-signin-first',
  'j11-library',
  'j12-set-lists',
  'j13-retry',
  // PR #603: /admin/kpi answers a non-admin exactly like a missing path.
  'j14-admin-404',
  // The ways in, the way to pay, and playing with a friend (30R).
  'j15-sign-up',
  'j16-buy-and-cancel',
  'j17-share-set',
]);

/** The iPhone-profile suite: player/audio paths that have failed on a real iPhone (T2). */
export const IOS_JOURNEYS = Object.freeze([
  // #545: play, pause, idle, resume, play to the end, Replay after the end.
  'jw1-player-ios',
  // #605: the practice-event heartbeat in the engine subscription, and the pagehide beacon.
  'jw2-practice-events-ios',
  // #811: loops made, heard and downloaded as one ZIP.
  'jw3-loops-ios',
]);

export const SUITES = Object.freeze({ main: MAIN_JOURNEYS, ios: IOS_JOURNEYS });

/** `JOURNEY_BROWSER` → engine name. Unset/blank → chromium. Anything unknown throws (never a silent fallback). */
export function resolveEngine(env = {}) {
  const raw = env.JOURNEY_BROWSER;
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (v === '') return 'chromium';
  if (!ENGINES.includes(v)) throw new Error(`JOURNEY_BROWSER must be one of ${ENGINES.join(', ')}; got "${raw}"`);
  return v;
}

/** `JOURNEY_SUITE` → suite name; defaults to ios on webkit and main on chromium. */
export function resolveSuite(env = {}, engine = resolveEngine(env)) {
  const raw = env.JOURNEY_SUITE;
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (v === '') return engine === 'webkit' ? 'ios' : 'main';
  if (!Object.hasOwn(SUITES, v)) throw new Error(`JOURNEY_SUITE must be one of ${Object.keys(SUITES).join(', ')}; got "${raw}"`);
  return v;
}

/**
 * Ids to run: the suite filtered by the CLI's id prefixes (none = the whole suite), or -- with
 * `shard` ({ index, total } from shard.mjs parseShard(JOURNEY_SHARD)) -- that shard's share of
 * the whole suite. A shard is NOT partial: it is one runner's part of a full CI run, and the
 * aggregator (shard.mjs aggregateShards) is what checks the parts add up to the whole. Prefixes
 * and a shard together are ambiguous and throw.
 */
export function selectJourneys(suite, prefixes = [], shard = null) {
  const all = SUITES[suite];
  if (!all) throw new Error(`unknown suite "${suite}"`);
  if (shard) {
    if (prefixes.length) throw new Error('JOURNEY_SHARD and journey id prefixes cannot be combined');
    return { all: [...all], selected: shardOf([...all], shard), partial: false, shard };
  }
  const selected = prefixes.length ? all.filter((id) => prefixes.some((w) => id.startsWith(w))) : [...all];
  return { all: [...all], selected, partial: selected.length !== all.length, shard: null };
}

/** browserType.launch() options. Chromium keeps its exact pre-T1a flags. */
export function launchOptions(engine) {
  if (engine === 'chromium') {
    // Lets an AudioContext start in a headless run; a real user's click does the same.
    return { headless: true, args: ['--autoplay-policy=no-user-gesture-required'] };
  }
  if (engine === 'webkit') {
    // No autoplay override: WebKit must get its sound from the tap, as iOS Safari does.
    return { headless: true };
  }
  throw new Error(`unknown engine "${engine}"`);
}

/**
 * Emulation options for browser.newContext(). `iphone: true` applies the iPhone 15 profile
 * (from Playwright's `devices`, passed in so this stays pure); otherwise the caller's desktop
 * or explicit-viewport options are kept exactly as before. `defaultBrowserType` is dropped: it
 * is a hint for the test runner, not a context option.
 */
export function emulationOptions({ iphone = false, devices = null, viewport, deviceScaleFactor, isMobile, hasTouch } = {}) {
  if (iphone) {
    const d = devices?.[IPHONE_DEVICE];
    if (!d) throw new Error(`Playwright has no "${IPHONE_DEVICE}" device profile`);
    const { defaultBrowserType: _ignored, ...profile } = d;
    return { ...profile };
  }
  return {
    viewport: viewport ?? { width: 1280, height: 900 },
    deviceScaleFactor: deviceScaleFactor ?? 1,
    isMobile: isMobile ?? false,
    hasTouch: hasTouch ?? false,
  };
}

/**
 * run.mjs's exit code. 0 only when the whole suite was selected, at least one journey ran, and
 * every verdict is a PASS ('PASS' or 'PASS (partial: not-reached steps)', as the main suite has
 * always allowed). A FAIL, a crash, or a NOT RUN (a journey that recorded neither a pass nor a
 * fail — e.g. a browser that never launched) is 1: a gate that did not run is not green.
 */
export function runExitCode(results, partial) {
  if (partial) return 1;
  if (!Array.isArray(results) || results.length === 0) return 1;
  return results.every((r) => typeof r?.verdict === 'string' && r.verdict.startsWith('PASS')) ? 0 : 1;
}
