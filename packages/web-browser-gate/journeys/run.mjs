#!/usr/bin/env node
// Runner for the browser journeys. Not part of `pnpm test` (CI's glob is test/*.test.mjs).
//
//   node journeys/run.mjs                 # every journey, in order
//   node journeys/run.mjs j1 j5           # a subset, by id prefix
//   JOURNEY_BROWSER=webkit node journeys/run.mjs      # the iPhone (WebKit) suite
//   JOURNEY_SUITE=ios node journeys/run.mjs           # the iPhone suite on Chromium (logic proof)
//   JOURNEY_SHARD=1/2 node journeys/run.mjs           # CI: this runner's shard of the suite (shard.mjs)
//
// Needs a running LOCAL stack and the JOURNEY_* environment described in lib.mjs.
// Writes <JOURNEY_EVIDENCE_DIR>/summary.json and summary.md. Exit code 0 only when every
// selected journey ran and none failed; a subset run says "PARTIAL RUN" in the summary. A
// journey that is NOT RUN (no pass, no fail) also exits 1 (engine.mjs runExitCode).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSuite, runExitCode, selectJourneys } from './engine.mjs';
import { parseShard, runIdentity } from './shard.mjs';
import { closeBrowser, CSP_ENFORCED, ENGINE, EVIDENCE } from './lib.mjs';

// The journey lists live in engine.mjs: `main` (the real-Chromium CI suite, unchanged) and
// `ios` (iPhone-profile player journeys; the default suite when JOURNEY_BROWSER=webkit).
const suite = resolveSuite(process.env, ENGINE);
const shard = parseShard(process.env.JOURNEY_SHARD);
const { selected, partial } = selectJourneys(suite, process.argv.slice(2), shard);
const shardLabel = shard ? `${shard.index}/${shard.total}` : null;
console.log(`engine=${ENGINE} suite=${suite}${shard ? ` shard=${shardLabel}` : ''} journeys=${selected.join(',') || '(none)'}`);
mkdirSync(EVIDENCE, { recursive: true });

if (!process.env.JOURNEY_AUDIO || !existsSync(process.env.JOURNEY_AUDIO)) {
  // Generated, never committed (AGENTS.md: no audio outside fixtures/): ~40 s at 120 BPM —
  // a kick on every beat, a bass note per bar and a sustained C-major triad, enough for the
  // extractor's 8-bar minimum and for the chord stage.
  const out = join(EVIDENCE, 'journey-song-40s-120bpm.mp3');
  execFileSync('ffmpeg', [
    '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*55*t)*exp(-30*mod(t,0.5))':d=40:s=44100",
    '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*65.41*t)*lt(mod(t,2),1.6)':d=40:s=44100",
    '-f', 'lavfi', '-i', "aevalsrc='0.12*(sin(2*PI*261.63*t)+sin(2*PI*329.63*t)+sin(2*PI*392*t))':d=40:s=44100",
    '-filter_complex', 'amix=inputs=3:normalize=0', '-ac', '2', '-b:a', '192k', out,
  ]);
  process.env.JOURNEY_AUDIO = out;
}

const results = [];
for (const id of selected) {
  console.log(`\n▶ ${id}`);
  const mod = await import(`./${id}.mjs`);
  try {
    results.push(await mod.default());
  } catch (e) {
    results.push({ id, verdict: 'FAIL', steps: [{ name: 'crashed', status: 'fail', detail: String(e) }] });
  }
  // A fresh browser per journey: after j7's touch/mobile contexts, j8's file-chooser
  // interception stopped firing in the same browser (reproduced j7→j8; j8 alone passes).
  await closeBrowser();
}
await closeBrowser();

const failed = results.filter((r) => !r.verdict.startsWith('PASS'));
const md = [
  `# Browser journeys — ${new Date().toISOString()}`,
  '',
  partial ? `**PARTIAL RUN** (${selected.join(', ')}) — not a full result.`
    : shard ? `Shard ${shardLabel} of a full run (${selected.join(', ')}); the "Browser journeys (real Chromium)" job checks the shards add up.` : 'Full run.',
  `Engine: ${ENGINE}; suite: ${suite}.`,
  `${CSP_ENFORCED ? 'CSP enforced.' : 'CSP bypassed for loopback mock hosts (`bypassCSP: true`).'} Session by cookie injection, except where a journey says it used the forms.`,
  '',
  '| journey | verdict | pass | fail | not reached |',
  '|---|---|---|---|---|',
  ...results.map((r) => {
    const c = (s) => r.steps.filter((x) => x.status === s).length;
    return `| ${r.id} | ${r.verdict} | ${c('pass')} | ${c('fail')} | ${c('not-reached')} |`;
  }),
  '',
  ...results.flatMap((r) => [
    `## ${r.id}`,
    ...r.steps.map((s) => `- **${s.status.toUpperCase()}** ${s.name}${s.detail ? ` — ${s.detail}` : ''}`),
    ...(r.notes ?? []).map((n) => `- note: ${n}`),
    ...((r.console_errors ?? []).length ? [`- console errors: ${r.console_errors.length} (see result.json)`] : []),
    '',
  ]),
].join('\n');
writeFileSync(join(EVIDENCE, 'summary.md'), md);
writeFileSync(join(EVIDENCE, 'summary.json'), JSON.stringify({ partial, suite, shard, ...runIdentity(process.env), results }, null, 2));
console.log(`\n${results.length} journeys, ${failed.length} failed${partial ? ' (PARTIAL RUN)' : ''}${shard ? ` (shard ${shardLabel})` : ''}. Summary: ${join(EVIDENCE, 'summary.md')}`);
process.exit(runExitCode(results, partial));
