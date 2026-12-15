// /admin/kpi aggregates: beta health and growth, COUNTS ONLY.
//
// Read-only by construction: every statement runs inside one transaction opened with
// `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY` (one consistent snapshot; any
// write would fail in Postgres). No statement returns an email, a song title, a link, a file
// name or a user id: only counts, medians, plan codes, error codes and klangio cycle dates.
//
// Bounded: SET LOCAL statement_timeout (STATEMENT_TIMEOUT_MS) right after the SET TRANSACTION, so a
// slow aggregate or a lock wait fails with 57014 and the page says "Timed out" instead of
// holding one of the shared pool's connections for as long as the query runs. The aggregates
// (nine, plus the #915 plan-column check and, once migration 048 is applied, the plan split)
// together also share one TOTAL_DEADLINE_MS budget (see below).
//
// Every window is relative to `now` (a parameter, so tests are deterministic): "24h" means
// now - 24 h < created_at <= now, "7d" means now - 7 days < created_at <= now.
//
// RETENTION CAVEAT (shown on the page). The worker's sweep DELETES a job once its retention
// ends (Free: 24 h after creation). Kept traces of a swept job:
//   * a `done` job of a signed-in user leaves a `library_entries` row (input_kind,
//     first_created_at = jobs.created_at); it is counted here as `expired`;
//   * a job referenced by a ledger row (chord_edits, credit_consumption) is ANONYMISED, not
//     deleted (client_ip_hash = 'purged'), keeping status, user_id and job_events.
// A swept FAILED job, or a swept job without an account, leaves nothing. So the 24 h window is
// complete and the 7 d failed count is a LOWER bound.
import { JOB_RETAINED_UNTIL_SQL } from '@/lib/retention';

