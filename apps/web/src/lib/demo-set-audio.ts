// SERVER ONLY. Making the audio of a demo set's song (lib/demo-sets.ts) in the caller's account,
// free of their monthly songs. The rules and what bounds them: lib/jobs/create-link-job.ts, "FREE
// DEMO SONG". Its two callers are opening a demo set (song 1) and Play along on a set's item.
import { DEMO_SETS, DEMO_SONG_LIMIT_MSG, demoSetSongTitle, demoSetSongUrl } from '@/lib/demo-sets';
import { createAuthedLinkJob, type LinkJobResult } from '@/lib/jobs/create-link-job';
import { linkJobDeps } from '@/lib/jobs/link-job-deps';
import { setItemHooks } from '@/lib/library-server';

/** A set item that is a demo set's song: its link AND the name our copies give it. The same video
 *  the user pasted themselves has another name, and is one of their own songs. */
export const isDemoSetItem = (item: { url: string | null; title: string }): boolean =>
  DEMO_SETS.some((set) => set.songs.some((s) => demoSetSongUrl(s) === item.url && demoSetSongTitle(s) === item.title));

/** `url` must be a demo set song's. 201 a new job, 200 the caller's live one, else a refusal. */
export const makeDemoSongAudio = (userId: string, url: string, clientIpHash: () => string): Promise<LinkJobResult> =>
  createAuthedLinkJob(
    { user: { user_id: userId }, url, clientIpHash, ...setItemHooks(), demoFree: { limitMessage: DEMO_SONG_LIMIT_MSG } },
    linkJobDeps(),
  );
