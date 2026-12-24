'use client';

// The player's set-list actions (#322; Phase B, B2), from the ⋯ menu:
//
//   "Add to set list…"         the ONE menu entry (design D6, audit #2). It opens a sheet:
//   "Add to <last-used list>"  first in the sheet, one tap: adds the song, says so and closes
//                              the sheet (AC 7). The last-used list is the most recently
//                              changed one (GET /api/set-lists orders by it). Not shown when
//                              the song is already in that list (its row below is ticked).
//   the checklist              every list (a song may be in several; ticking adds, unticking
//                              takes it out) with "New set list" inline.
//
// Signed out, the checklist says to sign in (set lists belong to an account). Nothing here is
// plan-gated: Free, Pro and Studio alike. No lime: the player's one lime fill is Play.
import { useCallback, useEffect, useState } from 'react';
import { Sheet } from '@/components/play/Sheet';
import { fieldStyle } from '@/lib/ui/form-styles';
import { canAddList, checkSetListName, defaultSetListName, type SetListSummary } from '@/lib/set-lists';
import { mayBeSignedIn } from '@/lib/session-hint';
import styles from './SetLists.module.css';

type Lists = { kind: 'loading' } | { kind: 'ok'; lists: SetListSummary[] } | { kind: 'signed_out' } | { kind: 'error' };

