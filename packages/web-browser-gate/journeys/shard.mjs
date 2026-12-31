// Sharding for the browser journeys: which journeys run on which parallel CI runner, and the
// check that the runners' results add up to ONE full run. Pure: no Playwright, no fs, no
// globals read at import time, so test/journey-shard.test.mjs runs with plain `node --test`
// (no pnpm install) -- the CI aggregator job runs it before it judges the shards.
//
//   JOURNEY_SHARD   unset/blank = no sharding (the whole suite) | "i/N", 1 <= i <= N
//
// CI (.github/workflows/ci.yml): the matrix job `browser-journeys-shard` runs shard i/N on
// runner i; the job named "Browser journeys (real Chromium)" -- the REQUIRED status context --
// downloads every shard's summary.json and passes only when aggregateShards() says the shards
// ran every journey of the suite exactly once, each on the shard it belongs to, all PASS.

/**
 * Measured seconds per journey (the "▶ <id>" marks in the job log), median of 8 green runs of
 * the single-runner job on 2026-11-29/30: jobs 141554778914 141625908326
 * 141730444884 141916314508 142018535021 142026920852 142027777834 142033488278. Only the
 * BALANCE of the shards depends on these; correctness (every journey exactly once) does not.
 * A journey missing here gets DEFAULT_JOURNEY_WEIGHT_S.
 */
export const JOURNEY_WEIGHTS_S = Object.freeze({
  'j1-first-run': 104,
  'j2-anonymous': 10,
  'j3-job-states': 165,
  'j4-capacity': 4,
  'j5-account': 1,
  'j6-pricing': 1,
  'j7-mobile': 19,
  'j8-a11y': 14,
  'j9-demo-signed-out': 25,
  'j10-link-signin-first': 4,
  // 30V: 16 s with the three delete walks, on a local stack (the 34 older checks took 2 s in CI).
  'j11-library': 18,
  'j12-set-lists': 33,
  'j13-retry': 7,
  // #603: measured on its own single-runner job 142192821382 (2026-11-30, "▶ j14-admin-404"
  // 21:34:23.4 -> summary 21:34:24.3): under 1 s, rounded up.
  'j14-admin-404': 1,
  // 30R: measured on a local stack, not yet in CI. Replace with the job log's numbers.
  'j15-sign-up': 17,
  'j16-buy-and-cancel': 10,
  'j17-share-set': 25,
});
export const DEFAULT_JOURNEY_WEIGHT_S = 30;

/**
 * The verdicts the required check accepts: exactly what engine.mjs runExitCode() has always
 * accepted for the single-runner job -- any verdict starting "PASS", which INCLUDES
 * "PASS (partial: not-reached steps)" (lib.mjs: a journey with passes, no fails and some steps
 * not reached). Sharding does not change that meaning; tightening it is a decision for Jon
 * (test/journey-shard.test.mjs pins it, so a change has to be deliberate).
 */
export function isPassingVerdict(verdict) {
  return typeof verdict === 'string' && verdict.startsWith('PASS');
}

/** `JOURNEY_SHARD` -> null (no sharding) or { index, total } (1-based). Anything malformed throws. */
export function parseShard(raw) {
  const v = typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw);
  if (v === '') return null;
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(v);
  if (!m) throw new Error(`JOURNEY_SHARD must look like "i/N" (1-based, e.g. "1/2"); got "${raw}"`);
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (index > total) throw new Error(`JOURNEY_SHARD index ${index} is greater than the shard count ${total}`);
  return { index, total };
}

/**
 * Partition `ids` into `total` shards: greedy longest-first onto the least-loaded shard (ties:
 * suite order, then the lowest shard), each shard then listed in SUITE order. Deterministic, so
 * every runner -- and the aggregator -- computes the same partition independently. Every id
 * lands in exactly one shard by construction; total = 1 is the whole suite. A shard count
 * above the number of journeys would leave a shard empty, and an empty shard is a runner that
 * proves nothing, so it throws.
 */
export function partitionJourneys(ids, total, weights = JOURNEY_WEIGHTS_S) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`shard count must be a positive integer; got ${total}`);
  if (new Set(ids).size !== ids.length) throw new Error('journey ids must be unique');
  if (total > ids.length) throw new Error(`cannot split ${ids.length} journeys into ${total} non-empty shards`);
  const w = (id) => (Object.hasOwn(weights, id) && Number.isFinite(weights[id]) ? weights[id] : DEFAULT_JOURNEY_WEIGHT_S);
  const order = ids.map((id, pos) => ({ id, pos, w: w(id) })).sort((a, b) => b.w - a.w || a.pos - b.pos);
  const load = Array(total).fill(0);
  const owner = new Map();
  for (const j of order) {
    let best = 0;
    for (let s = 1; s < total; s++) if (load[s] < load[best]) best = s;
    load[best] += j.w;
    owner.set(j.id, best);
  }
  const shards = Array.from({ length: total }, () => []);
  for (const id of ids) shards[owner.get(id)].push(id);
  return shards;
}

