'use client';

// The song library list (/history; Phase B, B1). Search, sort and the rows: live songs (a link
// to the player), and EXPIRED songs (migration 043) whose audio is gone: title, "BPM · key",
// "Audio expired", and one action: "Make it again" (its cost beside it, as in a set) for a link (one tap ->
// POST /api/library/remake -> the job page) or "Upload again" for an upload. "Remove" deletes
// an expired row's entry after a confirm; the bin on a song that still plays deletes the song
// itself (DELETE /api/library/songs/:jobId), after the same confirm. "Select" picks several and
// asks once for all of them (components/library/SongRemoval.tsx). Play along shows the same list,
// cut to the newest few (`home`, components/landing/YourSongs.tsx).
//
// Brand (brief §1): no lime here (the page has no primary fill: Re-make appears once per row,
// so it is a secondary control); no amber (amber belongs to the play screen); selected =
// #222 + a 2 px #fff edge; pills 22 px; every control >= 44 px.
import { kit } from '@/components/ui/PageKit';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BinButton,
  PickRow,
  RemoveSongsSheet,
  SELECT_FROM_SONGS,
  SelectBar,
  SongSearch,
  deleteSong,
  removedLine,
  sendDelete,
  type DeleteResult,
  type Removal,
} from '@/components/library/SongRemoval';
import { songName } from '@/lib/song-title';
import { StarterSongs } from '@/components/library/StarterSongs';
import { noteStemRetention } from '@/lib/play/stem-cache';
import {
  AUDIO_EXPIRED,
  DELETE_LABEL,
  REMAKE_BUSY_LABEL,
  REMAKE_COST,
  REMAKE_LABEL,
  SEARCH_FROM_SONGS,
  SORT_LABELS,
  UPLOAD_AGAIN_LABEL,
  filterSongs,
  readLastOpened,
  sortSongs,
  stateChip,
  type ListedSong,
  type SortMode,
} from '@/lib/library';

export interface LibraryListDeps {
  remake: (entryId: string) => Promise<{ ok: true; id: string } | { ok: false; message: string }>;
  remove: (entryId: string) => Promise<DeleteResult>;
  deleteSong: (jobId: string) => Promise<DeleteResult>;
  go: (href: string) => void;
  lastOpened: () => Record<string, number>;
}

export { DELETE_REPEAT_GUARD_MS } from '@/components/library/SongRemoval';

