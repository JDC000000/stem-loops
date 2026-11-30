#!/usr/bin/env node
// The CI aggregator for the sharded browser journeys -- what the REQUIRED check
// "Browser journeys (real Chromium)" actually runs. Node built-ins only (no pnpm install).
//
//   node journeys/aggregate.mjs --total N --dir DIR [--needs-result R]
//
// DIR holds one directory per shard, browser-journeys-evidence-shard-<i>-of-<N>/ (the shard's
// uploaded .evidence/, as actions/download-artifact lays it out). Each shard's verdict is its
// attempt-2/summary.json when the shard retried, else its summary.json. R is
// needs.browser-journeys-shard.result: anything but "success" fails as well, so a shard that
// was cancelled or skipped, or that failed after writing a green summary, can never read green.
// Writes DIR/summary.md and exits 0 only when shard.mjs aggregateShards() is ok.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
if (!Number.isInteger(total) || total < 1 || !dir) {
  console.error('usage: aggregate.mjs --total N --dir DIR [--needs-result R]');
  process.exit(2);
}

const shardDirName = (i, n) => `browser-journeys-evidence-shard-${i}-of-${n}`;

const summaries = [];
const sources = [];
for (let i = 1; i <= total; i++) {
  const base = join(dir, shardDirName(i, total));
  const a2 = join(base, 'attempt-2', 'summary.json');
  const a1 = join(base, 'summary.json');
  const file = existsSync(a2) ? a2 : existsSync(a1) ? a1 : null;
  let parsed = null;
  if (file) {
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      parsed = null;
      console.error(`shard ${i}/${total}: ${file} is not JSON: ${e.message}`);
    }
  }
  summaries.push(parsed);
  sources.push(file ? `${file.slice(dir.length + 1)}${file === a2 ? ' (RETRIED: attempt 1 was red)' : ''}` : '(missing)');
}

const res = aggregateShards([...MAIN_JOURNEYS], total, summaries);
if (needsResult !== undefined && needsResult !== 'success') {
  res.problems.push(`needs.browser-journeys-shard.result is "${needsResult}", not "success"`);
  res.ok = false;
}

let assignment;
try {
  assignment = partitionJourneys([...MAIN_JOURNEYS], total);
} catch {
  assignment = [];
}
const md = [
  `# Browser journeys — ${total} shard(s) — ${res.ok ? 'GREEN' : 'RED'}`,
  '',
  '| shard | assigned | summary used |',
  '|---|---|---|',
  ...Array.from({ length: total }, (_, k) => `| ${k + 1}/${total} | ${(assignment[k] ?? []).join(', ')} | ${sources[k]} |`),
  '',
  '| shard | journey | verdict |',
  '|---|---|---|',
  ...res.rows.map((r) => `| ${r.shard} | ${r.id} | ${r.verdict} |`),
  '',
  ...(res.problems.length ? ['## Problems', ...res.problems.map((p) => `- ${p}`)] : ['No problems: every journey ran exactly once, on its shard, and passed.']),
  '',
].join('\n');
writeFileSync(join(dir, 'summary.md'), md);
console.log(md);
process.exit(res.ok ? 0 : 1);
