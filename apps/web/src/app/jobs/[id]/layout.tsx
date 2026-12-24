// /jobs/[id]: marks the song as last opened on this browser for the library's Recent sort
// (Phase B, B1), and lets the player open a set's next song in the app. Nothing else: the page, its metadata and its data are page.tsx's.
import { LastOpenedMarker } from '@/components/library/LastOpenedMarker';
import { InAppNext } from '@/components/play/InAppNext';

// The job page is per-session already (app/jobs/layout.tsx's signed-in bar); say so for this
// segment too, so it is never prerendered (test/signed-in-nav.test.mjs).
export const dynamic = 'force-dynamic';

export default async function JobLayout(props: { children: React.ReactNode; params?: Promise<{ id?: string }> }) {
  const params = await props.params;

  const {
    children
  } = props;

  return (
    <>
      {children}
      <InAppNext />
      {params?.id ? <LastOpenedMarker jobId={params.id} /> : null}
    </>
  );
}
