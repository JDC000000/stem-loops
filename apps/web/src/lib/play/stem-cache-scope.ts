// The stem cache scope of the VIEWER (lib/play/stem-cache.ts): derived from the signed-in user
// (hashed there), 'anon' when signed out. Player passes this for every song, demo included, and
// marks a demo song `shared` so its stems are keyed under 'demo' while the sweep still knows
// whose device session it is. `playerStemCacheScope(true)` is 'demo' without reading the session.
//
// Kept out of stem-cache.ts so that module stays free of the auth client and testable on its
// own. `getSession()` reads the local session, which is fine here: the scope only partitions
// this device's copies and decides nothing about access (the stems manifest, fetched first on
// every open, is the access check). Any failure means null: that load does not use the cache.
import { createBrowserClient } from '@/lib/auth/supabase';
import { DEMO_SCOPE, scopeForUser } from './stem-cache';

export async function playerStemCacheScope(isDemo = false): Promise<string | null> {
  if (isDemo) return DEMO_SCOPE;
  try {
    const { data } = await createBrowserClient().auth.getSession();
    return await scopeForUser(data.session?.user?.id ?? null);
  } catch {
    return null;
  }
}
