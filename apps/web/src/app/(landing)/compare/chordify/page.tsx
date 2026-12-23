// /compare/chordify: a search-only page (components/search/SearchPage.tsx). In the sitemap, linked from nowhere.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { chordsLineShown } from '@/lib/chords-claim';
import { pageMetadata } from '@/lib/seo/meta';
import { pageFor } from '@/lib/seo/pages';
import { SearchPage } from '@/components/search/SearchPage';

export function generateMetadata(): Metadata {
  return pageMetadata(pageFor('/compare/chordify')!);
}

export default function Page() {
  // About chords: not served while the DB-17 switch is off (lib/seo/pages.ts unpublishes it the same way).
  if (!chordsLineShown()) notFound();
  return <SearchPage page="chordify" />;
}
