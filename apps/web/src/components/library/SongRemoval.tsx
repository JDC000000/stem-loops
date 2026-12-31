'use client';

// Deleting songs, one or several, wherever the account's songs are listed (Jon, 2026-12-30, 30V):
// the song library and Play along (LibraryList), and Download loops (LoopsView). One confirm sheet,
// one "Select" bar and one search box, so the lists can't drift apart.
//
// SEVERAL songs are deleted ONE AFTER ANOTHER through the same owner-only routes as one song: there
// is no bulk route. Each song leaves its list as soon as the server says it is gone, so a run that
// stops half way (lost network, signed out) never hides a song that is still there, and the sheet
// keeps the ones that are left, with why.
import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { Sheet } from '@/components/play/Sheet';
import { kit } from '@/components/ui/PageKit';
import { removeFromHistory } from '@/lib/history';
import { DELETE_LABEL, DELETE_NOTE, DELETE_NOTE_FAILED, DELETE_NOTE_FAILED_MANY, DELETE_NOTE_MANY, REMOVE_NOTE, REMOVE_NOTE_MANY } from '@/lib/library';
import { purgeStemCacheJob } from '@/lib/play/stem-cache';
import { SONG_DELETED_EVENT } from '@/lib/song-events';

/** `signedOut`: only signing in again helps, so the message carries a link to it. `offline`: the server was not reached. */
export type DeleteResult = { ok: true } | { ok: false; message: string; signedOut?: boolean; offline?: boolean };

/** One DELETE. NOT_FOUND counts as done: already gone (on another device, or just expired), which is what was asked for. */
export async function sendDelete(url: string, failed: string): Promise<DeleteResult> {
  try {
    const res = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout?.(20_000) });
    const body = (await res.json().catch(() => ({}))) as { error_code?: string; message?: string };
    if (res.ok || body.error_code === 'NOT_FOUND') return { ok: true };
    return { ok: false, message: body.message ?? failed, signedOut: body.error_code === 'AUTH_REQUIRED' };
  } catch {
    return { ok: false, offline: true, message: 'We couldn’t reach stem-loops. Check your connection and try again.' };
  }
}

/** Delete one of the account's songs, and everything this browser kept of it. */
export async function deleteSong(jobId: string): Promise<DeleteResult> {
  const r = await sendDelete(`/api/library/songs/${encodeURIComponent(jobId)}`, 'We could not delete that song. Please try again.');
  if (!r.ok) return r;
  // Nothing of it stays on this device either: the audio kept for a quick start, and the history row.
  removeFromHistory(jobId);
  void purgeStemCacheJob(jobId);
  window.dispatchEvent(new Event(SONG_DELETED_EVENT));
  return r;
}

/**
 * How long the confirm sheet ignores presses after it opens. It opens under the finger, so the
 * second tap of a double tap on the bin can land on "Delete song", which can't be undone. Each
 * ignored press starts the wait again, so a run of quick taps never gets through either. Clicks
 * from a keyboard or a screen reader wait too, on purpose: half a second is a small price here.
 */
export const DELETE_REPEAT_GUARD_MS = 500;

/** "Select" is offered from this many songs that can be deleted: for one, its own bin is quicker. */
export const SELECT_FROM_SONGS = 2;

export type Removal = {
  key: string;
  label: string;
  /** 'delete' a song that has audio; 'remove' the line of one whose audio is already gone. */
  kind: 'delete' | 'remove';
  /** A song that didn't finish: the sheet does not talk of music it never had. */
  failed?: boolean;
  /** Said after the name in the sheet's list, so a failed try and the good copy can be told apart. */
  detail?: string;
  run: () => Promise<DeleteResult>;
};

/** "Deleted “Self”." / "Deleted 3 songs.", said once the sheet has closed. */
export function removedLine(gone: readonly Removal[]): string {
  if (gone.length === 0) return '';
  const deleted = gone.some((r) => r.kind === 'delete');
  if (gone.length > 1) return `${deleted ? 'Deleted' : 'Removed'} ${gone.length} songs${deleted ? '' : ' from your library'}.`;
  return deleted ? `Deleted “${gone[0].label}”.` : `Removed “${gone[0].label}” from your library.`;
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
  flex: '0 0 auto',
  WebkitTapHighlightColor: 'transparent',
};

/**
 * "Delete “Self”?" or "Delete 3 songs?", with every song named. `items` null = closed.
 * `onRemoved` is told about each song as it goes; `onClose` gets everything that went, once.
 */
