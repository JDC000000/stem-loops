// T1a: the journeys' browser-engine selection (journeys/engine.mjs). Pure — no browser runs here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { devices } from 'playwright';
import {
  emulationOptions,
  ENGINES,
  IOS_JOURNEYS,
  IPHONE_DEVICE,
  launchOptions,
  MAIN_JOURNEYS,
  resolveEngine,
  resolveSuite,
  runExitCode,
  selectJourneys,
} from '../journeys/engine.mjs';

const src = (f) => readFileSync(new URL(`../journeys/${f}`, import.meta.url), 'utf8');

test('JOURNEY_BROWSER unset or blank → chromium (existing behaviour)', () => {
  assert.equal(resolveEngine({}), 'chromium');
  assert.equal(resolveEngine({ JOURNEY_BROWSER: '' }), 'chromium');
  assert.equal(resolveEngine({ JOURNEY_BROWSER: '  ' }), 'chromium');
  assert.equal(resolveEngine(), 'chromium');
});

test('JOURNEY_BROWSER=webkit → webkit (case and whitespace tolerant); chromium stays chromium', () => {
  assert.equal(resolveEngine({ JOURNEY_BROWSER: 'webkit' }), 'webkit');
  assert.equal(resolveEngine({ JOURNEY_BROWSER: ' WebKit ' }), 'webkit');
  assert.equal(resolveEngine({ JOURNEY_BROWSER: 'chromium' }), 'chromium');
  assert.deepEqual([...ENGINES], ['chromium', 'webkit']);
});

test('an unknown JOURNEY_BROWSER throws — never a silent fall back to chromium', () => {
  for (const v of ['firefox', 'safari', 'webkitx', 'chrome']) {
    assert.throws(() => resolveEngine({ JOURNEY_BROWSER: v }), /JOURNEY_BROWSER must be one of chromium, webkit/);
  }
});

test('suite defaults: chromium → main, webkit → ios; JOURNEY_SUITE overrides; unknown throws', () => {
  assert.equal(resolveSuite({}), 'main');
  assert.equal(resolveSuite({ JOURNEY_BROWSER: 'webkit' }), 'ios');
  assert.equal(resolveSuite({}, 'webkit'), 'ios');
  assert.equal(resolveSuite({ JOURNEY_SUITE: 'ios' }), 'ios');
  assert.equal(resolveSuite({ JOURNEY_SUITE: ' MAIN ', JOURNEY_BROWSER: 'webkit' }), 'main');
  assert.throws(() => resolveSuite({ JOURNEY_SUITE: 'all' }), /JOURNEY_SUITE must be one of main, ios/);
  assert.throws(() => resolveSuite({ JOURNEY_SUITE: 'toString' }), /JOURNEY_SUITE must be one of/);
});

test('the main suite is exactly the pre-T1a list plus j14 to j17, in order; the jw journeys are only in the ios suite', () => {
  assert.deepEqual([...MAIN_JOURNEYS], [
    'j1-first-run', 'j2-anonymous', 'j3-job-states', 'j4-capacity', 'j5-account', 'j6-pricing',
    'j7-mobile', 'j8-a11y', 'j9-demo-signed-out', 'j10-link-signin-first', 'j11-library',
    'j12-set-lists', 'j13-retry', 'j14-admin-404', 'j15-sign-up', 'j16-buy-and-cancel', 'j17-share-set',
  ]);
  assert.deepEqual([...IOS_JOURNEYS], ['jw1-player-ios', 'jw2-practice-events-ios', 'jw3-loops-ios']);
});

test('selectJourneys: whole suite is not partial; a prefix subset is; unknown suite throws', () => {
  const all = selectJourneys('main');
  assert.equal(all.partial, false);
  assert.deepEqual(all.selected, [...MAIN_JOURNEYS]);
  const sub = selectJourneys('main', ['j1', 'j5']);
  assert.deepEqual(sub.selected, ['j1-first-run', 'j5-account', 'j10-link-signin-first', 'j11-library', 'j12-set-lists', 'j13-retry', 'j14-admin-404', 'j15-sign-up', 'j16-buy-and-cancel', 'j17-share-set']);
  assert.equal(sub.partial, true);
  const ios = selectJourneys('ios');
  assert.deepEqual(ios.selected, ['jw1-player-ios', 'jw2-practice-events-ios', 'jw3-loops-ios']);
  assert.equal(ios.partial, false);
  assert.equal(selectJourneys('ios', ['jw1']).partial, true);
  assert.equal(selectJourneys('ios', ['jw1', 'jw2', 'jw3']).partial, false);
  assert.throws(() => selectJourneys('nope'), /unknown suite/);
});

