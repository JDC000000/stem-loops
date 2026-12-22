// Search-only pages (week plan Dec 22, item 8; Jon 2026-12-22: "You can use search pages for SEO
// ... Don't show any of those pages"). /compare/moises, /compare/chordify and /practice/bass are
// in the sitemap (lib/seo/pages.ts) and NOTHING on the site or in the app links to them
// (test/search-pages.test.mjs scans src/ for that). They are ordinary pages: a visitor sees
// exactly what a search engine sees.
//
// One job per page: get the visitor to the demo song (no account needed); second, Create account.
// Both are links, so neither is lime (brand: lime only on Play; links are never lime).
//
// Copy: 29G PAGE-COPY v0.2 (2026-12-22). Competitor facts come from each app's US App Store
// listing, checked on COMPETITOR_FACTS_CHECKED; recheck them before any edit to this file.
// No prices and no plan numbers here (pricing copy is money class): the FAQ links to /pricing.
// Chord claims follow the DB-17 switch (lib/chords-claim.ts); song links follow
// YOUTUBE_INPUT_ENABLED. The Chordify page is about chords, so it is not served with the switch off.
import type { ReactNode } from 'react';
import { chordsLineShown } from '@/lib/chords-claim';
import { YOUTUBE_INPUT_ENABLED } from '@/lib/public-config';
import { demoHref } from '@/lib/demo-catalog';
import { SiteFooter, SiteHeader } from '@/components/landing/SiteChrome';
import { FaqItem, type FaqEntry } from '@/components/landing/faq';
import { Ic } from '@/components/landing/Icons';

export const SEARCH_DEMO_HREF = demoHref('lucky-ticket');
// The demo's own kicker (HomeDemo.tsx DEMO_KICKER) lives in a client module, so it is restated here.
export const SEARCH_KICKER = 'The demo song opens without an account.';
export const COMPETITOR_FACTS_CHECKED = 'December 2026';
export const SOURCES = {
  moises: { name: 'Moises', url: 'https://apps.apple.com/us/app/id1515796612' },
  chordify: { name: 'Chordify', url: 'https://apps.apple.com/us/app/id1073624757' },
} as const;

export type SearchPageKey = 'moises' | 'chordify' | 'bass';
type Row = readonly [label: string, ours: string, theirs: string];
type SearchPageContent = {
  h1: string;
  lead: string;
  table?: { rival: keyof typeof SOURCES; rows: readonly Row[] };
  whoFor?: readonly [them: string, us: string];
  steps: { heading: string; items: readonly string[] };
  faq: readonly FaqEntry[];
};

function sharedFaq(chords: boolean, links: boolean): FaqEntry[] {
  const out: FaqEntry[] = [
    {
      id: 'sp-free',
      q: 'Is stem-loops free to try?',
      a: (
        <p>
          Yes. The demo song opens without an account, and a free account lets you add your own songs. The plans are on
          the <a href="/pricing">pricing page</a>.
        </p>
      ),
    },
    { id: 'sp-phone', q: 'Does it work on my phone?', a: <p>Yes, in the browser on your phone or your computer. There is no app to install.</p> },
  ];
  if (links) {
    out.push({ id: 'sp-links', q: 'Can I paste a link to a song?', a: <p>Yes, a link to a public video of the song. Use music you have the rights to.</p> });
  }
  if (chords) {
    out.push({ id: 'sp-chords', q: 'How good are the chords?', a: <p>Good enough to play along to on most songs. Trust your ears over the screen.</p> });
  }
  return out;
}

