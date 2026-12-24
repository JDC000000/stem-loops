// Sharding of the browser journeys across CI runners (journeys/shard.mjs, journeys/aggregate.mjs).
// Pure + node built-ins only: NO playwright import, so the CI aggregator job runs this file with
// plain `node --test` before it judges the shards (it has no pnpm install).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIN_JOURNEYS, IOS_JOURNEYS, selectJourneys } from '../journeys/engine.mjs';
import {
  aggregateShards,
  DEFAULT_JOURNEY_WEIGHT_S,
  isPassingVerdict,
  JOURNEY_WEIGHTS_S,
  parseShard,
  partitionJourneys,
  runIdentity,
  shardOf,
} from '../journeys/shard.mjs';
import { runExitCode } from '../journeys/engine.mjs';

const ALL = [...MAIN_JOURNEYS];
const AGG = fileURLToPath(new URL('../journeys/aggregate.mjs', import.meta.url));
const RUN = fileURLToPath(new URL('../journeys/run.mjs', import.meta.url));

test('parseShard: unset/blank = no sharding; "i/N" parses; anything else throws', () => {
  assert.equal(parseShard(undefined), null);
  assert.equal(parseShard(''), null);
  assert.equal(parseShard('  '), null);
  assert.deepEqual(parseShard('1/2'), { index: 1, total: 2 });
  assert.deepEqual(parseShard(' 2/2 '), { index: 2, total: 2 });
  assert.deepEqual(parseShard('1/1'), { index: 1, total: 1 });
  for (const bad of ['0/2', '3/2', '1/0', '2', '1/2/3', 'a/b', '-1/2', '1.5/2', '01/2', '1 / 2']) {
    assert.throws(() => parseShard(bad), /JOURNEY_SHARD/, bad);
  }
});

test('every journey lands in exactly one shard, for every N from 1 to the suite size', () => {
  for (let n = 1; n <= ALL.length; n++) {
    const shards = partitionJourneys(ALL, n);
    assert.equal(shards.length, n);
    const flat = shards.flat();
    assert.equal(flat.length, ALL.length, `N=${n}: total count`);
    assert.deepEqual([...flat].sort(), [...ALL].sort(), `N=${n}: union is the suite`);
    assert.equal(new Set(flat).size, ALL.length, `N=${n}: no duplicates`);
    for (const s of shards) {
      assert.ok(s.length > 0, `N=${n}: no empty shard`);
      // suite order kept inside a shard
      assert.deepEqual(s, ALL.filter((id) => s.includes(id)));
    }
  }
});

test('N=1 is the whole suite, in order; a shard count above the suite size throws', () => {
  assert.deepEqual(partitionJourneys(ALL, 1), [ALL]);
  assert.deepEqual(shardOf(ALL, { index: 1, total: 1 }), ALL);
  assert.throws(() => partitionJourneys(ALL, ALL.length + 1), /non-empty shards/);
  assert.throws(() => partitionJourneys(ALL, 0), /positive integer/);
  assert.throws(() => partitionJourneys(['a', 'a'], 1), /unique/);
});

test('a journey with no measured weight is still placed (default weight), exactly once', () => {
  const ids = [...ALL, 'j99-new'];
  assert.equal(Object.hasOwn(JOURNEY_WEIGHTS_S, 'j99-new'), false);
  assert.ok(DEFAULT_JOURNEY_WEIGHT_S > 0);
  for (let n = 1; n <= 4; n++) assert.equal(partitionJourneys(ids, n).flat().filter((x) => x === 'j99-new').length, 1);
});

test('PINNED: the shipped N=2 split (ties resolve in suite order)', () => {
  assert.deepEqual(partitionJourneys(ALL, 2), [
    ['j2-anonymous', 'j3-job-states', 'j6-pricing', 'j7-mobile', 'j11-library', 'j13-retry', 'j15-sign-up'],
    ['j1-first-run', 'j4-capacity', 'j5-account', 'j8-a11y', 'j9-demo-signed-out', 'j10-link-signin-first', 'j12-set-lists', 'j14-admin-404', 'j16-buy-and-cancel', 'j17-share-set'],
  ]);
});

