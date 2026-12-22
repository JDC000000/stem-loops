// /compare/moises: a search-only page (components/search/SearchPage.tsx). In the sitemap, linked from nowhere.
import type { Metadata } from 'next';

import { pageMetadata } from '@/lib/seo/meta';
import { pageFor } from '@/lib/seo/pages';
import { SearchPage } from '@/components/search/SearchPage';

export function generateMetadata(): Metadata {
  return pageMetadata(pageFor('/compare/moises')!);
}

export default function Page() {

  return <SearchPage page="moises" />;
}
