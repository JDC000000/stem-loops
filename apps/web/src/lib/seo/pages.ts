// SEO-04. The one list of public, indexable pages. Feeds sitemap.ts, llms.txt, jsonld.ts and the tests.
import { MAX_TRACK_MIN } from './site.ts';
import { chordsLineShown } from '../chords-claim.ts';
import { privacyUpdatedOn, termsUpdatedOn } from '../../components/landing/legal.ts';

export type PageSection = 'home' | 'product' | 'practice' | 'compare' | 'guide' | 'trust' | 'legal';
export type PublicPage = {
  path: string;          // '/', '/privacy'; no trailing slash except the root
  title: string;         // the <title> text; `absolute` when it already names stem-loops
  absoluteTitle?: boolean;
  description: string;   // ≤ 155 characters
  section: PageSection;
  lastModified: string;  // ISO date, edited by hand when the copy changes
  llms: boolean;         // listed in /llms.txt
  published: boolean;    // false: notFound() in production, noindex on previews, absent from sitemap/llms
};

export const PUBLIC_PAGES: PublicPage[] = [
  { path: '/', title: 'stem-loops: play along with any song, stem by stem', absoluteTitle: true,
    // DB-17 (lib/chords-claim.ts): no chord claim when the switch is off.
    // A getter: read when the metadata is built, so the env switch reaches it (lib/chords-claim.ts).
    get description() {
      return chordsLineShown()
      ? `Six stems with faders, mute and solo, a chord track and section loops. Play along on a computer or a phone. Uses the first ${MAX_TRACK_MIN} minutes of any song.`
      : `Six stems with faders, mute and solo, and section loops. Play along on a computer or a phone. Uses the first ${MAX_TRACK_MIN} minutes of any song.`;
    },
    section: 'home', lastModified: '2026-11-21', llms: true, published: true },
  { path: '/loops', title: 'Download loops',
    description: 'Bar-length loops cut from each stem of a song you have split, as 24-bit WAV files named by stem, BPM, key, section and number.',
    section: 'product', lastModified: '2026-11-15', llms: true, published: true },
  { path: '/pricing', title: 'Pricing',
    description: 'Free, Pro and Studio plans in Canadian dollars: how many songs you can add each month, how long they are kept, and one-time credit packs.',
    section: 'product', lastModified: '2026-11-17', llms: true, published: true },
  { path: '/help', title: 'Help',
    // DB-17: the chords question leaves /help with the switch off, so the description drops it too.
    get description() {
      return chordsLineShown()
      ? 'Answers about accounts, browsers and phones, the chords, how long a song takes, song links, and what happens to your files.'
      : 'Answers about accounts, browsers and phones, how long a song takes, song links, and what happens to your files.';
    },
    section: 'trust', lastModified: '2026-11-21', llms: true, published: true },
  { path: '/privacy', title: 'Privacy', description: 'What stem-loops stores, for how long, and who processes it.',
    // The shown "Last updated" day (components/landing/legal.ts), CHORDS_CLAIMS_CHANGED_ON included.
    section: 'legal', get lastModified() { return privacyUpdatedOn(); }, llms: true, published: true },
  { path: '/terms', title: 'Terms', description: 'The short terms for using stem-loops.',
    section: 'legal', get lastModified() { return termsUpdatedOn(); }, llms: false, published: true },
  // Search-only pages (components/search/SearchPage.tsx; Jon 2026-12-22): in the sitemap, linked
  // from nowhere, not in /llms.txt. Chord claims follow the DB-17 switch; /compare/chordify is
  // about chords, so it is unpublished (notFound, noindex, out of the sitemap) with the switch off.
  { path: '/compare/moises', title: 'stem-loops vs Moises: which is better for practicing a song?', absoluteTitle: true,
    get description() {
      return chordsLineShown()
      ? 'Moises is a full music toolkit. stem-loops is a practice player: chords in time, loop the hard section, mute your instrument. Try the demo free.'
      : 'Moises is a full music toolkit. stem-loops is a practice player: loop the hard section and mute your instrument. Try the demo free.';
    },
    section: 'compare', lastModified: '2026-12-22', llms: false, published: true },
  { path: '/compare/chordify', title: 'stem-loops vs Chordify: chords, plus the band to play with', absoluteTitle: true,
    // Unpublished with the switch off; the OFF text names no chords (and no Chordify) all the same.
    get description() {
      return chordsLineShown()
      ? 'Chordify gives you the chords. stem-loops gives you the chords in time too, and the band, with your instrument muted, so you can play along.'
      : 'Play along with the real band, with your instrument muted and the hard section on loop. Try the demo free.';
    },
    section: 'compare', lastModified: '2026-12-22', llms: false, get published() { return chordsLineShown(); } },
  { path: '/practice/bass', title: 'Practice bass with the real song, bass taken out',
    get description() {
      return chordsLineShown()
      ? 'Add a song, mute the bass and play it yourself, with the chords in time and the hard section on loop. Free to try.'
      : 'Add a song, mute the bass and play it yourself, with the hard section on loop. Free to try.';
    },
    section: 'practice', lastModified: '2026-12-22', llms: false, published: true },
];

export const publishedPages = () => PUBLIC_PAGES.filter((p) => p.published);
export const pageFor = (path: string) => PUBLIC_PAGES.find((p) => p.path === path);
