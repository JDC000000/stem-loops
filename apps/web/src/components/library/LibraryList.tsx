'use client';

// The song library list (/history; Phase B, B1). Search, sort and the rows: live songs (a link
// to the player), and EXPIRED songs (migration 043) whose audio is gone: title, "BPM · key",
// "Audio expired", and one action: "Make it again" (its cost beside it, as in a set) for a link (one tap ->
// POST /api/library/remake -> the job page) or "Upload again" for an upload. "Remove" deletes
// an expired row's entry after a confirm; the bin on a song that still plays deletes the song
// itself (DELETE /api/library/songs/:jobId), after the same confirm.
//
// Brand (brief §1): no lime here (the page has no primary fill: Re-make appears once per row,
// so it is a secondary control); no amber (amber belongs to the play screen); selected =
// #222 + a 2 px #fff edge; pills 22 px; every control >= 44 px.
import { kit } from '@/components/ui/PageKit';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { Sheet } from '@/components/play/Sheet';
import { songName } from '@/lib/song-title';
import { StarterSongs } from '@/components/library/StarterSongs';
import { noteStemRetention, purgeStemCacheJob } from '@/lib/play/stem-cache';
import { removeFromHistory } from '@/lib/history';
import {
  AUDIO_EXPIRED,
  DELETE_LABEL,
  DELETE_NOTE,
  REMAKE_BUSY_LABEL,
  REMAKE_COST,
  REMAKE_LABEL,
  REMOVE_NOTE,
  SORT_LABELS,
  UPLOAD_AGAIN_LABEL,
  filterSongs,
  readLastOpened,
  sortSongs,
  stateChip,
  type ListedSong,
  type SortMode,
} from '@/lib/library';

/** `signedOut`: only signing in again helps, so the message carries a link to it. */
export type DeleteResult = { ok: true } | { ok: false; message: string; signedOut?: boolean };

/** One DELETE. NOT_FOUND counts as done: already gone (on another device, or just expired), which is what was asked for. */
async function sendDelete(url: string, failed: string): Promise<DeleteResult> {
  try {
    const res = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout?.(20_000) });
    const body = (await res.json().catch(() => ({}))) as { error_code?: string; message?: string };
    if (res.ok || body.error_code === 'NOT_FOUND') return { ok: true };
    return { ok: false, message: body.message ?? failed, signedOut: body.error_code === 'AUTH_REQUIRED' };
  } catch {
    return { ok: false, message: 'We couldn’t reach stem-loops. Check your connection and try again.' };
  }
}

export interface LibraryListDeps {
  remake: (entryId: string) => Promise<{ ok: true; id: string } | { ok: false; message: string }>;
  remove: (entryId: string) => Promise<DeleteResult>;
  deleteSong: (jobId: string) => Promise<DeleteResult>;
  go: (href: string) => void;
  lastOpened: () => Record<string, number>;
}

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
  deleteSong: async (jobId) => {
    const r = await sendDelete(`/api/library/songs/${encodeURIComponent(jobId)}`, 'We could not delete that song. Please try again.');
    if (!r.ok) return r;
    // Nothing of it stays on this device either: the audio kept for a quick start, and the history row.
    removeFromHistory(jobId);
    void purgeStemCacheJob(jobId);
    return r;
  },
  go: (href) => window.location.assign(href),
  lastOpened: () => {
    try {
      return readLastOpened(window.localStorage);
    } catch {
      return {};
    }
  },
};

/**
 * How long the confirm sheet ignores presses after it opens. It opens under the finger, so the
 * second tap of a double tap on the bin can land on "Delete song", which can't be undone. Each
 * ignored press starts the wait again, so a run of quick taps never gets through either. Clicks
 * from a keyboard or a screen reader wait too, on purpose: half a second is a small price here.
 */
export const DELETE_REPEAT_GUARD_MS = 500;