test('launch options: chromium keeps its exact autoplay flag; webkit gets no Chromium flag', () => {
  assert.deepEqual(launchOptions('chromium'), { headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  assert.deepEqual(launchOptions('webkit'), { headless: true });
  assert.throws(() => launchOptions('firefox'), /unknown engine/);
});

test('iPhone emulation = Playwright 1.63 "iPhone 15" profile, minus defaultBrowserType', () => {
  assert.equal(IPHONE_DEVICE, 'iPhone 15');
  const o = emulationOptions({ iphone: true, devices });
  const { defaultBrowserType, ...want } = devices['iPhone 15'];
  assert.equal(defaultBrowserType, 'webkit');
  assert.deepEqual(o, want);
  assert.equal(o.isMobile, true);
  assert.equal(o.hasTouch, true);
  assert.match(o.userAgent, /iPhone/);
  assert.equal('defaultBrowserType' in o, false);
  assert.throws(() => emulationOptions({ iphone: true, devices: {} }), /no "iPhone 15" device profile/);
});

test('non-iPhone emulation keeps the old newContext defaults and passes explicit options through', () => {
  assert.deepEqual(emulationOptions(), { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
  assert.deepEqual(
    emulationOptions({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, devices }),
    { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  );
});

test('lib.mjs launches the engine resolveEngine picks, with launchOptions, and newContext uses emulationOptions', () => {
  const lib = src('lib.mjs');
  assert.match(lib, /import \{ chromium, devices, webkit \} from 'playwright';/);
  assert.match(lib, /export const ENGINE = resolveEngine\(process\.env\);/);
  assert.match(lib, /const BROWSER_TYPES = \{ chromium, webkit \};/);
  assert.match(lib, /BROWSER_TYPES\[ENGINE\]\.launch\(launchOptions\(ENGINE\)\)/);
  assert.match(lib, /\.\.\.emulationOptions\(\{ iphone, devices, viewport, deviceScaleFactor, isMobile, hasTouch \}\)/);
  assert.doesNotMatch(lib, /chromium\.launch\(/);
});

test('runExitCode: 0 only for a whole-suite run whose every verdict is a PASS', () => {
  const P = { verdict: 'PASS' };
  assert.equal(runExitCode([P], false), 0);
  assert.equal(runExitCode([P, { verdict: 'PASS (partial: not-reached steps)' }], false), 0);
  assert.equal(runExitCode([P], true), 1, 'a subset run is never green');
  assert.equal(runExitCode([P, { verdict: 'FAIL' }], false), 1);
  assert.equal(runExitCode([{ verdict: 'NOT RUN' }], false), 1, 'a journey that never ran (no browser) is not green');
  assert.equal(runExitCode([P, { verdict: 'NOT RUN' }], false), 1);
  assert.equal(runExitCode([{}], false), 1);
  assert.equal(runExitCode([], false), 1);
  assert.equal(runExitCode(undefined, false), 1);
});

test('run.mjs exits non-zero for an unknown suite or engine (spawned)', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = new URL('../journeys/run.mjs', import.meta.url).pathname;
  for (const env of [{ JOURNEY_SUITE: 'bogus' }, { JOURNEY_BROWSER: 'firefox' }]) {
    const r = spawnSync(process.execPath, [run], { env: { PATH: process.env.PATH, JOURNEY_EVIDENCE_DIR: '/tmp/t1a-spawn-ev', JOURNEY_AUDIO: '/dev/null', ...env }, encoding: 'utf8', timeout: 30_000 });
    assert.notEqual(r.status, 0, JSON.stringify(env));
    assert.match(r.stderr, /must be one of/);
  }
});

test('run.mjs picks its list from resolveSuite/selectJourneys (no private copy of the list) and exits by runExitCode', () => {
  const run = src('run.mjs');
  assert.match(run, /process\.exit\(runExitCode\(results, partial\)\);/);
  assert.equal((run.match(/process\.exit\(/g) ?? []).length, 1);
  // a journey that throws is a FAIL, never a PASS (and so exits 1 through runExitCode)
  assert.match(run, /\} catch \(e\) \{\n\s+results\.push\(\{ id, verdict: 'FAIL', steps: \[\{ name: 'crashed', status: 'fail',/);
  assert.equal((run.match(/verdict: '/g) ?? []).length, 1, 'run.mjs writes no other verdict');
  assert.match(run, /const suite = resolveSuite\(process\.env, ENGINE\);/);
  assert.match(run, /selectJourneys\(suite, process\.argv\.slice\(2\), shard\)/);
  assert.doesNotMatch(run, /const ALL = \[/);
});

test('package.json: journeys:webkit runs the WebKit suite', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['journeys:webkit'], 'JOURNEY_BROWSER=webkit node journeys/run.mjs');
  assert.equal(pkg.scripts.journeys, 'node journeys/run.mjs');
});
