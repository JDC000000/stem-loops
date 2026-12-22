// The /admin/kpi body: a pure render of the aggregates (no data access, no auth). Server
// Component (no 'use client'); page.tsx gates and loads, then renders this.
import { UNKNOWN_PLAN, type Kpis, type SongWindow } from '@/lib/admin/kpi';
import styles from './kpi.module.css';

const pct = (v: number | null) => (v === null ? '–' : `${(v * 100).toFixed(1)}%`);

function duration(secs: number | null): string {
  if (secs === null) return '–';
  const s = Math.round(secs);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${s % 60} s`;
}

function Row({ label, value }: { label: string; value: string | number }) {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>{value}</td>
    </tr>
  );
}

function SongsTable({ w }: { w: { '24h': SongWindow; '7d': SongWindow } }) {
  const rows: [string, (s: SongWindow) => string | number][] = [
    ['Created', (s) => s.created],
    ['From a link', (s) => s.bySource.link],
    ['From a file', (s) => s.bySource.file],
    ['Done', (s) => s.byFinal.done],
    ['Failed', (s) => s.byFinal.failed],
    ['Expired', (s) => s.byFinal.expired],
    ['In flight', (s) => s.byFinal.in_flight],
    ['Failure rate', (s) => pct(s.failureRate)],
    ['Median time to done', (s) => duration(s.medianSecondsToDone)],
  ];
  return (
    <table className={styles.table} data-kpi="songs">
      <thead>
        <tr>
          <th />
          <th scope="col">24 h</th>
          <th scope="col">7 d</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, f]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>{f(w['24h'])}</td>
            <td>{f(w['7d'])}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * What the page shows on a 57014: one statement hit the statement timeout, OR the nine together
 * ran out of the total deadline (26C fable N3: the copy named only the per-statement limit).
 */
export function KpiTimedOut({ seconds, totalSeconds }: { seconds: number; totalSeconds: number }) {
  return (
    <main className={styles.page}>
      <h1>Beta KPIs</h1>
      <p data-kpi="timeout">Timed out: one figure took longer than {seconds} s, or all of them longer than {totalSeconds} s. Reload to try again.</p>
    </main>
  );
}

export function KpiView({ k, sentryUrl }: { k: Kpis; sentryUrl: string | null }) {
  return (
    <main className={styles.page}>
      <h1>Beta KPIs</h1>
      <p className={styles.note}>As of {k.now} (UTC). Counts only.</p>

      <section>
        <h2>Users</h2>
        <table className={styles.table} data-kpi="users">
          <tbody>
            <Row label="Total" value={k.users.total} />
            <Row label="New, 24 h" value={k.users.new24h} />
            <Row label="New, 7 d" value={k.users.new7d} />
          </tbody>
        </table>
      </section>

      <section>
        <h2>Songs</h2>
        <SongsTable w={k.songs} />
        <p className={styles.note}>
          24 h is complete. 7 d is a lower bound: the retention sweep deletes a song started without an account
          after 24 h, and a swept failed song leaves no trace. Swept done songs of signed-in users count as expired.
        </p>
      </section>

      <section>
        <h2>Activation</h2>
        <table className={styles.table} data-kpi="activation">
          <tbody>
            <Row label="Users with a completed song in their first 7 days" value={`${k.activation.activated} of ${k.activation.users}`} />
            <Row label="Share" value={pct(k.activation.share)} />
            <Row label="Still inside their first 7 days" value={k.activation.inFirstWeek} />
          </tbody>
        </table>
      </section>

      <section>
        <h2>Weekly practising users</h2>
        <p data-kpi="practice">
          {k.practice.weeklyPractisingUsers === null ? 'Pending events' : k.practice.weeklyPractisingUsers}
        </p>
        {k.practice.weeklyPractisingUsers === null ? (
          <p className={styles.note}>Practice events are stored (practice_events) but this page does not read them yet.</p>
        ) : null}
      </section>

      <section>
        <h2>Usage</h2>
        <table className={styles.table} data-kpi="usage">
          <tbody>
            <Row label="Set lists (all time)" value={k.usage.setListsTotal} />
            <Row label="Set lists, new in 7 d" value={k.usage.setLists7d} />
            <Row label="Songs in set lists" value={k.usage.setListSongsTotal} />
            <Row label="Loop requests, 7 d" value={k.usage.loopRequests7d} />
            <Row label="Loops cut, 7 d" value={k.usage.loopsCut7d} />
            <Row label="Chord edits (all time)" value={k.usage.chordEditsTotal} />
            <Row label="Chord edits, 7 d" value={k.usage.chordEdits7d} />
          </tbody>
        </table>
      </section>

      <section>
        <h2>Cost and quota</h2>
        <table className={styles.table} data-kpi="cost">
          <tbody>
            <Row label="Allowance debits, 24 h" value={k.cost.debits24h} />
            <Row label="Allowance debits, 7 d" value={k.cost.debits7d} />
            <Row label="of which trial songs" value={k.cost.trialDebits7d} />
            <Row label="of which restored" value={k.cost.restored7d} />
            <Row label="Allowance debits from a link, 24 h" value={k.cost.debitsBySource.link.debits24h} />
            <Row label="Allowance debits from a link, 7 d" value={k.cost.debitsBySource.link.debits7d} />
            <Row label="Allowance debits from a file, 24 h" value={k.cost.debitsBySource.file.debits24h} />
            <Row label="Allowance debits from a file, 7 d" value={k.cost.debitsBySource.file.debits7d} />
            <Row label="Restored from a link, 7 d" value={k.cost.debitsBySource.link.restored7d} />
            <Row label="Restored from a file, 7 d" value={k.cost.debitsBySource.file.restored7d} />
            {k.cost.debitsByPlan === null ? (
              <Row label="Allowance debits by plan" value="After migration 048" />
            ) : (
              k.cost.debitsByPlan.flatMap((p) => [
                <Row key={`${p.plan}-24h`} label={`Allowance debits, ${p.plan}, 24 h`} value={p.debits24h} />,
                <Row key={`${p.plan}-7d`} label={`Allowance debits, ${p.plan}, 7 d`} value={p.debits7d} />,
                <Row key={`${p.plan}-restored`} label={`Restored, ${p.plan}, 7 d`} value={p.restored7d} />,
              ])
            )}
            {k.cost.klangio.map((c) => (
              <Row key={c.cycleStart} label={`Klangio calls, cycle from ${c.cycleStart}`} value={c.count} />
            ))}
            {k.cost.plans.map((p) => (
              <Row key={p.code} label={`Live subscriptions, ${p.code}`} value={p.liveSubscriptions} />
            ))}
          </tbody>
        </table>
        {k.cost.debitsByPlan?.some((p) => p.plan === UNKNOWN_PLAN) ? (
          <p className={styles.note}>
            &quot;{UNKNOWN_PLAN}&quot;: the plan was not recorded (debits written before migration 048).
          </p>
        ) : null}
      </section>

      <section>
        <h2>Errors</h2>
        <table className={styles.table} data-kpi="errors">
          <tbody>
            {k.errors.failed7dByCode.length === 0 ? <Row label="Failed songs, 7 d" value={0} /> : null}
            {k.errors.failed7dByCode.map((e) => (
              <Row key={e.code} label={e.code} value={e.count} />
            ))}
          </tbody>
        </table>
        <p>
          {sentryUrl ? (
            <a href={sentryUrl} rel="noreferrer noopener" target="_blank">
              Open Sentry issues
            </a>
          ) : (
            'Sentry: SENTRY_ORG is not set.'
          )}
        </p>
      </section>
    </main>
  );
}