export const browserLibraryDeps: LibraryListDeps = {
  remake: async (entryId) => {
    try {
      const res = await fetch('/api/library/remake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entry_id: entryId }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (res.ok && typeof body.id === 'string') return { ok: true, id: body.id };
      return { ok: false, message: body.message ?? 'We could not make that song again. Please try again.' };
    } catch {
      return { ok: false, message: 'We couldn’t reach stem-loops. Check your connection and try again.' };
    }
  },
  remove: (entryId) => sendDelete(`/api/library/${encodeURIComponent(entryId)}`, 'We could not remove that song. Please try again.'),
  deleteSong,
  go: (href) => window.location.assign(href),
  lastOpened: () => {
    try {
      return readLastOpened(window.localStorage);
    } catch {
      return {};
    }
  },
};

/** Search and sort show from here up. */
export const TOOLS_FROM_SONGS = SEARCH_FROM_SONGS;

/** Back to the library after signing in again. */
const LIBRARY_SIGN_IN_HREF = '/login?return_to=/history';

const SORTS: readonly SortMode[] = ['recent', 'az'];

/** Library rows' server deadlines (never the browser-only guess) for the stem cache sweep. */
export function retentionNotes(songs: readonly ListedSong[]): { jobId: string; retainedUntil: number }[] {
  const out: { jobId: string; retainedUntil: number }[] = [];
  for (const s of songs) {
    if (s.source === 'library' && s.id && typeof s.expiresAtMs === 'number') out.push({ jobId: s.id, retainedUntil: s.expiresAtMs });
  }
  return out;
}

const secondary: React.CSSProperties = {
  minHeight: 44,
  padding: '0 14px',
  borderRadius: 'var(--radius-md)',
  border: '1.5px solid var(--border-control)',
  background: 'transparent',
  color: 'var(--text-primary)',
  font: 'inherit',
  fontSize: 14,
  fontWeight: 600,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  textDecoration: 'none',
  boxSizing: 'border-box',
  WebkitTapHighlightColor: 'transparent',
};
const textBtn: React.CSSProperties = {
  minHeight: 44,
  minWidth: 44,
  padding: '0 4px',
  background: 'none',
  border: 'none',
  color: 'var(--text-secondary)',
  font: 'inherit',
  fontSize: 14,
  textDecoration: 'underline',
  textUnderlineOffset: 4,
  cursor: 'pointer',
  WebkitTapHighlightColor: 'transparent',
};
const metaLine: React.CSSProperties = {
  display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, minHeight: 18, lineHeight: 18 / 13, color: 'var(--text-muted)', fontSize: 13,
};

export function LibraryList({
  songs,
  deps = browserLibraryDeps,
  newSongInHeader = true,
  onEmptied,
  home,
}: {
  songs: ListedSong[];
  deps?: LibraryListDeps;
  /** False when the page header shows no "+ New song" (signed out, failed read): the empty panel then links to it. */
  newSongInHeader?: boolean;
  /** Told once every listed song has been removed or deleted here. */
  onEmptied?: () => void;
  /**
   * On Play along (components/landing/YourSongs.tsx): the first `limit` songs until something is
   * typed in the search, no sort menu, and a link to the rest. Absent: the library page.
   */
  home?: { limit: number };
}) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortMode>('recent');
  // Read before the first draw: sorted a moment later, a long list moved under the reader and
  // pushed what the page had just scrolled to (a picked demo set, and its error) off screen.
  // Safe to read here: the list is never part of the server's or the hydration draw (the page
  // shows it only once its own first read is done).
  const [opened] = useState<Record<string, number>>(() => deps.lastOpened());
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ entryId: string; message: string } | null>(null);
  // The songs the confirm sheet asks about (one from a bin, or everything picked); null = closed.
  const [confirm, setConfirm] = useState<readonly Removal[] | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const note = useRef<HTMLParagraphElement | null>(null);
  const [removedNote, setRemovedNote] = useState('');
  // "Select": rows are checkboxes, and `picked` holds their keys. A pick outlives a search, and the
  // confirm sheet names every song, so one that is filtered out of sight is never deleted unseen.
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  // Which Re-make is current. Going anywhere else in this tab (another song, the menu, a demo set),
  // or coming Back to this page (bfcache), makes one in flight stale: its answer then opens nothing
  // and leaves no busy row behind (#1039 H33). Its song is still made; tapping Re-make again opens it
  // and spends nothing (api/library/remake).
  const req = useRef(0);
  const settle = () => {
    req.current += 1;
    setBusy(null);
  };
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) settle();
    };
    const onClick = (e: MouseEvent) => {
      // A new tab or window leaves this page as it is; so does a jump within it.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if ((e.target as Element | null)?.closest?.('a[href]:not([target="_blank"]):not([href^="#"]), button[data-demo-set]')) settle();
    };
    window.addEventListener('pageshow', onShow);
    document.addEventListener('click', onClick);
    return () => {
      req.current += 1; // the browser's Back inside the app takes the list away without a tap
      window.removeEventListener('pageshow', onShow);
      document.removeEventListener('click', onClick);
    };
  }, []);

  // Q2: the server's deletion deadlines, so the on-device stem copy of a song is swept once its
  // audio is gone even if it is never opened again (lib/play/stem-cache.ts). Never rejects.
  useEffect(() => {
    void noteStemRetention(retentionNotes(songs));
  }, [songs]);

  const kept = useMemo(() => songs.filter((s) => !removed.has(s.key)), [songs, removed]);
  const matching = useMemo(() => sortSongs(filterSongs(kept, query), sort, opened), [kept, query, sort, opened]);
  const cut = home && !query.trim() ? home.limit : Infinity;
  const shown = matching.slice(0, cut);

  const libraryEmpty = useMemo(() => songs.every((s) => removed.has(s.key)), [songs, removed]);

  useEffect(() => {
    if (libraryEmpty) onEmptied?.();
  }, [libraryEmpty, onEmptied]);

  async function remake(s: ListedSong) {
    if (!s.entryId || busy) return;
    const mine = ++req.current;
    setBusy(s.entryId);
    setRowError(null);
    const r = await deps.remake(s.entryId);
    if (req.current !== mine) return;
    if (r.ok) {
      deps.go(`/jobs/${r.id}`);
      return;
    }
    setBusy(null);
    setRowError({ entryId: s.entryId, message: r.message });
  }

  const removal = (s: ListedSong): Removal =>
    s.entryId
      ? { key: s.key, label: s.label, kind: 'remove', detail: stateChip(s.state) ?? undefined, run: () => deps.remove(s.entryId as string) }
      : { key: s.key, label: s.label, kind: 'delete', failed: s.state === 'failed', detail: s.state === 'failed' ? stateChip(s.state) ?? undefined : undefined, run: () => deps.deleteSong(s.id as string) };
  const ask = (items: readonly Removal[], el: HTMLElement) => {
    opener.current = el;
    setRemovedNote('');
    setConfirm(items);
  };
  const askRemove = (s: ListedSong) => (el: HTMLElement) => ask([removal(s)], el);
  const pickedSongs = kept.filter((s) => picked.has(s.key));
  const setSelect = (on: boolean) => {
    setSelecting(on);
    setPicked(new Set());
    setRemovedNote('');
  };
  const togglePick = (key: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const onRemoved = (item: Removal) => {
    setRemoved((prev) => new Set(prev).add(item.key));
  };
  const onConfirmClosed = (gone: readonly Removal[]) => {
    setConfirm(null);
    if (gone.length === 0) return;
    // Some songs may still be picked (they could not be deleted): stay in Select, so they are one press away.
    if (selecting && pickedSongs.some((s) => !gone.some((g) => g.key === s.key))) return;
    setSelecting(false);
    setPicked(new Set());
    setRemovedNote(removedLine(gone));
  };

  // Removing a song does not shorten `songs`, so a typed search never disappears mid-visit.
  const showTools = home ? songs.length > home.limit : songs.length >= TOOLS_FROM_SONGS;

  return (
    <>
      {showTools ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '24px 0 4px' }} data-testid="library-tools">
          <SongSearch value={query} onChange={setQuery} />
          {/* UI audit round 5: the sort is a quiet menu, so it can't be mistaken for the Songs | Set lists switch. */}
          {home ? null : (
            <label className={kit.sortWrap} data-testid="library-sort">
              <span className={kit.srOnly}>Sort songs</span>
              <select className={kit.sort} value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
                {SORTS.map((m) => (
                  <option key={m} value={m} data-sort={m}>
                    {SORT_LABELS[m]}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      ) : null}

      <SelectBar
        selecting={selecting}
        picked={pickedSongs.length}
        removing={pickedSongs.length > 0 && pickedSongs.every((s) => s.entryId !== null)}
        canSelect={kept.filter(canRemove).length >= SELECT_FROM_SONGS}
        note={removedNote}
        noteRef={note}
        onToggle={() => setSelect(!selecting)}
        onDelete={(el) => ask(pickedSongs.map(removal), el)}
      />

      {shown.length === 0 && libraryEmpty ? home ? (
        <p style={{ color: 'var(--text-muted)', margin: 0 }} data-testid="library-empty">
          No songs left. Paste one to start again.
        </p>
      ) : (
        <div data-testid="library-empty">
          <StarterSongs lead="No songs left in your library." newSongInHeader={newSongInHeader} />
        </div>
      ) : shown.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }} role="status" data-testid="library-no-match">
          No songs match “{query.trim()}”.
        </p>
      ) : (
        <ul className="jp-list">
          {shown.map((s) =>
            selecting ? (
              <li key={s.key}>
                <PickRow name={spokenName(s)} checked={picked.has(s.key)} onToggle={canRemove(s) ? () => togglePick(s.key) : null}>
                  <span className="jp-row" data-source={s.source} data-state={s.state} style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 13 }}>
                    <SongFace s={s} />
                  </span>
                </PickRow>
              </li>
            ) : s.state === 'expired' ? (
              <ExpiredRow
                key={s.key}
                s={s}
                busy={busy === s.entryId}
                disabled={busy !== null}
                error={rowError?.entryId === s.entryId ? rowError.message : null}
                onRemake={() => remake(s)}
                onRemove={askRemove(s)}
              />
            ) : (
              <LiveRow key={s.key} s={s} onDelete={askRemove(s)} />
            ),
          )}
        </ul>
      )}

      {/* While picking there is no link: leaving would drop the picks, and the search reaches every song. */}
      {matching.length > shown.length && selecting ? (
        <p style={{ margin: '12px 4px 0', color: 'var(--text-muted)', fontSize: 14 }} data-testid="home-search-hint">
          Search to pick from all {matching.length} songs.
        </p>
      ) : matching.length > shown.length ? (
        <p style={{ margin: '4px 0 0' }}>
          <a href="/history" className="jp-all-songs" data-testid="home-all-songs">
            All {matching.length} songs
          </a>
        </p>
      ) : null}

      <RemoveSongsSheet
        items={confirm}
        onRemoved={onRemoved}
        onClose={onConfirmClosed}
        returnFocus={() => (opener.current?.isConnected ? opener.current : note.current)}
        signInHref={home ? '/login' : LIBRARY_SIGN_IN_HREF}
      />
    </>
  );
}