/** GET /api/set-lists?job=<id>, re-readable. */
function useSetLists(jobId: string, active: boolean) {
  const [state, setState] = useState<Lists>({ kind: 'loading' });
  const load = useCallback(async () => {
    // QA-04 (#555): no session cookie, no request (it could only be a 401 and a console error).
    if (!mayBeSignedIn()) return setState({ kind: 'signed_out' });
    try {
      const res = await fetch(`/api/set-lists?job=${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      if (res.status === 401) return setState({ kind: 'signed_out' });
      if (!res.ok) return setState({ kind: 'error' });
      const body = (await res.json()) as { lists?: SetListSummary[] };
      setState({ kind: 'ok', lists: body.lists ?? [] });
    } catch {
      setState({ kind: 'error' });
    }
  }, [jobId]);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);
  return { state, load };
}

// KPI board: set_list_add (imported here, away from the imports at the top of the file).
import { practiceEvents } from '@/lib/practice-events';

async function addTo(listId: string, jobId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/set-lists/${encodeURIComponent(listId)}/songs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: jobId }),
    });
    if (res.ok) practiceEvents.setListAdd(); // KPI board; no props (lib/practice-events.ts)
    return res.ok;
  } catch {
    return false;
  }
}

async function takeOut(listId: string, jobId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/set-lists/${encodeURIComponent(listId)}/songs`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: jobId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface SetListMenuItemProps {
  readonly itemClassName: string;
  /** Close the ⋯ menu. */
  readonly onClose: () => void;
  /** Open the checklist sheet. */
  readonly onOpenPicker: () => void;
}

/** The ⋯ menu's ONE set-list entry (design D6, audit #2). It reads nothing: the lists load in the sheet. */
export function SetListMenuItem({ itemClassName, onClose, onOpenPicker }: SetListMenuItemProps) {
  return (
    <button
      type="button"
      className={itemClassName}
      data-testid="player-add-to-set"
      onClick={() => {
        onClose();
        onOpenPicker();
      }}
    >
      Add to set list…
    </button>
  );
}

export interface SetListPickerProps {
  readonly jobId: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly returnFocus?: () => HTMLElement | null;
  readonly onMessage: (text: string) => void;
}

/** The checklist sheet: one row per list, ticked when the song is in it, plus a new list. */
export function SetListPicker({ jobId, open, onClose, returnFocus, onMessage }: SetListPickerProps) {
  const { state, load } = useSetLists(jobId, open);
  const [busy, setBusy] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const lists = state.kind === 'ok' ? state.lists : [];

  useEffect(() => {
    if (open && state.kind === 'ok') setName(defaultSetListName(state.lists.map((l) => l.name)));
    // Prefill once per open, not on every toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, state.kind]);

  // While a save is in flight the controls say "unavailable" (aria-disabled) but are NOT `disabled`:
  // a disabled control drops keyboard focus to <body>, outside the sheet, so Escape and Tab stop working.
  const toggle = async (l: SetListSummary) => {
    if (busy !== null) return;
    setBusy(l.id);
    const ok = l.has_job ? await takeOut(l.id, jobId) : await addTo(l.id, jobId);
    setBusy(null);
    onMessage(ok ? (l.has_job ? `Taken out of ${l.name}.` : `Added to ${l.name}.`) : 'That did not work. Try again.');
    await load();
  };

  // D6: the quick add that used to be its own ⋯ menu entry. Success closes the sheet (the
  // toast says what happened); a failure keeps it open so the next tap can try again.
  const last = lists[0] ?? null;
  const quickAdd = async (l: SetListSummary) => {
    if (busy !== null) return;
    setBusy(l.id);
    const ok = await addTo(l.id, jobId);
    setBusy(null);
    onMessage(ok ? `Added to ${l.name}.` : `Could not add to ${l.name}. Try again.`);
    if (ok) onClose();
    else await load();
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy !== null) return;
    const checked = checkSetListName(name);
    if (!checked.ok) return setError(checked.message);
    setBusy('new');
    setError(null);
    try {
      const res = await fetch('/api/set-lists', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: checked.name }),
      });
      const body = (await res.json().catch(() => ({}))) as { list?: SetListSummary; message?: string };
      if (res.status === 201 && body.list) {
        const ok = await addTo(body.list.id, jobId);
        onMessage(ok ? `Added to ${body.list.name}.` : `Made ${body.list.name}, but could not add the song. Try again.`);
        await load();
      } else {
        setError(body.message ?? 'We could not make that set list. Please try again.');
      }
    } catch {
      setError('We could not reach stem-loops. Check your connection and try again.');
    } finally {
      setBusy(null);
    }
  };

  const here = typeof globalThis.location?.pathname === 'string' ? globalThis.location.pathname : '/';

  return (
    <Sheet open={open} onClose={onClose} labelledBy="add-set-title" returnFocus={returnFocus} testId="add-set-sheet">
      <div className={styles.sheetHead}>
        <h2 id="add-set-title" className={styles.sheetTitle}>
          Add to set list
        </h2>
        <button type="button" className={styles.secondary} onClick={onClose} data-autofocus>
          Close
        </button>
      </div>
      <div className={styles.sheetBody}>
        {state.kind === 'loading' ? (
          <p className={styles.status}>Loading your set lists…</p>
        ) : state.kind === 'signed_out' ? (
          <p className={styles.status} data-testid="add-set-sign-in">
            Set lists belong to an account. <a className={styles.textLink} href={`/login?return_to=${encodeURIComponent(here)}`}>Sign in</a> to make one.
          </p>
        ) : state.kind === 'error' ? (
          <p className={styles.error} role="status">
            We could not load your set lists just now. This is on our end.
          </p>
        ) : (
          <>
            {lists.length === 0 ? <p className={styles.status}>No set lists yet. Make your first one below.</p> : null}
            {last && last.has_job !== true ? (
              <button type="button" className={styles.secondary} aria-disabled={busy !== null} onClick={() => quickAdd(last)} data-testid="player-add-last">
                {`Add to ${last.name}`}
              </button>
            ) : null}
            {lists.map((l) => (
              <label key={l.id} className={styles.check} data-testid="add-set-row">
                <input type="checkbox" checked={l.has_job === true} aria-disabled={busy !== null} onChange={() => toggle(l)} />
                <span>{l.name}</span>
              </label>
            ))}
            {canAddList(lists.length) ? (
              <form onSubmit={create} className={styles.sheetBody}>
                <label className={styles.label} htmlFor="add-set-new">
                  New set list
                </label>
                <input id="add-set-new" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} style={fieldStyle} autoComplete="off" />
                {error ? (
                  <p className={styles.error} role="alert">
                    {error}
                  </p>
                ) : null}
                <button type="submit" className={styles.secondary} aria-disabled={busy !== null} data-testid="add-set-create">
                  Create and add
                </button>
              </form>
            ) : null}
          </>
        )}
        <p className={styles.status}>
          <a className={styles.textLink} href="/sets">See your set lists</a>
        </p>
      </div>
    </Sheet>
  );
}
