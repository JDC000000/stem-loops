'use client';

// "+ Add songs" on /sets/[id]: a sheet with the songs of the account's own library, so a set can be
// filled without leaving it. Songs that can go in come first, each with its Add; songs already in
// the set say so. The sheet stays open for the next one. The request and the list under it are
// SetListView's (onAdd), so an add that is still on its way when the sheet closes is not lost.
//
// Only songs with audio, or with audio on its way: the add route takes no others. A song that
// failed and a library entry whose audio is gone are left out.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Sheet } from '@/components/play/Sheet';
import { kit } from '@/components/ui/PageKit';
import { demoForJobId } from '@/lib/demo-catalog';
import { filterSongs, listedSongs, type LibraryEntryRow, type LibraryRow, type ListedSong } from '@/lib/library';
import { itemStateLabel, type SetListItem } from '@/lib/set-lists';
import styles from './SetLists.module.css';

/** What the set's own row needs once the song is in it (what GET /api/set-lists/:id will say). */
export type AddableSong = Pick<SetListItem, 'source' | 'title'> & { job_id: string; state: 'ready' | 'processing' };
export type AddResult = { ok: true } | { ok: false; message: string };

/** Search shows from this many songs. */
export const SEARCH_FROM = 8;
export const LIBRARY_FAILED = 'We could not load your song library. Check your connection and try again.';

type Row = { listed: ListedSong; song: AddableSong };
type Library =
  | { kind: 'loading' }
  | { kind: 'ok'; rows: Row[]; others: boolean; truncated: boolean }
  | { kind: 'signed_out'; message: string }
  | { kind: 'error'; message: string };

/** The library's songs that can go in a set, newest first. */
function addableRows(songs: readonly LibraryRow[]): Row[] {
  const byId = new Map(songs.map((s) => [s.id, s]));
  return listedSongs(songs, []).flatMap((listed) => {
    const raw = byId.get(listed.id ?? '');
    if (!raw || (listed.state !== 'ready' && listed.state !== 'processing')) return [];
    // The name the add route saves (lib/set-lists-server.ts addSongToSetList).
    const title = (listed.isDemo ? demoForJobId(raw.id)?.title : null) || raw.title?.trim() || raw.original_filename?.trim() || 'Untitled song';
    const source = listed.isDemo ? 'demo' : raw.youtube_url ? 'link' : 'upload';
    return [{ listed, song: { job_id: raw.id, state: listed.state, source, title } }];
  });
}

export interface AddSongsProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** The button that opened it: focus goes back there. */
  readonly returnFocus?: () => HTMLElement | null;
  /** The jobs the set plays now. */
  readonly inSet: readonly (string | null)[];
  readonly onAdd: (song: AddableSong) => Promise<AddResult>;
}

export function AddSongs({ open, onClose, returnFocus, ...rest }: AddSongsProps) {
  return (
    <Sheet open={open} onClose={onClose} labelledBy="add-songs-title" returnFocus={returnFocus} testId="set-add-sheet">
      <AddSongsBody onClose={onClose} {...rest} />
    </Sheet>
  );
}