/** The account's own song, once it plays (JON 30B-DELETE) or didn't finish (JON 30V-DELETE), or the line of one whose audio is gone. */
const canRemove = (s: ListedSong): boolean =>
  s.entryId !== null || (s.source === 'library' && (s.state === 'ready' || s.state === 'failed') && !s.isDemo);

/** "Creedence Clearwater Revival · A major": whole, on two lines where one is too short. The key is
 *  split only where it does not fit a line of its own (very large text). */
function SongMeta({ artist, facts }: { artist: string | null; facts: string | null | undefined }) {
  if (!artist && !facts) return null;
  return (
    <span data-testid="song-meta" style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
      {artist}
      {artist && facts ? ' \u00b7 ' : null}
      {facts ? <span style={{ display: 'inline-block' }}>{facts}</span> : null}
    </span>
  );
}

/** "Self, 100 BPM · A major", "Self, Didn’t finish": what a row shows, for a control that stands for the song. */
const spokenName = (s: ListedSong): string => [s.label, s.meta, stateChip(s.state)].filter(Boolean).join(', ');

/** A song's picture, name and facts: what a row shows, whether it is a link or a checkbox. */
function SongFace({ s }: { s: ListedSong }) {
  const chip = stateChip(s.state);
  const name = songName(s.label);
  return (
    <>
      <SongThumb url={s.thumbUrl} failed={s.state === 'failed'} dim={s.state === 'expired'} />
      {/* QA A-06: the title gets the row's width (two lines on a phone), with the status
          and BPM · key under it. No deletion countdown (Jon, 2026-11-30). */}
      <span style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: '1 1 auto' }}>
        <span className="jp-row-id" data-testid="song-title" style={{ fontSize: s.source === 'browser' ? 13 : 16 }}>
          {name.song}
        </span>
        {chip || name.artist || s.meta ? (
          <span style={metaLine}>
            <SongMeta artist={name.artist} facts={s.meta} />
            {chip ? (
              <span className="jp-chip" data-testid="song-status" data-state={s.state}>
                {chip}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </>
  );
}

function LiveRow({ s, onDelete }: { s: ListedSong; onDelete: (el: HTMLElement) => void }) {
  const removable = canRemove(s);
  return (
    <li className={removable ? 'jp-with-action' : undefined}>
      <a
        href={`/jobs/${s.id}`}
        className="jp-row"
        data-source={s.source}
        data-state={s.state}
        style={{
          display: 'flex', alignItems: 'center', textDecoration: 'none',
          fontFamily: s.source === 'browser' ? 'var(--font-mono, monospace)' : undefined,
          fontSize: 13, gap: 12,
        }}
      >
        <SongFace s={s} />
      </a>
      {removable ? <BinButton label={DELETE_LABEL} name={s.state === 'failed' ? spokenName(s) : s.label} onPress={onDelete} /> : null}
    </li>
  );
}

function ExpiredRow({
  s,
  busy,
  disabled,
  error,
  onRemake,
  onRemove,
}: {
  s: ListedSong;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onRemake: () => void;
  onRemove: (el: HTMLElement) => void;
}) {
  const name = songName(s.label);
  return (
    <li data-testid="library-entry" data-entry={s.entryId ?? undefined}>
      <div
        className="jp-row"
        data-source="entry"
        data-state="expired"
        style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 14px' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <SongThumb url={s.thumbUrl} failed={false} dim />
          <span style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: '1 1 auto' }}>
            <span className="jp-row-id" data-testid="song-title" style={{ fontSize: 16 }}>
              {name.song}
            </span>
            <span style={metaLine}>
              <SongMeta artist={name.artist} facts={s.meta} />
            </span>
            <span style={metaLine} data-testid="song-status" data-state="expired">
              {AUDIO_EXPIRED}
            </span>
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px 12px', flexWrap: 'wrap' }}>
          {s.isUpload ? (
            <a href="/" style={secondary} data-testid="library-upload-again" aria-label={`${UPLOAD_AGAIN_LABEL}: ${s.label}`}>
              {UPLOAD_AGAIN_LABEL}
            </a>
          ) : (
            <button
              type="button"
              onClick={onRemake}
              disabled={disabled}
              aria-busy={busy || undefined}
              aria-label={`${busy ? REMAKE_BUSY_LABEL : REMAKE_LABEL}: ${s.label}`}
              aria-describedby={`remake-cost-${s.entryId}`}
              data-testid="library-remake"
              style={{ ...secondary, opacity: disabled && !busy ? 0.6 : 1, cursor: disabled ? 'progress' : 'pointer' }}
            >
              {busy ? REMAKE_BUSY_LABEL : REMAKE_LABEL}
            </button>
          )}
          {s.isUpload ? null : (
            <span id={`remake-cost-${s.entryId}`} data-testid="library-remake-cost" style={{ color: 'var(--text-secondary)', fontSize: 14, lineHeight: 1.4 }}>
              {REMAKE_COST}
            </span>
          )}
          <button type="button" onClick={(e) => onRemove(e.currentTarget)} style={textBtn} data-testid="library-remove" aria-label={`Remove: ${s.label}`}>
            Remove
          </button>
        </div>
        {error ? (
          <p role="alert" data-testid="library-remake-error" style={{ color: 'var(--text-secondary)', margin: 0, fontSize: 14 }}>
            {error}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The row's picture (QA A-06). The video's own thumbnail (P5.1, lib/song-thumb.ts) —
 * a plain <img>: next/image would proxy a third-party image through our server;
 * no-referrer keeps this page's address out of YouTube's logs; alt="" because the
 * title beside it names the song. When the image fails to load, or the song failed,
 * a neutral placeholder of the same size takes its place, never the browser's
 * broken-image icon. An expired song's picture is dimmed (its audio is gone).
 */
function SongThumb({ url, failed, dim = false }: { url: string | null; failed: boolean; dim?: boolean }) {
  const [broken, setBroken] = useState(false);
  const box: React.CSSProperties = { flex: 'none', width: 64, height: 36, borderRadius: 4 };
  if (!url || broken || failed) {
    return (
      <span
        aria-hidden="true"
        data-testid="song-thumb-placeholder"
        className="jp-thumb-empty"
        style={{ ...box, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
      >
        {failed ? '!' : null}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt=""
      width={64}
      height={36}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      data-testid="song-thumb"
      onError={() => setBroken(true)}
      style={{ ...box, objectFit: 'cover', opacity: dim ? 0.5 : 1 }}
    />
  );
}