type Query = (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
export type KpiDb = { tx: <T>(fn: (c: { query: Query }) => Promise<T>) => Promise<T> };

export const READ_ONLY_TX = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY';
/** Every statement of the page's transaction is cancelled after this long (Postgres 57014). */
export const STATEMENT_TIMEOUT_MS = 5000;
/** Second statement of the transaction: SET LOCAL, so the pooled connection gets it back unset. */
export const STATEMENT_TIMEOUT_SQL = `SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`;
/** Postgres `query_canceled`: what a statement past statement_timeout fails with. */
export const QUERY_CANCELED = '57014';
/**
 * TOTAL budget for all the aggregates. statement_timeout alone is per statement, so eleven slow
 * statements could hold a pooled connection for 11 x 5 s. Before each aggregate the remaining
 * budget is checked: none left, the load fails with 57014 without running it; less than
 * STATEMENT_TIMEOUT_MS left, that statement's timeout is lowered to what is left (SET LOCAL), so
 * Postgres itself cancels it at the deadline. A fast load never issues the extra SET.
 */
export const TOTAL_DEADLINE_MS = 10000;

/** The error loadKpis throws when the total budget is spent: the same code Postgres uses. */
export function deadlineError(): Error & { code: string } {
  return Object.assign(new Error(`KPI load exceeded its ${TOTAL_DEADLINE_MS} ms total deadline`), {
    code: QUERY_CANCELED,
  });
}

/** True for the error a statement cancelled by statement_timeout throws. */
export function isStatementTimeout(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === QUERY_CANCELED;
}
export const PURGED_MARKER = 'purged';

export type Window = '24h' | '7d';
export type Source = 'link' | 'file';
export type Final = 'done' | 'failed' | 'expired' | 'in_flight';

export type SongWindow = {
  created: number;
  bySource: Record<Source, number>;
  byFinal: Record<Final, number>;
  /** failed / (done + failed + expired); null when that denominator is 0. */
  failureRate: number | null;
  /** Median seconds from job creation to the uploading/completed event; null with no sample. */
  medianSecondsToDone: number | null;
};

/** Weekly practising users. `null` = the practice events are not queryable yet. */
export type PracticeSource = (now: Date) => Promise<number | null>;

/**
 * THE SEAM for weekly practising users. Since #605 (migration 046) the practice events are
 * stored in public.practice_events, but this page does not read them yet (#650): the north star
 * is "a play session of 5+ minutes in a week", and the rows carry no session id, so a session
 * has to be derived from the gaps between one visitor's play_minutes rows (flushed every 30 s).
 * When that query lands, pass it as the PracticeSource to loadKpis (or replace this default)
 * and the page shows the number instead of "Pending events".
 */
export const pendingPracticeSource: PracticeSource = async () => null;

/** Allowance debits of one input kind: the 24 h and 7 d counts and how many were restored (7 d). */
export type DebitSplit = { debits24h: number; debits7d: number; restored7d: number };

/** Label for debits with no recorded plan (rows before migration 048, or no entitlements row). */
export const UNKNOWN_PLAN = 'unknown';
/** Allowance debits recorded under one plan (job_allowance_debits.plan_code, migration 048). */
export type PlanDebitSplit = DebitSplit & { plan: string };

export type Kpis = {
  now: string;
  users: { total: number; new24h: number; new7d: number };
  songs: Record<Window, SongWindow>;
  activation: { users: number; activated: number; share: number | null; inFirstWeek: number };
  practice: { weeklyPractisingUsers: number | null };
  usage: {
    setListsTotal: number;
    setLists7d: number;
    setListSongsTotal: number;
    loopRequests7d: number;
    loopsCut7d: number;
    chordEditsTotal: number;
    chordEdits7d: number;
  };
  cost: {
    debits24h: number;
    debits7d: number;
    trialDebits7d: number;
    restored7d: number;
    /**
     * The same three figures split by INPUT KIND (jobs.input_kind via job_id; same link/file
     * vocabulary as the songs table). Each pair sums to the total above.
     */
    debitsBySource: Record<Source, DebitSplit>;
    /**
     * The same three figures split by the PLAN recorded at debit time
     * (job_allowance_debits.plan_code, migration 048, #915): one entry per plan with a debit in
     * the 7 d window, cheapest plan first, `unknown` (plan not recorded) last. The entries sum to
     * the totals above. null = migration 048 is not applied on this database (no plan_code
     * column): the page shows the unsplit rows only.
     */
    debitsByPlan: PlanDebitSplit[] | null;
    klangio: { cycleStart: string; count: number }[];
    plans: { code: string; liveSubscriptions: number }[];
  };
  errors: { failed7dByCode: { code: string; count: number }[] };
};

// ─── SQL ────────────────────────────────────────────────────────────────────────────────

export const USERS_SQL = `
SELECT count(*)::int AS total,
  count(*) FILTER (WHERE created_at > $1::timestamptz - interval '24 hours')::int AS new24h,
  count(*) FILTER (WHERE created_at > $1::timestamptz - interval '7 days')::int AS new7d
FROM public.users
WHERE deleted_at IS NULL AND created_at <= $1::timestamptz`;

/**
 * Every song created in the last 7 days, one row per (source, final, in24h) with its count.
 * Live (and anonymised) jobs come from `jobs`; swept done songs of signed-in users from
 * `library_entries`, minus any entry whose job survived as an anonymised shell (same user and
 * exact created_at), which the jobs half already counts.
 */
export const SONGS_SQL = `
WITH j AS (
  SELECT CASE WHEN jobs.input_kind = 'upload' THEN 'file' ELSE 'link' END AS source,
    CASE
      WHEN jobs.status = 'failed' THEN 'failed'
      WHEN jobs.status = 'done' AND (jobs.client_ip_hash = '${PURGED_MARKER}'
        OR ${JOB_RETAINED_UNTIL_SQL} <= $1::timestamptz) THEN 'expired'
      WHEN jobs.status = 'done' THEN 'done'
      ELSE 'in_flight'
    END AS final,
    jobs.created_at
  FROM public.jobs
  WHERE NOT jobs.is_demo
    AND jobs.created_at > $1::timestamptz - interval '7 days'
    AND jobs.created_at <= $1::timestamptz
  UNION ALL
  SELECT CASE WHEN le.input_kind = 'upload' THEN 'file' ELSE 'link' END, 'expired', le.first_created_at
  FROM public.library_entries le
  WHERE le.first_created_at > $1::timestamptz - interval '7 days'
    AND le.first_created_at <= $1::timestamptz
    AND NOT EXISTS (SELECT 1 FROM public.jobs s
                    WHERE s.user_id = le.user_id AND s.created_at = le.first_created_at)
)
SELECT source, final, (created_at > $1::timestamptz - interval '24 hours') AS in24h, count(*)::int AS n
FROM j GROUP BY 1, 2, 3`;

/** Median seconds from creation to the uploading/completed event, per window. */
export const MEDIAN_SQL = `
WITH d AS (
  SELECT jobs.created_at,
    extract(epoch FROM (
      SELECT max(e.created_at) FROM public.job_events e
      WHERE e.job_id = jobs.id AND e.stage = 'uploading' AND e.phase = 'completed'
    ) - jobs.created_at)::float8 AS secs
  FROM public.jobs
  WHERE NOT jobs.is_demo AND jobs.status = 'done'
    AND jobs.created_at > $1::timestamptz - interval '7 days'
    AND jobs.created_at <= $1::timestamptz
)
SELECT
  percentile_cont(0.5) WITHIN GROUP (ORDER BY secs)
    FILTER (WHERE created_at > $1::timestamptz - interval '24 hours') AS m24h,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS m7d
FROM d WHERE secs IS NOT NULL`;

/**
 * Activation: a user (not deleted, signed up by now) with at least one completed song made
 * within 7 days of signup. A live job counts by its completion time (uploading/completed
 * event, else its creation); a swept song by its library entry's creation time.
 */
export const ACTIVATION_SQL = `
SELECT count(*)::int AS users,
  count(*) FILTER (WHERE
    EXISTS (
      SELECT 1 FROM public.jobs j
      WHERE j.user_id = u.id AND NOT j.is_demo AND j.status = 'done'
        AND COALESCE((SELECT max(e.created_at) FROM public.job_events e
                      WHERE e.job_id = j.id AND e.stage = 'uploading' AND e.phase = 'completed'),
                     j.created_at) <= u.created_at + interval '7 days')
    OR EXISTS (
      SELECT 1 FROM public.library_entries le
      WHERE le.user_id = u.id AND le.first_created_at <= u.created_at + interval '7 days')
  )::int AS activated,
  count(*) FILTER (WHERE u.created_at > $1::timestamptz - interval '7 days')::int AS in_first_week
FROM public.users u
WHERE u.deleted_at IS NULL AND u.created_at <= $1::timestamptz`;

export const USAGE_SQL = `
SELECT
  (SELECT count(*) FROM public.set_lists WHERE created_at <= $1::timestamptz)::int AS set_lists_total,
  (SELECT count(*) FROM public.set_lists
    WHERE created_at > $1::timestamptz - interval '7 days' AND created_at <= $1::timestamptz)::int AS set_lists_7d,
  (SELECT count(*) FROM public.set_list_songs WHERE added_at <= $1::timestamptz)::int AS set_list_songs_total,
  (SELECT count(*) FROM public.loop_requests
    WHERE created_at > $1::timestamptz - interval '7 days' AND created_at <= $1::timestamptz)::int AS loop_requests_7d,
  (SELECT COALESCE(sum(loops_cut), 0) FROM public.loop_requests
    WHERE status = 'done'
      AND created_at > $1::timestamptz - interval '7 days' AND created_at <= $1::timestamptz)::int AS loops_cut_7d,
  (SELECT count(*) FROM public.chord_edits WHERE created_at <= $1::timestamptz)::int AS chord_edits_total,
  (SELECT count(*) FROM public.chord_edits
    WHERE created_at > $1::timestamptz - interval '7 days' AND created_at <= $1::timestamptz)::int AS chord_edits_7d`;

/**
 * Totals (count(*) and the two FILTERs: unchanged) plus the same three counts per input kind.
 * jobs.input_kind comes from a LEFT JOIN on job_id (a PRIMARY KEY, so one row per debit and the
 * totals cannot change); like SONGS_SQL, anything that is not 'upload' counts as a link.
 */
export const DEBITS_SQL = `
SELECT
  count(*) FILTER (WHERE d.created_at > $1::timestamptz - interval '24 hours')::int AS debits24h,
  count(*)::int AS debits7d,
  count(*) FILTER (WHERE d.trial_song)::int AS trial7d,
  count(*) FILTER (WHERE d.restored_at IS NOT NULL)::int AS restored7d,
  count(*) FILTER (WHERE j.input_kind IS DISTINCT FROM 'upload'
    AND d.created_at > $1::timestamptz - interval '24 hours')::int AS link24h,
  count(*) FILTER (WHERE j.input_kind IS DISTINCT FROM 'upload')::int AS link7d,
  count(*) FILTER (WHERE j.input_kind IS DISTINCT FROM 'upload'
    AND d.restored_at IS NOT NULL)::int AS link_restored7d,
  count(*) FILTER (WHERE j.input_kind = 'upload'
    AND d.created_at > $1::timestamptz - interval '24 hours')::int AS file24h,
  count(*) FILTER (WHERE j.input_kind = 'upload')::int AS file7d,
  count(*) FILTER (WHERE j.input_kind = 'upload' AND d.restored_at IS NOT NULL)::int AS file_restored7d
FROM public.job_allowance_debits d
LEFT JOIN public.jobs j ON j.id = d.job_id
WHERE d.created_at > $1::timestamptz - interval '7 days' AND d.created_at <= $1::timestamptz`;

/** Is migration 048 applied? A catalog read, so the page never names a missing column. */
export const PLAN_CODE_COLUMN_SQL = `
SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = to_regclass('public.job_allowance_debits')
    AND a.attname = 'plan_code' AND a.attnum > 0 AND NOT a.attisdropped
) AS present`;

/**
 * The same window and the same three counts as DEBITS_SQL, grouped by the plan recorded at
 * debit time (migration 048). NULL plan_code (not recorded) is its own group, named 'unknown'
 * in the shaping and ordered last; plans by price, then code, like PLANS_SQL. Run only when
 * PLAN_CODE_COLUMN_SQL says the column exists.
 */
export const DEBITS_BY_PLAN_SQL = `
SELECT d.plan_code,
  count(*) FILTER (WHERE d.created_at > $1::timestamptz - interval '24 hours')::int AS debits24h,
  count(*)::int AS debits7d,
  count(*) FILTER (WHERE d.restored_at IS NOT NULL)::int AS restored7d
FROM public.job_allowance_debits d
LEFT JOIN public.plans p ON p.code = d.plan_code
WHERE d.created_at > $1::timestamptz - interval '7 days' AND d.created_at <= $1::timestamptz
GROUP BY d.plan_code, p.price_cad_cents
ORDER BY (d.plan_code IS NULL), p.price_cad_cents, d.plan_code`;

/** The three most recent Klangio cycles (cycle_start is a date; no user data in the table). */
export const KLANGIO_SQL = `
SELECT to_char(cycle_start, 'YYYY-MM-DD') AS cycle_start, count::int AS count
FROM public.klangio_usage
WHERE cycle_start <= ($1::timestamptz AT TIME ZONE 'UTC')::date
ORDER BY cycle_start DESC LIMIT 3`;

/** Live (active, trialing, past_due) subscriptions per active plan, zero rows included.
 *  Every "all time" figure on the page is bounded by created_at <= now as well. */
export const PLANS_SQL = `
SELECT p.code,
  (SELECT count(*) FROM public.subscriptions s
    WHERE s.plan_code = p.code AND s.status IN ('active', 'trialing', 'past_due')
      AND s.created_at <= $1::timestamptz)::int AS live
FROM public.plans p
WHERE p.active
ORDER BY p.price_cad_cents, p.code`;

export const ERRORS_SQL = `
SELECT COALESCE(error_code, '(none)') AS code, count(*)::int AS n
FROM public.jobs
WHERE status = 'failed' AND NOT is_demo
  AND created_at > $1::timestamptz - interval '7 days' AND created_at <= $1::timestamptz
GROUP BY 1 ORDER BY 2 DESC, 1`;

// ─── pure shaping ───────────────────────────────────────────────────────────────────────

function emptyWindow(): SongWindow {
  return {
    created: 0,
    bySource: { link: 0, file: 0 },
    byFinal: { done: 0, failed: 0, expired: 0, in_flight: 0 },
    failureRate: null,
    medianSecondsToDone: null,
  };
}

/** failed / (done + failed + expired); null when nothing finished. */
export function failureRate(f: Record<Final, number>): number | null {
  const finished = f.done + f.failed + f.expired;
  return finished > 0 ? f.failed / finished : null;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Folds SONGS_SQL rows (+ MEDIAN_SQL's one row) into the 24h and 7d windows. */
export function summariseSongs(
  rows: { source: string; final: string; in24h: boolean; n: number }[],
  median: { m24h?: unknown; m7d?: unknown } | undefined,
): Record<Window, SongWindow> {
  const out: Record<Window, SongWindow> = { '24h': emptyWindow(), '7d': emptyWindow() };
  for (const r of rows) {
    const windows: Window[] = r.in24h === true ? ['24h', '7d'] : ['7d'];
    for (const w of windows) {
      const s = out[w];
      s.created += r.n;
      if (r.source === 'link' || r.source === 'file') s.bySource[r.source] += r.n;
      if (r.final in s.byFinal) s.byFinal[r.final as Final] += r.n;
    }
  }
  for (const w of ['24h', '7d'] as Window[]) out[w].failureRate = failureRate(out[w].byFinal);
  out['24h'].medianSecondsToDone = num(median?.m24h);
  out['7d'].medianSecondsToDone = num(median?.m7d);
  return out;
}

// ─── loader ─────────────────────────────────────────────────────────────────────────────

/** Milliseconds on a monotonic-enough clock; injectable so the deadline is testable without sleeping. */
export type Clock = () => number;

export async function loadKpis(
  database: KpiDb,
  now: Date = new Date(),
  practice: PracticeSource = pendingPracticeSource,
  clock: Clock = Date.now,
): Promise<Kpis> {
  const p = [now.toISOString()];
  const base = await database.tx(async (c) => {
    await c.query(READ_ONLY_TX);
    await c.query(STATEMENT_TIMEOUT_SQL);
    const deadline = clock() + TOTAL_DEADLINE_MS;
    /** One aggregate, inside what is left of the total budget. */
    const agg = async (sql: string, params: unknown[] = p) => {
      const left = Math.ceil(deadline - clock());
      if (left <= 0) throw deadlineError();
      if (left < STATEMENT_TIMEOUT_MS) await c.query(`SET LOCAL statement_timeout = ${left}`);
      return c.query(sql, params);
    };
    const users = (await agg(USERS_SQL)).rows[0];
    const songs = (await agg(SONGS_SQL)).rows;
    const median = (await agg(MEDIAN_SQL)).rows[0];
    const act = (await agg(ACTIVATION_SQL)).rows[0];
    const usage = (await agg(USAGE_SQL)).rows[0];
    const debits = (await agg(DEBITS_SQL)).rows[0];
    const klangio = (await agg(KLANGIO_SQL)).rows;
    const plans = (await agg(PLANS_SQL)).rows;
    const errors = (await agg(ERRORS_SQL)).rows;
    // #915: the plan split only once migration 048 is applied (last, so the order above is unchanged).
    const hasPlanCode = (await agg(PLAN_CODE_COLUMN_SQL, [])).rows[0]?.present === true;
    const byPlan = hasPlanCode ? (await agg(DEBITS_BY_PLAN_SQL)).rows : null;
    return { users, songs, median, act, usage, debits, klangio, plans, errors, byPlan };
  });
  const { users, songs, median, act, usage, debits, klangio, plans, errors, byPlan } = base;
  return {
    now: p[0],
    users: { total: users.total, new24h: users.new24h, new7d: users.new7d },
    songs: summariseSongs(songs, median),
    activation: {
      users: act.users,
      activated: act.activated,
      share: act.users > 0 ? act.activated / act.users : null,
      inFirstWeek: act.in_first_week,
    },
    practice: { weeklyPractisingUsers: await practice(now) },
    usage: {
      setListsTotal: usage.set_lists_total,
      setLists7d: usage.set_lists_7d,
      setListSongsTotal: usage.set_list_songs_total,
      loopRequests7d: usage.loop_requests_7d,
      loopsCut7d: usage.loops_cut_7d,
      chordEditsTotal: usage.chord_edits_total,
      chordEdits7d: usage.chord_edits_7d,
    },
    cost: {
      debits24h: debits.debits24h,
      debits7d: debits.debits7d,
      trialDebits7d: debits.trial7d,
      restored7d: debits.restored7d,
      debitsBySource: {
        link: { debits24h: debits.link24h, debits7d: debits.link7d, restored7d: debits.link_restored7d },
        file: { debits24h: debits.file24h, debits7d: debits.file7d, restored7d: debits.file_restored7d },
      },
      debitsByPlan:
        byPlan === null
          ? null
          : byPlan.map((r: any) => ({
              plan: r.plan_code ?? UNKNOWN_PLAN,
              debits24h: r.debits24h,
              debits7d: r.debits7d,
              restored7d: r.restored7d,
            })),
      klangio: klangio.map((r: any) => ({ cycleStart: r.cycle_start, count: r.count })),
      plans: plans.map((r: any) => ({ code: r.code, liveSubscriptions: r.live })),
    },
    errors: { failed7dByCode: errors.map((r: any) => ({ code: r.code, count: r.n })) },
  };
}

/**
 * Sentry issues view for the org in SENTRY_ORG (a slug, not a secret). null when unset or not a
 * slug, so nothing user-controlled reaches the href.
 */
export function sentryIssuesUrl(org: string | undefined = process.env.SENTRY_ORG): string | null {
  if (typeof org !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(org.trim())) return null;
  return `https://${org.trim().toLowerCase()}.sentry.io/issues/?query=is%3Aunresolved&statsPeriod=7d`;
}