test('every main-suite journey has a measured weight (add one when you add a journey)', () => {
  for (const id of ALL) assert.ok(Object.hasOwn(JOURNEY_WEIGHTS_S, id), id);
  // A measured run takes time: whole seconds, rounded up, never 0 (26B: j14 at 0 kept the split).
  for (const [id, w] of Object.entries(JOURNEY_WEIGHTS_S)) assert.ok(Number.isInteger(w) && w >= 1, `${id}: ${w}`);
});

test('the CI split (N=2) is balanced within 10% on the measured weights, and deterministic', () => {
  const shards = partitionJourneys(ALL, 2);
  const load = shards.map((s) => s.reduce((a, id) => a + JOURNEY_WEIGHTS_S[id], 0));
  const sum = load[0] + load[1];
  assert.ok(Math.max(...load) <= (sum / 2) * 1.1, `loads ${load}`);
  assert.deepEqual(partitionJourneys(ALL, 2), shards);
  // j1 and j3 are the two long journeys: they must not share a runner.
  assert.notEqual(shards.findIndex((s) => s.includes('j1-first-run')), shards.findIndex((s) => s.includes('j3-job-states')));
});

test('selectJourneys with a shard: that shard only, NOT partial; prefixes + shard throws', () => {
  const s1 = selectJourneys('main', [], { index: 1, total: 2 });
  const s2 = selectJourneys('main', [], { index: 2, total: 2 });
  assert.equal(s1.partial, false);
  assert.equal(s2.partial, false);
  assert.deepEqual(s1.selected, partitionJourneys(ALL, 2)[0]);
  assert.deepEqual(s2.selected, partitionJourneys(ALL, 2)[1]);
  assert.deepEqual([...s1.selected, ...s2.selected].sort(), [...ALL].sort());
  assert.deepEqual(selectJourneys('main', [], { index: 1, total: 1 }).selected, ALL);
  assert.deepEqual(selectJourneys('main').selected, ALL);
  assert.equal(selectJourneys('main').shard, null);
  assert.equal(selectJourneys('main', ['j1']).partial, true);
  assert.throws(() => selectJourneys('main', ['j1'], { index: 1, total: 2 }), /cannot be combined/);
  assert.deepEqual(selectJourneys('ios', [], { index: 1, total: 1 }).selected, [...IOS_JOURNEYS]);
});

// ---- aggregateShards -------------------------------------------------------------------------
const pass = (id) => ({ id, verdict: 'PASS', steps: [] });
const SHA = 'a'.repeat(40);
const greenSummaries = (n, attempt = 1) =>
  partitionJourneys(ALL, n).map((ids, k) => ({
    partial: false, suite: 'main', shard: { index: k + 1, total: n }, sha: SHA, run_attempt: attempt, results: ids.map(pass),
  }));

test('aggregate: all shards green and complete -> ok', () => {
  for (const n of [1, 2, 3, 4]) {
    const r = aggregateShards(ALL, n, greenSummaries(n));
    assert.equal(r.ok, true, `N=${n}: ${r.problems}`);
    assert.equal(r.rows.length, ALL.length);
  }
  const partialPass = greenSummaries(2);
  partialPass[0].results[0].verdict = 'PASS (partial: not-reached steps)';
  assert.equal(aggregateShards(ALL, 2, partialPass).ok, true);
});

test('aggregate: ONE failing journey on ONE shard fails the whole', () => {
  for (const k of [0, 1]) {
    const s = greenSummaries(2);
    s[k].results[s[k].results.length - 1].verdict = 'FAIL';
    const r = aggregateShards(ALL, 2, s);
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /FAIL/);
  }
  const s = greenSummaries(2);
  s[1].results[0].verdict = 'NOT RUN';
  assert.equal(aggregateShards(ALL, 2, s).ok, false);
});

