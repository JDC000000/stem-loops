#!/usr/bin/env node
// The CI aggregator for the sharded browser journeys -- what the REQUIRED check
// "Browser journeys (real Chromium)" actually runs. Node built-ins only (no pnpm install).
//
//   node journeys/aggregate.mjs --total N --dir DIR [--needs-result R] [--sha SHA] [--run-attempt A]
//
// DIR holds the downloaded shard artifacts, one directory each, named
//   browser-journeys-evidence-shard-<i>-of-<N>-attempt-<a>
// (<a> = github.run_attempt of the shard job that uploaded it). A "Re-run failed jobs" leaves the
// earlier attempts' artifacts on the run, so a shard can have several: the LATEST attempt (highest
// <a>, never above --run-attempt) is the one judged, and its summary.json must record that same
// run_attempt and --sha. Within that directory the shard's verdict is attempt-2/summary.json when
// the in-job retry fired, else summary.json.
// R is needs.browser-journeys-shard.result: anything but "success" fails as well.
//
// ACCEPTED VERDICTS (unchanged from the single-runner job, engine.mjs runExitCode): any verdict
// starting "PASS", INCLUDING "PASS (partial: not-reached steps)" -- a journey with passes, no
// fails and some steps not reached. The summary lists those journeys separately so they are seen.
// Writes DIR/summary.md and exits 0 only when shard.mjs aggregateShards() is ok.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIN_JOURNEYS } from './engine.mjs';
import { aggregateShards, partitionJourneys } from './shard.mjs';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const total = Number(arg('--total'));
const dir = arg('--dir');
const needsResult = arg('--needs-result');
const sha = arg('--sha');
const runAttemptRaw = arg('--run-attempt');
const runAttempt = runAttemptRaw === undefined ? undefined : Number(runAttemptRaw);
if (!Number.isInteger(total) || total < 1 || !dir
    || (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha))
    || (runAttempt !== undefined && !(Number.isInteger(runAttempt) && runAttempt >= 1))) {
  console.error('usage: aggregate.mjs --total N --dir DIR [--needs-result R] [--sha <40-hex>] [--run-attempt <n >= 1>]');
  process.exit(2);
}

const NAME_RE = /^browser-journeys-evidence-shard-([0-9]+)-of-([0-9]+)-attempt-([0-9]+)$/;
const found = new Map(); // shard index -> [{ attempt, base }]
const ignored = [];
for (const name of existsSync(dir) ? readdirSync(dir) : []) {
  const m = NAME_RE.exec(name);
  if (!m) continue;
  const [i, n, a] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (n !== total) { ignored.push(`${name} (shard count ${n}, not ${total})`); continue; }
  if (runAttempt !== undefined && a > runAttempt) { ignored.push(`${name} (attempt ${a} is after this run attempt ${runAttempt})`); continue; }
  if (!found.has(i)) found.set(i, []);
  found.get(i).push({ attempt: a, base: join(dir, name) });
}

const summaries = [];
const sources = [];
const notes = [];
const mismatched = [];
for (let i = 1; i <= total; i++) {
  const cands = (found.get(i) ?? []).sort((x, y) => y.attempt - x.attempt);
  const pick = cands[0];
  if (cands.length > 1) notes.push(`shard ${i}/${total}: judged run attempt ${pick.attempt}; older attempt(s) ${cands.slice(1).map((c) => c.attempt).join(', ')} ignored`);
  let parsed = null;
  let file = null;
  if (pick) {
    const a2 = join(pick.base, 'attempt-2', 'summary.json');
    const a1 = join(pick.base, 'summary.json');
    file = existsSync(a2) ? a2 : existsSync(a1) ? a1 : null;
    if (file) {
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
      } catch (e) {
        console.error(`shard ${i}/${total}: ${file} is not JSON: ${e.message}`);
      }
    }
    // the artifact name's attempt and the summary's own run_attempt must agree
    if (parsed && typeof parsed === 'object' && parsed.run_attempt !== pick.attempt) {
      mismatched.push(`shard ${i}/${total}: summary run_attempt ${parsed.run_attempt ?? '(none)'} does not match its artifact's attempt ${pick.attempt}`);
    }
  }
  summaries.push(parsed);
  sources.push(file ? `${file.slice(dir.length + 1)}${file.endsWith(join('attempt-2', 'summary.json')) ? ' (RETRIED in-job: attempt 1 was red)' : ''}` : '(missing)');
}

const res = aggregateShards([...MAIN_JOURNEYS], total, summaries, undefined, {
  ...(sha !== undefined ? { sha } : {}),
  ...(runAttempt !== undefined ? { runAttempt } : {}),
});
res.problems.push(...mismatched);
if (needsResult !== undefined && needsResult !== 'success') {
  res.problems.push(`needs.browser-journeys-shard.result is "${needsResult}", not "success"`);
}
res.ok = res.ok && res.problems.length === 0;

let assignment;
try {
  assignment = partitionJourneys([...MAIN_JOURNEYS], total);
} catch {
  assignment = [];
}
const partialPasses = res.rows.filter((r) => r.verdict !== 'PASS' && r.verdict.startsWith('PASS'));
const md = [
  `# Browser journeys — ${total} shard(s) — ${res.ok ? 'GREEN' : 'RED'}`,
  '',
  `Commit ${sha ?? '(not checked)'}; run attempt ${runAttempt ?? '(not checked)'}.`,
  'Accepted verdicts: `PASS` and `PASS (partial: not-reached steps)`, unchanged from the single-runner job (engine.mjs runExitCode). A not-reached step does NOT fail this check.',
  '',
  '| shard | assigned | summary used |',
  '|---|---|---|',
  ...Array.from({ length: total }, (_, k) => `| ${k + 1}/${total} | ${(assignment[k] ?? []).join(', ')} | ${sources[k]} |`),
  '',
  ...notes.map((e) => `- ${e}`),
  ...ignored.map((e) => `- ignored ${e}`),
  '',
  '| shard | journey | verdict |',
  '|---|---|---|',
  ...res.rows.map((r) => `| ${r.shard} | ${r.id} | ${r.verdict} |`),
  '',
  partialPasses.length
    ? `**Accepted with not-reached steps (${partialPasses.length}):** ${partialPasses.map((r) => r.id).join(', ')}`
    : 'No journey passed with not-reached steps.',
  '',
  ...(res.problems.length ? ['## Problems', ...res.problems.map((p) => `- ${p}`)] : ['No problems: every journey ran exactly once, on its shard, and passed.']),
  '',
].join('\n');
writeFileSync(join(dir, 'summary.md'), md);
console.log(md);
process.exit(res.ok ? 0 : 1);