/** The ids shard { index, total } runs, in suite order. */
export function shardOf(ids, shard, weights = JOURNEY_WEIGHTS_S) {
  return partitionJourneys(ids, shard.total, weights)[shard.index - 1];
}

/**
 * Judge the shards of one CI run. `summaries[k]` is the parsed summary.json the runner of shard
 * k+1 left (attempt 2's when it retried), or null when it left none. Returns { ok, problems,
 * rows }. ok only when: exactly `total` summaries, each a full run (`partial` is exactly false)
 * of the shard it names (index AND total), every shard 1..total present once, every journey of
 * `all` run exactly once and on the shard partitionJourneys() assigns it to, and every verdict
 * accepted by isPassingVerdict().
 *
 * `expect.sha` (the run's GITHUB_SHA): when given, every summary must record that sha -- a
 * summary from another commit (an artifact left by an earlier attempt or run) never counts.
 * `expect.runAttempt` (the run's GITHUB_RUN_ATTEMPT): when given, every summary must record a
 * positive integer run_attempt no later than it.
 */
export function aggregateShards(all, total, summaries, weights = JOURNEY_WEIGHTS_S, expect = {}) {
  const problems = [];
  const rows = [];
  let expected;
  try {
    expected = partitionJourneys([...all], total, weights);
  } catch (e) {
    return { ok: false, problems: [String(e.message ?? e)], rows };
  }
  if (!Array.isArray(summaries) || summaries.length !== total) {
    return { ok: false, problems: [`expected ${total} shard summaries, got ${Array.isArray(summaries) ? summaries.length : 'none'}`], rows };
  }
  const seen = new Map();
  summaries.forEach((s, k) => {
    const label = `shard ${k + 1}/${total}`;
    if (!s || typeof s !== 'object') {
      problems.push(`${label}: no summary.json (the shard did not finish a run)`);
      return;
    }
    const sh = s.shard;
    if (!sh || sh.index !== k + 1 || sh.total !== total) {
      problems.push(`${label}: summary says shard ${sh ? `${sh.index}/${sh.total}` : '(none)'} -- JOURNEY_SHARD was not applied as ${k + 1}/${total}`);
    }
    if (s.partial !== false) problems.push(`${label}: a PARTIAL run (or no \`partial\` field) is not a shard result`);
    if (expect.sha !== undefined && s.sha !== expect.sha) {
      problems.push(`${label}: summary is for commit ${s.sha ?? '(none)'}, not this run's ${expect.sha}`);
    }
    if (expect.runAttempt !== undefined) {
      const a = s.run_attempt;
      if (!Number.isInteger(a) || a < 1 || a > expect.runAttempt) {
        problems.push(`${label}: summary run_attempt ${a ?? '(none)'} is not an attempt of this run (1..${expect.runAttempt})`);
      }
    }
    const results = Array.isArray(s.results) ? s.results : [];
    const ids = results.map((r) => r?.id);
    const want = expected[k];
    if (JSON.stringify(ids) !== JSON.stringify(want)) {
      problems.push(`${label}: ran [${ids.join(', ')}] but its assignment is [${want.join(', ')}]`);
    }
    for (const r of results) {
      const id = r?.id;
      seen.set(id, (seen.get(id) ?? 0) + 1);
      const verdict = typeof r?.verdict === 'string' ? r.verdict : '(none)';
      rows.push({ shard: k + 1, id, verdict });
      if (!isPassingVerdict(verdict)) problems.push(`${label}: ${id} ${verdict}`);
    }
  });
  for (const id of all) {
    const n = seen.get(id) ?? 0;
    if (n !== 1) problems.push(`${id}: ran ${n} times across the shards (need exactly 1)`);
  }
  for (const id of seen.keys()) if (!all.includes(id)) problems.push(`${id}: not in the suite`);
  return { ok: problems.length === 0, problems, rows };
}

/**
 * { sha, run_attempt } of the CI run this process is in (GITHUB_SHA / GITHUB_RUN_ATTEMPT, set by
 * the Actions runner); nulls outside Actions. run.mjs writes it into summary.json so the
 * aggregator can refuse a summary from another commit or a later attempt.
 */
export function runIdentity(env = {}) {
  const sha = typeof env.GITHUB_SHA === 'string' && env.GITHUB_SHA.trim() ? env.GITHUB_SHA.trim() : null;
  const n = Number(env.GITHUB_RUN_ATTEMPT);
  return { sha, run_attempt: Number.isInteger(n) && n >= 1 ? n : null };
}