/** Fewer songs than this fit on one screen: a search box and a sort menu would only push them down. */
export const TOOLS_FROM_SONGS = 8;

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
}: {
  songs: ListedSong[];
  deps?: LibraryListDeps;
  /** False when the page header shows no "+ New song" (signed out, failed read): the empty panel then links to it. */
  newSongInHeader?: boolean;
  /** Told once every listed song has been removed or deleted here. */
  onEmptied?: () => void;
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
  const [confirm, setConfirm] = useState<ListedSong | null>(null);
  const [removeError, setRemoveError] = useState<{ message: string; signedOut?: boolean } | null>(null);
  const [removing, setRemoving] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  // When the sheet opened, or when a press on it was last ignored. Set once it is on screen, not at the tap.
  const guardFrom = useRef(0);
  useEffect(() => {
    if (confirm) guardFrom.current = Date.now();
  }, [confirm]);
  const isRepeat = (e: ReactMouseEvent) => {
    // When it was pressed, not when a busy phone got round to it.
    const pressedAt = Date.now() - Math.max(0, performance.now() - e.timeStamp);
    if (pressedAt - guardFrom.current >= DELETE_REPEAT_GUARD_MS) return false;
    guardFrom.current = Math.max(guardFrom.current, pressedAt);
    return true;
  };
  const note = useRef<HTMLParagraphElement | null>(null);
  const [removedNote, setRemovedNote] = useState('');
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

  const shown = useMemo(
    () => sortSongs(filterSongs(songs.filter((s) => !removed.has(s.key)), query), sort, opened),
    [songs, removed, query, sort, opened],
  );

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

  async function doRemove(e: ReactMouseEvent) {
    const s = confirm;
    if (!s || removing || isRepeat(e)) return;
    setRemoveError(null);
    setRemoving(true);
    const r = s.entryId ? await deps.remove(s.entryId) : await deps.deleteSong(s.id as string);
    setRemoving(false);
    if (r.ok) {
      setRemoved((prev) => new Set(prev).add(s.key));
      setRemovedNote(s.entryId ? `Removed “${s.label}” from your library.` : `Deleted “${s.label}”.`);
      setConfirm(null);
    } else {
      setRemoveError(r);
    }
  }

  const askRemove = (s: ListedSong) => (el: HTMLElement) => {
    opener.current = el;
    setRemoveError(null);
    setRemovedNote('');
    setConfirm(s);
  };
  // A song being deleted keeps its sheet open until the answer: closing it would hide a failure.
  const closeConfirm = () => {
    if (!removing) setConfirm(null);
  };
  const deleting = confirm !== null && !confirm.entryId;

  // Removing a song does not shorten `songs`, so a typed search never disappears mid-visit.
  const showTools = songs.length >= TOOLS_FROM_SONGS;

  return (
    <>
      {showTools ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '24px 0 16px' }} data-testid="library-tools">
          {/* Design audit 2026-11-30, #11: no visible label; the placeholder says it, and
              aria-label keeps the box's accessible name for screen readers. */}
          <input
            id="library-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search your songs"
            aria-label="Search your songs"
            autoComplete="off"
            data-testid="library-search"
            className={kit.search}
          />
          {/* UI audit round 5: the sort is a quiet menu, so it can't be mistaken for the Songs | Set lists switch. */}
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
        </div>
      ) : null}

      <p
        ref={note}
        role="status"
        tabIndex={-1}
        data-testid="library-removed-note"
        style={{ color: 'var(--text-muted)', fontSize: 14, margin: showTools ? '0 0 8px' : '16px 0 8px', outline: 'none' }}
      >
        {removedNote}
      </p>

      {shown.length === 0 && libraryEmpty ? (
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
            s.state === 'expired' ? (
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

      <Sheet
        open={confirm !== null}
        onClose={closeConfirm}
        labelledBy="library-remove-title"
        returnFocus={() => (opener.current?.isConnected ? opener.current : note.current)}
        testId="library-remove-sheet"
        backdropHoldMs={DELETE_REPEAT_GUARD_MS}
      >
        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 4px 8px' }}
          // A key held down on the bin must not press the button that takes focus next.
          onKeyDown={(e) => {
            if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
          }}
        >
          <h2 id="library-remove-title" style={{ fontSize: 20, margin: 0, overflowWrap: 'anywhere' }}>
            {deleting ? `Delete “${confirm?.label}”?` : `Remove “${confirm?.label}” from your library?`}
          </h2>
          <p style={{ color: 'var(--text-muted)', margin: 0, fontSize: 14 }}>{deleting ? DELETE_NOTE : REMOVE_NOTE}</p>
          {removeError ? (
            <p role="alert" style={{ color: 'var(--status-failed)', margin: 0, fontSize: 14 }}>
              {removeError.message}
              {removeError.signedOut ? (
                <>
                  {' '}
                  <a href={LIBRARY_SIGN_IN_HREF} style={{ ...textBtn, color: 'var(--text-primary)', display: 'inline-flex', alignItems: 'center' }}>
                    Sign in
                  </a>
                </>
              ) : null}
            </p>
          ) : null}
          <button
            type="button"
            onClick={doRemove}
            aria-disabled={removing || undefined}
            data-testid="library-remove-confirm"
            style={{ ...secondary, borderColor: 'var(--status-failed)', color: 'var(--status-failed)' }}
          >
            {deleting ? (removing ? 'Deleting…' : DELETE_LABEL) : 'Remove'}
          </button>
          <button type="button" data-autofocus onClick={(e) => { if (!isRepeat(e)) closeConfirm(); }} style={secondary}>
            Keep it
          </button>
        </div>
      </Sheet>
    </>
  );
}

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

function LiveRow({ s, onDelete }: { s: ListedSong; onDelete: (el: HTMLElement) => void }) {
  const chip = stateChip(s.state);
  const name = songName(s.label);
  // Only a song that still plays, and only the account's own (JON 30B-DELETE).
  const canDelete = s.source === 'library' && s.state === 'ready' && !s.isDemo;
  return (
    <li className={canDelete ? 'jp-with-action' : undefined}>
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
        <SongThumb url={s.thumbUrl} failed={s.state === 'failed'} />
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
      </a>
      {canDelete ? (
        <button
          type="button"
          className="jp-action"
          onClick={(e) => onDelete(e.currentTarget)}
          aria-label={`${DELETE_LABEL}: ${s.label}`}
          title={DELETE_LABEL}
          data-testid="library-delete"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" />
          </svg>
        </button>
      ) : null}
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