test('aggregate: a missing shard summary, or too few/too many, fails', () => {
  const s = greenSummaries(2);
  s[1] = null;
  assert.match(aggregateShards(ALL, 2, s).problems.join('\n'), /no summary\.json/);
  assert.equal(aggregateShards(ALL, 2, greenSummaries(2).slice(0, 1)).ok, false);
  assert.equal(aggregateShards(ALL, 2, [...greenSummaries(2), greenSummaries(2)[0]]).ok, false);
  assert.equal(aggregateShards(ALL, 2, undefined).ok, false);
});

test('aggregate: a journey that ran nowhere fails (dropped from its shard)', () => {
  const s = greenSummaries(2);
  s[0].results.pop();
  const r = aggregateShards(ALL, 2, s);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /ran 0 times/);
});

test('aggregate: a shard that ignored JOURNEY_SHARD (ran the whole suite) fails', () => {
  const s = greenSummaries(2);
  s[0] = { partial: false, suite: 'main', shard: null, results: ALL.map(pass) };
  const r = aggregateShards(ALL, 2, s);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /JOURNEY_SHARD was not applied/);
  assert.match(r.problems.join('\n'), /ran 2 times/);
});

test('aggregate: wrong shard label, a partial run, or a foreign journey fails', () => {
  let s = greenSummaries(2);
  s[1].shard = { index: 1, total: 2 };
  assert.equal(aggregateShards(ALL, 2, s).ok, false);
  s = greenSummaries(2);
  s[0].partial = true;
  assert.match(aggregateShards(ALL, 2, s).problems.join('\n'), /PARTIAL/);
  s = greenSummaries(2);
  s[0].results.push(pass('j99-stranger'));
  assert.match(aggregateShards(ALL, 2, s).problems.join('\n'), /not in the suite/);
  s = greenSummaries(2);
  const moved = s[0].results.shift();
  s[1].results.push(moved);
  assert.match(aggregateShards(ALL, 2, s).problems.join('\n'), /assignment is/);
});

// ---- aggregate.mjs CLI (what the required CI job runs) -------------------------------------
function layout(n, summaries, { retried = [], attempt = 1, dir = mkdtempSync(join(tmpdir(), 'journey-agg-')) } = {}) {
  summaries.forEach((s, k) => {
    if (!s && !retried[k]) return; // a shard job that did not run in this attempt uploads nothing
    const d = join(dir, `browser-journeys-evidence-shard-${k + 1}-of-${n}-attempt-${attempt}`);
    mkdirSync(d, { recursive: true });
    if (s) writeFileSync(join(d, 'summary.json'), JSON.stringify(s));
    if (retried[k]) {
      mkdirSync(join(d, 'attempt-2'), { recursive: true });
      writeFileSync(join(d, 'attempt-2', 'summary.json'), JSON.stringify(retried[k]));
    }
  });
  return dir;
}
const cli = (args) => spawnSync(process.execPath, [AGG, ...args], { encoding: 'utf8' });
const OK_ARGS = (dir, attempt = 1) => ['--total', '2', '--dir', dir, '--needs-result', 'success', '--sha', SHA, '--run-attempt', String(attempt)];

test('aggregate.mjs: green shards -> exit 0 and a summary.md; needs-result other than success -> exit 1', () => {
  const dir = layout(2, greenSummaries(2));
  assert.equal(cli(['--total', '2', '--dir', dir, '--needs-result', 'success']).status, 0);
  assert.match(readFileSync(join(dir, 'summary.md'), 'utf8'), /GREEN/);
  for (const r of ['failure', 'cancelled', 'skipped', '']) {
    assert.equal(cli(['--total', '2', '--dir', dir, '--needs-result', r]).status, 1, r);
  }
});