export function RemoveSongsSheet({
  items,
  onRemoved,
  onClose,
  returnFocus,
  signInHref,
}: {
  items: readonly Removal[] | null;
  onRemoved: (item: Removal) => void;
  onClose: (gone: readonly Removal[]) => void;
  returnFocus: () => HTMLElement | null;
  signInHref: string;
}) {
  const [gone, setGone] = useState<readonly Removal[]>([]);
  const [error, setError] = useState<{ message: string; signedOut?: boolean } | null>(null);
  // Which song of how many is being deleted now; null = nothing is.
  const [running, setRunning] = useState<{ at: number; of: number } | null>(null);
  // "Stop" during a run of several: the song under way finishes, the next one is not sent.
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);
  useEffect(() => () => { stop.current = true; }, []);
  // When the sheet opened, or when a press on it was last ignored. Set once it is on screen, not at the tap.
  const guardFrom = useRef(0);
  useEffect(() => {
    if (!items) return;
    guardFrom.current = Date.now();
    setGone([]);
    setError(null);
  }, [items]);
  const isRepeat = (e: ReactMouseEvent) => {
    // When it was pressed, not when a busy phone got round to it.
    const pressedAt = Date.now() - Math.max(0, performance.now() - e.timeStamp);
    if (pressedAt - guardFrom.current >= DELETE_REPEAT_GUARD_MS) return false;
    guardFrom.current = Math.max(guardFrom.current, pressedAt);
    return true;
  };

  const left = (items ?? []).filter((i) => !gone.includes(i));
  const many = (items ?? []).length > 1;
  const deleting = left.some((i) => i.kind === 'delete');
  const failedOnly = left.length > 0 && left.every((i) => i.failed);
  const note = !deleting
    ? many ? REMOVE_NOTE_MANY : REMOVE_NOTE
    : failedOnly
      ? many ? DELETE_NOTE_FAILED_MANY : DELETE_NOTE_FAILED
      : many ? DELETE_NOTE_MANY : DELETE_NOTE;

  async function run(e: ReactMouseEvent) {
    if (!items || running || isRepeat(e)) return;
    setError(null);
    stop.current = false;
    const done = [...gone];
    let failed: Extract<DeleteResult, { ok: false }> | null = null;
    for (const [i, item] of left.entries()) {
      if (stop.current) break;
      setRunning({ at: i + 1, of: left.length });
      const r = await item.run();
      if (r.ok) {
        done.push(item);
        setGone([...done]);
        onRemoved(item);
        continue;
      }
      failed ??= r;
      // The rest would fail the same way: stop, and keep them on the sheet.
      if (r.signedOut || r.offline) {
        failed = r;
        break;
      }
    }
    setRunning(null);
    setStopping(false);
    if (failed) setError({ message: done.length > 0 ? `${done.some((d) => d.kind === 'delete') ? 'Deleted' : 'Removed'} ${done.length} of ${items.length}. ${failed.message}` : failed.message, signedOut: failed.signedOut });
    else onClose(done);
  }

  // Songs being deleted keep the sheet open until the answer: closing it would hide a failure.
  // Closing it during a run of several stops the run instead, after the song under way.
  const close = () => {
    if (!running) return onClose(gone);
    if (running.at < running.of) {
      stop.current = true;
      setStopping(true);
    }
  };
  const canStop = running !== null && running.at < running.of && !stopping;

  const title = many
    ? `${deleting ? 'Delete' : 'Remove'} ${left.length} ${left.length === 1 ? 'song' : 'songs'}${deleting ? '' : ' from your library'}?`
    : deleting
      ? `Delete “${left[0]?.label}”?`
      : `Remove “${left[0]?.label}” from your library?`;
  const action = running
    ? running.of > 1
      ? `Deleting ${running.at} of ${running.of}…`
      : 'Deleting…'
    : left.length > 1
      ? `${deleting ? 'Delete' : 'Remove'} ${left.length} songs`
      : deleting
        ? DELETE_LABEL
        : 'Remove';

  return (
    <Sheet
      open={items !== null}
      onClose={close}
      labelledBy="library-remove-title"
      returnFocus={returnFocus}
      testId="library-remove-sheet"
      backdropHoldMs={DELETE_REPEAT_GUARD_MS}
    >
      <div
        style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 4px 8px', minHeight: 0, overflowY: 'auto' }}
        // A key held down on the bin must not press the button that takes focus next.
        onKeyDown={(e) => {
          if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
        }}
      >
        <h2 id="library-remove-title" style={{ fontSize: 20, margin: 0, overflowWrap: 'anywhere' }}>
          {title}
        </h2>
        {many ? (
          <ul className="jp-remove-names" data-testid="library-remove-names">
            {left.map((i) => (
              <li key={i.key}>
                {i.label}
                {i.detail ? <span className="jp-remove-detail"> · {i.detail}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        <p style={{ color: 'var(--text-muted)', margin: 0, fontSize: 14 }}>
          {note}
        </p>
        {error ? (
          <p role="alert" style={{ color: 'var(--status-failed)', margin: 0, fontSize: 14 }}>
            {error.message}
            {error.signedOut ? (
              <>
                {' '}
                <a href={signInHref} className="jp-remove-sign-in">
                  Sign in
                </a>
              </>
            ) : null}
          </p>
        ) : null}
        <button
          type="button"
          onClick={run}
          aria-disabled={running !== null || undefined}
          data-testid="library-remove-confirm"
          style={{ ...secondary, borderColor: 'var(--status-failed)', color: 'var(--status-failed)' }}
        >
          {action}
        </button>
        <button type="button" data-autofocus onClick={(e) => { if (!isRepeat(e)) close(); }} aria-disabled={(running !== null && !canStop) || undefined} data-testid="library-remove-keep" style={secondary}>
          {stopping ? 'Stopping…' : canStop ? 'Stop' : many ? 'Keep them' : 'Keep it'}
        </button>
      </div>
    </Sheet>
  );
}

/** The bin at the end of a song's row. */
export function BinButton({ label, name, onPress }: { label: string; name: string; onPress: (el: HTMLElement) => void }) {
  return (
    <button
      type="button"
      className="jp-action"
      onClick={(e) => onPress(e.currentTarget)}
      aria-label={`${label}: ${name}`}
      title={label}
      data-testid="library-delete"
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" />
      </svg>
    </button>
  );
}

/**
 * The line over a list: what just happened on the left, "Select" on the right. While songs are being
 * picked it stays at the top of the screen, with how many are picked and the one button that deletes
 * them. "Select" and "Cancel" are one button, so the focus stays where it was.
 */
export function SelectBar({
  selecting,
  picked,
  removing = false,
  canSelect,
  note,
  noteRef,
  onToggle,
  onDelete,
}: {
  selecting: boolean;
  picked: number;
  /** Everything picked is a line without audio: the button says "Remove", as the sheet will. */
  removing?: boolean;
  canSelect: boolean;
  note: string;
  noteRef: React.Ref<HTMLParagraphElement>;
  onToggle: () => void;
  onDelete: (el: HTMLElement) => void;
}) {
  const verb = removing ? 'Remove' : 'Delete';
  return (
    <div className="jp-select-bar" data-empty={!selecting && !canSelect && !note ? 'true' : undefined} data-selecting={selecting ? 'true' : undefined} data-testid="select-bar">
      <p ref={noteRef} role="status" tabIndex={-1} data-testid="library-removed-note">
        {selecting ? (picked === 0 ? 'Pick the songs to delete.' : `${picked} picked`) : note}
      </p>
      {selecting ? (
        <button
          type="button"
          className="jp-select-delete"
          aria-disabled={picked === 0 || undefined}
          onClick={(e) => { if (picked > 0) onDelete(e.currentTarget); }}
          data-testid="select-delete"
        >
          {picked > 1 ? `${verb} ${picked} songs` : verb}
        </button>
      ) : null}
      {canSelect || selecting ? (
        <button type="button" className="jp-select-toggle" onClick={onToggle} data-testid="select-toggle" aria-label={selecting ? undefined : 'Select songs to delete'}>
          {selecting ? 'Cancel' : 'Select'}
        </button>
      ) : null}
    </div>
  );
}

/** A song's row while songs are being picked: the row's own look, with a checkbox instead of a link. */
export function PickRow({ name, checked, onToggle, children }: { name: string; checked: boolean; onToggle: (() => void) | null; children: ReactNode }) {
  if (!onToggle) {
    return (
      <div className="jp-pick" data-testid="pick-row" data-off="true">
        <span className="jp-pick-box" aria-hidden="true" />
        {children}
      </div>
    );
  }
  return (
    <label className="jp-pick" data-testid="pick-row" data-picked={checked ? 'true' : undefined}>
      <input type="checkbox" className="jp-pick-box" checked={checked} onChange={onToggle} aria-label={name} />
      {children}
    </label>
  );
}

/** The search box over a list of songs. No visible label: the placeholder says it (design audit 2026-11-30, #11). */
export function SongSearch({ value, onChange, id = 'library-search' }: { value: string; onChange: (v: string) => void; id?: string }) {
  return (
    <input
      id={id}
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Search your songs"
      aria-label="Search your songs"
      autoComplete="off"
      data-testid="library-search"
      className={kit.search}
    />
  );
}