/** `chords`: the DB-17 switch; `links`: song links accepted (YOUTUBE_INPUT_ENABLED). Parameters so tests can render each branch. */
export function searchPageContent(key: SearchPageKey, { chords = chordsLineShown(), links = YOUTUBE_INPUT_ENABLED }: { chords?: boolean; links?: boolean } = {}): SearchPageContent {
  if (key === 'moises') {
    return {
      h1: 'stem-loops vs Moises: which is better for practicing a song?',
      lead: chords
        ? 'Moises is a full music toolkit. stem-loops does one job: it helps you practice a song, with the chords in time, the hard part on loop and your part muted.'
        : 'Moises is a full music toolkit. stem-loops does one job: it helps you practice a song, with the hard part on loop and your part muted.',
      table: {
        rival: 'moises',
        rows: [
          ['Made for', 'Practicing one song at a time', 'Musicians, producers and teachers'],
          ...(chords ? ([['Chords in time', 'Yes, with the next chord shown', 'Yes, chord detection']] as Row[]) : []),
          ['Loop a section', 'Hold a section to loop it', 'Yes, loops detected song sections'],
          ['Mute your instrument', 'One tap on the instrument', 'Yes, separates many instruments'],
        ],
      },
      whoFor: [
        'you want a full toolkit: more instruments split out, key changes and studio-style tools, across many songs and projects.',
        chords
          ? 'you want to open a song and start playing in a minute: the chords in time, the section you keep fumbling on loop, your instrument turned down.'
          : 'you want to open a song and start playing in a minute: the section you keep fumbling on loop, your instrument turned down.',
      ],
      steps: { heading: 'How it works', items: ['Add a song.', 'Turn your instrument down.', 'Hold the hard section to loop it.'] },
      faq: sharedFaq(chords, links),
    };
  }
  if (key === 'chordify') {
    return {
      h1: 'stem-loops vs Chordify: chords, plus the band to play with',
      lead: 'Chordify shows you the chords of a song. stem-loops shows you the chords in time too, and lets you turn your instrument down, so you play along with the real band.',
      table: {
        rival: 'chordify',
        rows: [
          ['Chords in time', 'Yes', 'Yes, animated for guitar, piano and ukulele'],
          ['Mute guitar, keep the band', 'Yes', 'Not listed'],
          ['Slow down, same pitch', 'Yes, 90% or 75% (Beta)', 'Premium'],
          ['Loop the tricky part', 'Yes', 'Premium'],
        ],
      },
      whoFor: [
        'you want chords for almost any song, fast, from a huge catalogue, with transpose, capo and exports.',
        'you want to hear the band without your instrument and play the part yourself, with the chords in time.',
      ],
      steps: { heading: 'How it works', items: ['Add a song.', 'Turn your instrument down.', 'Play along with the chords in time.'] },
      faq: sharedFaq(true, links),
    };
  }
  return {
    h1: 'Practice bass with the real song, bass taken out',
    lead: chords
      ? 'Mute the bass. You’re the bass player. The real song with the bass turned off, the chords in time, and any section on loop.'
      : 'Mute the bass. You’re the bass player. The real song with the bass turned off, and any section on loop.',
    steps: {
      heading: 'A routine that works',
      items: [
        chords ? 'Mute the bass and listen once through, following the chords.' : 'Mute the bass and listen once through.',
        'Hold the section you are learning to loop it, and slow it to 75% (Speed, in the ⋯ menu, is in Beta).',
        'Back to full speed when it sits right.',
        'Play the whole song, start to finish.',
      ],
    },
    faq: [
      { id: 'sp-bass-first', q: 'Can I hear the bass line first?', a: <p>Yes. Solo the bass to learn it, then mute it to play it.</p> },
      ...(chords
        ? [{ id: 'sp-bass-tabs', q: 'Does it show bass tabs?', a: <p>No. It shows the chords in time; the root of each chord is your guide.</p> }]
        : []),
      ...sharedFaq(chords, links).filter((e) => e.id !== 'sp-chords'),
    ],
  };
}

function Ctas({ testId }: { testId: string }): ReactNode {
  return (
    <p className="sp-ctas" data-testid={testId}>
      <a className="btn btn-secondary btn-play" href={SEARCH_DEMO_HREF}>
        <Ic name="play" />
        Play the demo
      </a>{' '}
      <a className="btn btn-ghost" href="/signup">Create account</a>
      <span className="sp-kicker">{SEARCH_KICKER}</span>
    </p>
  );
}

export function SearchPage({ page }: { page: SearchPageKey }) {
  const c = searchPageContent(page);
  const src = c.table ? SOURCES[c.table.rival] : null;
  return (
    <>
      <SiteHeader />
      <main id="main" className="legal search-page">
        <div className="container">
          <div className="reading">
            <h1>{c.h1}</h1>
            <p>{c.lead}</p>
            <Ctas testId="sp-cta-top" />
            {c.table && src ? (
              <section>
                <h2>Side by side</h2>
                <table className="sp-table" data-testid="sp-table">
                  <thead>
                    <tr><th scope="col"><span className="sr-only">Feature</span></th><th scope="col">stem-loops</th><th scope="col">{src.name}</th></tr>
                  </thead>
                  <tbody>
                    {c.table.rows.map(([label, ours, theirs]) => (
                      <tr key={label}><th scope="row">{label}</th><td>{ours}</td><td>{theirs}</td></tr>
                    ))}
                  </tbody>
                </table>
                <p className="sp-source" data-testid="sp-source">
                  {src.name} facts from its <a href={src.url} rel="nofollow noopener">App Store listing</a>, checked {COMPETITOR_FACTS_CHECKED}.
                  {page === 'chordify' ? ' “Not listed” means the listing does not mention it.' : ''}
                </p>
              </section>
            ) : null}
            {c.whoFor && src ? (
              <section>
                <h2>Which one is for you</h2>
                <p><strong>Pick {src.name} if</strong> {c.whoFor[0]}</p>
                <p><strong>Pick stem-loops if</strong> {c.whoFor[1]}</p>
              </section>
            ) : null}
            <section>
              <h2>{c.steps.heading}</h2>
              <ol>{c.steps.items.map((s) => <li key={s}>{s}</li>)}</ol>
            </section>
            <section>
              <h2>Questions</h2>
              <div className="faq">{c.faq.map((e) => <FaqItem key={e.id} entry={e} />)}</div>
            </section>
            <Ctas testId="sp-cta-bottom" />
          </div>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