test('aggregate.mjs: a red shard -> exit 1; a missing shard dir -> exit 1; bad usage -> exit 2', () => {
  const red = greenSummaries(2);
  red[1].results[0].verdict = 'FAIL';
  assert.equal(cli(['--total', '2', '--dir', layout(2, red), '--needs-result', 'success']).status, 1);
  assert.equal(cli(['--total', '2', '--dir', layout(2, [greenSummaries(2)[0], null]), '--needs-result', 'success']).status, 1);
  assert.equal(cli(['--total', '3', '--dir', layout(2, greenSummaries(2)), '--needs-result', 'success']).status, 1);
  assert.equal(cli(['--dir', '/tmp']).status, 2);
});

test('aggregate.mjs: a retried shard is judged on attempt 2 (red then green = green; green attempt 1 never masks a red attempt 2)', () => {
  const g = greenSummaries(2);
  const red1 = structuredClone(g[0]);
  red1.results[0].verdict = 'FAIL';
  let dir = layout(2, [red1, g[1]], { retried: [g[0]] });
  let out = cli(['--total', '2', '--dir', dir, '--needs-result', 'success']);
  assert.equal(out.status, 0, out.stdout);
  assert.match(readFileSync(join(dir, 'summary.md'), 'utf8'), /RETRIED/);
  dir = layout(2, [red1, g[1]], { retried: [red1] });
  assert.equal(cli(['--total', '2', '--dir', dir, '--needs-result', 'success']).status, 1);
});

test('run.mjs reads JOURNEY_SHARD and records the shard in summary.json', () => {
  const src = readFileSync(RUN, 'utf8');
  assert.match(src, /^const shard = parseShard\(process\.env\.JOURNEY_SHARD\);$/m);
  assert.equal((src.match(/\bshard = /g) ?? []).length, 1, 'shard is assigned once, from JOURNEY_SHARD');
  // (at runtime the aggregator also catches it: a summary without the shard label fails aggregateShards)
  assert.match(src, /selectJourneys\(suite, process\.argv\.slice\(2\), shard\)/);
  assert.match(src, /JSON\.stringify\(\{ partial, suite, shard, \.\.\.runIdentity\(process\.env\), results \}/);
  // a malformed JOURNEY_SHARD aborts before any browser or stack is touched
  const r = spawnSync(process.execPath, ['-e', `import('${new URL('../journeys/shard.mjs', import.meta.url)}').then(m=>m.parseShard(process.env.JOURNEY_SHARD))`], {
    env: { ...process.env, JOURNEY_SHARD: 'x' }, encoding: 'utf8',
  });
  assert.notEqual(r.status, 0);
});

// ---- AG2 round 1 (s25a): gaps found by review mutants ------------------------------------------
test('aggregate: a summary with NO `partial` field is rejected (only partial === false counts)', () => {
  const s = greenSummaries(2);
  delete s[0].partial;
  const r = aggregateShards(ALL, 2, s);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /PARTIAL run \(or no `partial` field\)/);
  for (const v of [null, 0, '', 'false', undefined]) {
    const t = greenSummaries(2);
    t[1].partial = v;
    assert.equal(aggregateShards(ALL, 2, t).ok, false, String(v));
  }
});

test('aggregate: a shard label with the right index but the wrong TOTAL is rejected', () => {
  const s = greenSummaries(2);
  s[0].shard = { index: 1, total: 3 };
  const r = aggregateShards(ALL, 2, s);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /summary says shard 1\/3/);
  const t = greenSummaries(2);
  t[1].shard = { index: 2, total: 1 };
  assert.equal(aggregateShards(ALL, 2, t).ok, false);
});

