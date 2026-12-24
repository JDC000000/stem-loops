// /sets/[id] — one set list, or the read-only Demo set at /sets/demo (#322; Phase B, B2).
// Ownership is the API's (GET /api/set-lists/:id, owner-scoped): this page holds no data.
import type { Metadata } from 'next';
import { InAppNext } from '@/components/play/InAppNext';
import SetListView from '@/components/setlists/SetListView';

export const metadata: Metadata = { title: 'Set list', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

export default async function SetPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  // InAppNext: "Play the set" opens the player in the app, so the sound its tap opened goes on.
  return (
    <>
      <SetListView id={params.id} />
      <InAppNext />
    </>
  );
}