/** Mounted by the open sheet, so every opening reads the library again. */
function AddSongsBody({ onClose, inSet, onAdd }: Omit<AddSongsProps, 'open' | 'returnFocus'>) {
  const [library, setLibrary] = useState<Library>({ kind: 'loading' });
  const [query, setQuery] = useState('');
  const [marks, setMarks] = useState<Readonly<Record<string, 'adding' | 'added'>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [said, setSaid] = useState('');
  const [reading, setReading] = useState(false);
  const done = useRef<HTMLButtonElement | null>(null);
  const retry = useRef<HTMLButtonElement | null>(null);
  /** Songs whose Add was tapped, until it fails: one request per tap, however fast the taps. */
  const sent = useRef(new Set<string>());
  const inSetNow = useRef(inSet);
  inSetNow.current = inSet;

  const read = useCallback(async (signal?: AbortSignal) => {
    let next: Library = { kind: 'error', message: LIBRARY_FAILED };
    try {
      const res = await fetch('/api/library', { cache: 'no-store', signal });
      const b = (await res.json().catch(() => null)) as { songs?: LibraryRow[]; entries?: LibraryEntryRow[]; truncated?: boolean; message?: string } | null;
      if (res.ok && b) {
        const rows = addableRows(b.songs ?? []);
        // What the set has already comes last. Sorted once: a song just added keeps its place.
        const has = (r: Row) => Number(inSetNow.current.includes(r.song.job_id));
        rows.sort((a, z) => has(a) - has(z));
        next = { kind: 'ok', rows, others: (b.songs?.length ?? 0) + (b.entries?.length ?? 0) > 0, truncated: b.truncated === true };
      } else if (b?.message) next = { kind: res.status === 401 ? 'signed_out' : 'error', message: b.message };
    } catch {
      /* no answer */
    }
    if (signal?.aborted) return;
    // "Try again" goes with the error: focus must not go with it.
    if (next.kind !== 'error' && retry.current && globalThis.document?.activeElement === retry.current) done.current?.focus();
    setLibrary(next);
  }, []);
  useEffect(() => {
    const ac = new AbortController();
    void read(ac.signal);
    return () => ac.abort();
  }, [read]);
  const readingNow = useRef(false);
  const readAgain = async () => {
    if (readingNow.current) return;
    readingNow.current = true;
    setReading(true);
    await read();
    readingNow.current = false;
    setReading(false);
  };

  const add = async ({ song }: Row) => {
    const id = song.job_id;
    if (sent.current.has(id)) return;
    sent.current.add(id);
    setMarks((m) => ({ ...m, [id]: 'adding' }));
    setErrors(({ [id]: _gone, ...others }) => others);
    setSaid('');
    const r = await onAdd(song);
    if (r.ok) {
      setMarks((m) => ({ ...m, [id]: 'added' }));
      setSaid(`Added ${song.title}.`);
      return;
    }
    sent.current.delete(id);
    setMarks(({ [id]: _gone, ...others }) => others);
    setErrors((e) => ({ ...e, [id]: r.message }));
  };

  const rows = library.kind === 'ok' ? library.rows : [];
  const found = new Set(filterSongs(rows.map((r) => r.listed), query).map((s) => s.key));
  const shown = rows.filter((r) => found.has(r.listed.key));
  const here = globalThis.location?.pathname ?? '/sets';

  return (
    <>
      <div className={styles.sheetHead}>
        <h2 id="add-songs-title" className={styles.sheetTitle}>
          Add songs
        </h2>
        <button ref={done} type="button" className={kit.secondary} onClick={onClose} data-autofocus data-testid="set-add-done">
          Done
        </button>
      </div>
      <div className={styles.sheetBody}>
        <p className={styles.srOnly} role="status" data-testid="set-add-said">
          {said}
        </p>
        {library.kind === 'loading' ? <p className={styles.status}>Loading your songs…</p> : null}
        {library.kind === 'signed_out' ? (
          <p className={styles.status} data-testid="set-add-signed-out">
            {library.message}{' '}
            <a className={styles.textLink} href={`/login?return_to=${encodeURIComponent(here)}`}>
              Sign in
            </a>
          </p>
        ) : null}
        {library.kind === 'error' ? (
          <>
            <p className={styles.error} role="alert" data-testid="set-add-error">
              {library.message}
            </p>
            <button ref={retry} type="button" className={kit.secondary} aria-disabled={reading || undefined} onClick={readAgain} data-testid="set-add-retry">
              Try again
            </button>
          </>
        ) : null}
        {library.kind === 'ok' && rows.length === 0 ? (
          <>
            <p className={styles.status} data-testid="set-add-none">
              {library.others ? 'No song in your library has audio right now. Make a new one, then add it here.' : 'No songs in your library yet. Make one, then add it here.'}
            </p>
            <a className={kit.primary} href="/#tool" data-testid="set-add-new-song">
              + New song
            </a>
          </>
        ) : null}
        {rows.length >= SEARCH_FROM ? (
          <input
            type="search"
            className={`${kit.search} ${styles.addSearch}`}
            placeholder="Search your songs"
            aria-label="Search your songs"
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            data-testid="set-add-search"
          />
        ) : null}
        {rows.length > 0 && shown.length === 0 ? (
          <p className={styles.status} role="status" data-testid="set-add-no-match">
            No songs match “{query.trim()}”.
          </p>
        ) : null}
        {shown.length > 0 ? (
          <ul className={`${styles.list} ${styles.surface} ${styles.addList}`} data-testid="set-add-list">
            {shown.map((r) => {
              const id = r.song.job_id;
              const mark = marks[id];
              const detail = [itemStateLabel(r.song.state), r.listed.meta].filter(Boolean).join(' · ');
              return (
                <li key={id} className={`${styles.row} ${styles.wrapRow}`} data-testid="set-add-song" data-job={id}>
                  <span className={styles.rowLink}>
                    <span className={styles.rowText}>
                      <span className={styles.rowTitle}>{r.listed.label}</span>
                      {detail ? <span className={styles.rowMeta}>{detail}</span> : null}
                    </span>
                  </span>
                  {!mark && inSet.includes(id) ? (
                    <span className={styles.inSet}>In this set</span>
                  ) : (
                    // Never `disabled`, and the same button throughout: it keeps the focus.
                    <button type="button" className={kit.secondary} aria-disabled={mark ? true : undefined} onClick={() => void add(r)} data-add="">
                      {mark === 'added' ? 'Added' : mark === 'adding' ? 'Adding…' : 'Add'}
                      <span className={styles.srOnly}> {r.listed.label}</span>
                    </button>
                  )}
                  {errors[id] ? (
                    <p className={`${styles.error} ${styles.rowError}`} role="alert" data-testid="set-add-song-error">
                      {errors[id]}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {library.kind === 'ok' && library.truncated ? <p className={styles.status}>Showing your newest 500 songs.</p> : null}
      </div>
    </>
  );
}