test('runIdentity: GITHUB_SHA / GITHUB_RUN_ATTEMPT recorded; nulls outside Actions', () => {
  assert.deepEqual(runIdentity({ GITHUB_SHA: SHA, GITHUB_RUN_ATTEMPT: '3' }), { sha: SHA, run_attempt: 3 });
  assert.deepEqual(runIdentity({}), { sha: null, run_attempt: null });
  assert.deepEqual(runIdentity({ GITHUB_SHA: ' ', GITHUB_RUN_ATTEMPT: 'x' }), { sha: null, run_attempt: null });
  assert.deepEqual(runIdentity({ GITHUB_RUN_ATTEMPT: '0' }), { sha: null, run_attempt: null });
  assert.match(readFileSync(RUN, 'utf8'), /\.\.\.runIdentity\(process\.env\)/);
});

test('aggregate: a summary from another commit, or with no sha, is rejected when the run sha is given', () => {
  const s = greenSummaries(2);
  assert.equal(aggregateShards(ALL, 2, s, undefined, { sha: SHA }).ok, true);
  s[1].sha = 'b'.repeat(40);
  assert.match(aggregateShards(ALL, 2, s, undefined, { sha: SHA }).problems.join('\n'), /is for commit b{40}, not this run's/);
  const t = greenSummaries(2);
  delete t[0].sha;
  assert.equal(aggregateShards(ALL, 2, t, undefined, { sha: SHA }).ok, false);
});

test('aggregate: run_attempt must be an integer in 1..this run attempt', () => {
  assert.equal(aggregateShards(ALL, 2, greenSummaries(2, 2), undefined, { runAttempt: 2 }).ok, true);
  assert.equal(aggregateShards(ALL, 2, greenSummaries(2, 1), undefined, { runAttempt: 2 }).ok, true);
  assert.equal(aggregateShards(ALL, 2, greenSummaries(2, 3), undefined, { runAttempt: 2 }).ok, false);
  for (const a of [0, null, '1', 1.5]) {
    const s = greenSummaries(2);
    s[0].run_attempt = a;
    assert.equal(aggregateShards(ALL, 2, s, undefined, { runAttempt: 2 }).ok, false, String(a));
  }
});

test('aggregate.mjs: --sha mismatch fails; bad --sha / --run-attempt is a usage error', () => {
  const dir = layout(2, greenSummaries(2));
  assert.equal(cli(OK_ARGS(dir)).status, 0);
  const other = cli(['--total', '2', '--dir', dir, '--needs-result', 'success', '--sha', 'c'.repeat(40), '--run-attempt', '1']);
  assert.equal(other.status, 1);
  assert.match(other.stdout, /not this run's c{40}/);
  assert.equal(cli(['--total', '2', '--dir', dir, '--sha', 'nothex']).status, 2);
  assert.equal(cli(['--total', '2', '--dir', dir, '--run-attempt', '0']).status, 2);
});

test('aggregate.mjs: the LATEST run attempt per shard is judged (a red re-run is never masked by an older green artifact)', () => {
  // attempt 1: both shards green. attempt 2 ("Re-run failed jobs"): shard 2 re-ran and went red.
  const dir = layout(2, greenSummaries(2, 1), { attempt: 1 });
  const red2 = greenSummaries(2, 2)[1];
  red2.results[0].verdict = 'FAIL';
  layout(2, [null, red2], { attempt: 2, dir });
  const out = cli(OK_ARGS(dir, 2));
  assert.equal(out.status, 1, out.stdout);
  assert.match(out.stdout, /shard 2\/2: judged run attempt 2; older attempt\(s\) 1 ignored/);
  // and a green re-run over a red first attempt is green
  const dir2 = layout(2, [greenSummaries(2, 1)[0], red2], { attempt: 1 });
  layout(2, [null, greenSummaries(2, 2)[1]], { attempt: 2, dir: dir2 });
  // dir2 attempt-1 shard 2 summary says run_attempt 2 (red2) -- irrelevant: attempt 2 is judged
  const o2 = cli(OK_ARGS(dir2, 2));
  assert.equal(o2.status, 0, o2.stdout);
});

test('aggregate.mjs: an artifact from a LATER attempt than --run-attempt is ignored, and a summary/artifact attempt mismatch fails', () => {
  const dir = layout(2, greenSummaries(2, 1), { attempt: 1 });
  layout(2, greenSummaries(2, 3), { attempt: 3, dir });
  const out = cli(OK_ARGS(dir, 1));
  assert.equal(out.status, 0, out.stdout);
  assert.match(out.stdout, /ignored browser-journeys-evidence-shard-1-of-2-attempt-3/);
  // artifact says attempt 2, summary says attempt 1: a copied/stale summary
  const bad = layout(2, greenSummaries(2, 1), { attempt: 2 });
  const o2 = cli(OK_ARGS(bad, 2));
  assert.equal(o2.status, 1);
  assert.match(o2.stdout, /does not match its artifact's attempt 2/);
  // an un-suffixed (pre-attempt) artifact name is not a shard result
  const legacy = mkdtempSync(join(tmpdir(), 'journey-agg-'));
  for (const [k, s] of greenSummaries(2).entries()) {
    mkdirSync(join(legacy, `browser-journeys-evidence-shard-${k + 1}-of-2`));
    writeFileSync(join(legacy, `browser-journeys-evidence-shard-${k + 1}-of-2`, 'summary.json'), JSON.stringify(s));
  }
  assert.equal(cli(OK_ARGS(legacy)).status, 1);
});

// PINNED BEHAVIOUR -- a decision for Jon, NOT changed by sharding. The single-runner job exited 0
// (engine.mjs runExitCode) on any verdict starting "PASS", including
// "PASS (partial: not-reached steps)". The aggregator accepts exactly the same set. Changing it
// changes what the REQUIRED check means: do it deliberately, by editing this test.
test('PINNED: "PASS (partial: not-reached steps)" is accepted, exactly as runExitCode accepts it', () => {
  const verdicts = ['PASS', 'PASS (partial: not-reached steps)', 'FAIL', 'NOT RUN', '', 'pass', undefined, 'PASSED'];
  for (const v of verdicts) {
    assert.equal(isPassingVerdict(v), runExitCode([{ verdict: v }], false) === 0, String(v));
  }
  assert.equal(isPassingVerdict('PASS (partial: not-reached steps)'), true);
  const s = greenSummaries(2);
  for (const sh of s) for (const r of sh.results) r.verdict = 'PASS (partial: not-reached steps)';
  assert.equal(aggregateShards(ALL, 2, s).ok, true);
  const dir = layout(2, s);
  const out = cli(OK_ARGS(dir));
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Accepted verdicts: `PASS` and `PASS \(partial: not-reached steps\)`/);
  // Every main-suite journey (17 since 30R added j15 to j17).
  assert.match(out.stdout, new RegExp(`\\*\\*Accepted with not-reached steps \\(${ALL.length}\\):\\*\\*`));
  assert.equal(ALL.length, 17);
});

test('aggregate.mjs: an EMPTY latest-attempt artifact (uploaded, no summary) fails -- never falls back to an older attempt', () => {
  const dir = layout(2, greenSummaries(2, 1), { attempt: 1 });
  mkdirSync(join(dir, 'browser-journeys-evidence-shard-2-of-2-attempt-2'));
  const out = cli(OK_ARGS(dir, 2));
  assert.equal(out.status, 1);
  assert.match(out.stdout, /shard 2\/2: no summary\.json/);
});

// ---- STRICT shard semantics (Jon, 2026-12-04) -------------------------------------------------
// The required check is green ONLY when every shard ran and passed. One shard that failed, was
// cancelled, was skipped, or left no summary.json makes the whole check RED -- never a partial pass
// on the shards that did report. These run the CLI exactly as ci.yml does (sha + run attempt given).
const strict = (dir, needs) => cli(['--total', '2', '--dir', dir, '--needs-result', needs, '--sha', SHA, '--run-attempt', '1']);
const redOut = (out, re) => {
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /— RED/);
  assert.doesNotMatch(out.stdout, /— GREEN/);
  if (re) assert.match(out.stdout, re);
};

test('STRICT: all shards ran and passed -> GREEN, exit 0', () => {
  const out = strict(layout(2, greenSummaries(2)), 'success');
  assert.equal(out.status, 0, out.stdout);
  assert.match(out.stdout, /— GREEN/);
});

test('STRICT: ONE shard missing (no artifact at all) -> RED, even with needs.result success and the other shard green', () => {
  for (const k of [0, 1]) {
    const s = greenSummaries(2);
    s[k] = null;
    redOut(strict(layout(2, s), 'success'), new RegExp(`shard ${k + 1}/2: no summary\\.json`));
  }
});

test('STRICT: ONE shard uploaded but produced no summary.json -> RED', () => {
  for (const k of [0, 1]) {
    const dir = layout(2, greenSummaries(2));
    rmSync(join(dir, `browser-journeys-evidence-shard-${k + 1}-of-2-attempt-1`, 'summary.json'));
    redOut(strict(dir, 'success'), new RegExp(`shard ${k + 1}/2: no summary\\.json`));
  }
});

test('STRICT: ONE shard failed -> RED, whatever needs.result says (shard job is continue-on-error)', () => {
  for (const k of [0, 1]) {
    const s = greenSummaries(2);
    s[k].results[0].verdict = 'FAIL';
    for (const needs of ['success', 'failure']) redOut(strict(layout(2, s), needs), /FAIL/);
  }
});

test('STRICT: ONE shard cancelled -> RED (no evidence from it, or green-looking evidence from the other only)', () => {
  for (const k of [0, 1]) {
    const s = greenSummaries(2);
    s[k] = null; // cancelled before its if: always() upload ran
    redOut(strict(layout(2, s), 'cancelled'), /result is "cancelled"/);
  }
  // even if every summary that exists is green, a cancelled shard job is never a pass
  redOut(strict(layout(2, greenSummaries(2)), 'cancelled'), /result is "cancelled", not "success"/);
});

// PR #612 R5 F2 (option a): ci.yml's "Mark this attempt's evidence dir" step writes
// .evidence/shard-started.txt right after checkout, so a shard attempt that fails in SETUP still
// uploads an artifact named for this attempt -- with the marker and no summary.json.
test('STRICT: a re-run shard that fails in setup (marker only, no summary.json) -> RED, never the older green attempt', () => {
  for (const k of [0, 1]) {
    const dir = layout(2, greenSummaries(2, 1), { attempt: 1 });
    const d = join(dir, `browser-journeys-evidence-shard-${k + 1}-of-2-attempt-2`);
    mkdirSync(d);
    writeFileSync(join(d, 'shard-started.txt'), `run_attempt=2 sha=${SHA} started=2026-12-04T00:00:00Z\n`);
    // the other shard re-ran green in attempt 2 ("Re-run all jobs")
    layout(2, greenSummaries(2, 2).map((s, j) => (j === k ? null : s)), { attempt: 2, dir });
    for (const needs of ['success', 'failure']) {
      const out = cli(['--total', '2', '--dir', dir, '--needs-result', needs, '--sha', SHA, '--run-attempt', '2']);
      redOut(out, new RegExp(`shard ${k + 1}/2: no summary\\.json`));
      assert.match(out.stdout, new RegExp(`shard ${k + 1}/2: judged run attempt 2; older attempt\\(s\\) 1 ignored`));
    }
  }
});

test('STRICT: shards skipped -> RED (needs.result skipped, no artifacts)', () => {
  redOut(strict(layout(2, [null, null]), 'skipped'), /result is "skipped", not "success"/);
  redOut(strict(layout(2, greenSummaries(2)), 'skipped'), /result is "skipped"/);
  // and a skipped shard whose result somehow reads success still has no summary
  const s = greenSummaries(2);
  s[1] = null;
  redOut(strict(layout(2, s), 'success'), /shard 2\/2: no summary\.json/);
});
