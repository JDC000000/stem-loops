'use client';

// "Share" on /sets/[id] (an account's own list or a bandmate's copy; never the Demo set): a sheet over
// the page. It says who can see what first, and only then "Create link" makes one. With a link on:
// Copy, the phone's own share sheet where there is one, and "Turn off link" with a confirm in the sheet.
// It stays mounted while closed, so the page knows if a link is on and the sheet opens as it is. Turned off, a link never works again: the next
// share makes a new one.
import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { SHARE_NOTE, type ShareResponse } from '@/lib/set-share';
import { SHARE_FULL_NOTE, SHARE_LIMIT_NOTE } from '@/lib/set-share-join';
import { fieldStyle } from '@/lib/ui/form-styles';
import { Sheet } from '@/components/play/Sheet';
import { kit } from '@/components/ui/PageKit';
import styles from './SetLists.module.css';

/**
 * How long a tap on the sheet's actions is taken for the tail of the double tap that changed what is
 * under the finger (the sheet opened, "Turn off" asked, a request was answered). Without it, a double
 * tap on "Turn off link" also hits "Create link", which takes its place: a new public link. Pointers
 * only, as in SetListView's Undo; a held key is stopped on the sheet itself.
 */
export const SHARE_REPEAT_GUARD_MS = 500;

const FAILED = 'We could not reach stem-loops. Check your connection and try again.';
/** QA R7: the link was not changed because the session ended. */
export const SIGNED_OUT_SHARE = 'You were signed out, so the link wasn’t changed.';
/** The same, for a turn-off answered after the sheet was closed: the link is still on. */
export const SIGNED_OUT_SHARE_ON = 'You were signed out, so your link is still on.';

export interface ShareSetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Opens it again: a turn-off that failed after it was closed must not look as if it worked. */
  readonly onReopen: () => void;
  /** The button that opened it: focus goes back there. */
  readonly returnFocus?: () => HTMLElement | null;
  readonly listId: string;
  readonly name: string;
  readonly hasSongs: boolean;
  /** The note when this set is itself a copy, whose copied chords do not go further. */
  readonly copyNote?: string;
  /** Told whether a link is on, once known and after every change (the delete confirm says so). */
  readonly onLink?: (on: boolean) => void;
}

export function ShareSet({ open, onClose, onReopen, returnFocus, listId, name, hasSongs, copyNote, onLink }: ShareSetProps) {
  const api = `/api/set-lists/${encodeURIComponent(listId)}/share`;
  const [url, setUrl] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState('');
  /** QA R7 (12-24): a 401 means the session ended, so the line carries the way back in. Read from the
      line itself, so the link can never stay behind without its sentence. */
  const signedOut = message === SIGNED_OUT_SHARE || message === SIGNED_OUT_SHARE_ON;
  const field = useRef<HTMLInputElement | null>(null);
  const root = useRef<HTMLElement | null>(null);
  /** What to focus after the next render (a button, or 'said': the message line), so focus never falls to <body>. */
  const focusNext = useRef<'copy' | 'keep' | 'off' | 'share' | 'said' | null>(null);
  const openNow = useRef(open);
  openNow.current = open;
  /** When what is under the finger last changed. */
  const changedAt = useRef(0);
  const isTail = (e: ReactMouseEvent): boolean => e.detail > 0 && Date.now() - changedAt.current < SHARE_REPEAT_GUARD_MS;
  /** Bumped by every tap, so the first read can never overwrite what a tap did. */
  const taps = useRef(0);

  useEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-share="${want}"]`);
    if (!el) return;
    focusNext.current = null;
    el.focus();
  });

  const linkOf = (b: ShareResponse | null): string | null => (b?.share?.path ? `${globalThis.location?.origin ?? ''}${b.share.path}` : null);

  // Is a link already on? A failure shows "Create link", which returns the live link anyway.
  useEffect(() => {
    const ac = new AbortController();
    (async () => {
      try {
        const res = await fetch(api, { cache: 'no-store', signal: ac.signal });
        const b = res.ok ? ((await res.json()) as ShareResponse) : null;
        if (ac.signal.aborted || taps.current > 0) return;
        // "Create link" goes when a link turns out to be on: focus moves to "Copy link", which takes its place.
        const at = globalThis.document?.activeElement;
        if (linkOf(b) && at && at === root.current?.querySelector('[data-share="share"]')) focusNext.current = 'copy';
        if (linkOf(b)) changedAt.current = Date.now();
        setUrl(linkOf(b));
        setFull(b?.full === true);
        if (b) onLink?.(linkOf(b) !== null);
      } catch {
        /* see above */
      }
    })();
    return () => ac.abort();
  }, [api, onLink]);

  const send = async (method: 'POST' | 'DELETE'): Promise<boolean> => {
    taps.current += 1;
    setBusy(true);
    setMessage('');
    try {
      const res = await fetch(api, { method });
      const b = (await res.json().catch(() => null)) as (ShareResponse & { message?: string }) | null;
      if (!res.ok) {
        setMessage(res.status === 401 ? SIGNED_OUT_SHARE : (b?.message ?? FAILED));
        return false;
      }
      setUrl(linkOf(b));
      setFull(b?.full === true);
      onLink?.(linkOf(b) !== null);
      return true;
    } catch {
      setMessage(FAILED);
      return false;
    } finally {
      changedAt.current = Date.now();
      setBusy(false);
    }
  };

  const turnOn = async (e: ReactMouseEvent) => {
    if (busy || isTail(e)) return;
    if (await send('POST')) {
      focusNext.current = 'copy';
      setMessage('Your link is ready.');
    }
  };
  const turnOff = async (e: ReactMouseEvent) => {
    if (busy || isTail(e)) return;
    if (await send('DELETE')) {
      focusNext.current = 'said'; // never "Create link": a second Enter would make a new link
      setConfirming(false);
      setMessage('Link turned off. It no longer opens this set.');
    } else if (!openNow.current) {
      setMessage((m) => (m === SIGNED_OUT_SHARE ? SIGNED_OUT_SHARE_ON : 'We could not turn off your link. It may still be on. Please try again.'));
      focusNext.current = 'said'; // words written while the sheet was hidden are not read out
      onReopen();
    }
  };
  const keep = () => {
    if (busy) return; // it is being turned off
    focusNext.current = 'off';
    changedAt.current = Date.now();
    setConfirming(false);
  };
  // Opened again, the sheet starts from its first step, not from what was said last time;
  // only what was answered while it was closed is there to read.
  useEffect(() => {
    changedAt.current = Date.now();
    if (open) return;
    setConfirming(false);
    setMessage('');
  }, [open]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url as string);
      setMessage('Link copied.');
    } catch {
      field.current?.focus();
      field.current?.select();
      setMessage('Copy the selected link.');
    }
  };
  const share = async (e: ReactMouseEvent) => {
    if (isTail(e)) return;
    try {
      await navigator.share({ title: name, url: url as string });
    } catch (e) {
      // Closing the share sheet is not an error.
      if ((e as Error)?.name !== 'AbortError') setMessage('Sharing did not open. Copy the link instead.');
    }
  };

  return (
    <Sheet open={open} onClose={onClose} labelledBy="set-share-title" returnFocus={returnFocus} testId="set-share-sheet" keepMounted backdropHoldMs={SHARE_REPEAT_GUARD_MS} className={styles.narrowSheet}>
      <section
        ref={root}
        className={styles.sheetBody}
        aria-labelledby="set-share-title"
        data-testid="set-share"
        // Enter held down on Share or "Turn off" must not press the button that takes focus next.
        onKeyDown={(e) => {
          if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
        }}
      >
        <div className={styles.sheetHead}>
          <h2 id="set-share-title" className={styles.sheetTitle}>
            Share this set
          </h2>
          <button type="button" className={styles.secondary} data-testid="share-close" onClick={onClose}>
            Close
          </button>
        </div>
        {/* Who can see what, before there is a link. */}
        <div className={styles.shareNotes}>
          <p className={styles.status}>{copyNote ?? SHARE_NOTE}</p>
          <p className={styles.status} data-testid="set-share-limit">
            {full ? SHARE_FULL_NOTE : SHARE_LIMIT_NOTE}
          </p>
        </div>
        {url ? (
          <>
            <label className={styles.srOnly} htmlFor="set-share-link">
              Link to this set
            </label>
            <input id="set-share-link" ref={field} readOnly value={url} onFocus={(e) => e.currentTarget.select()} style={fieldStyle} />
            {confirming ? (
              <div role="group" aria-labelledby="set-share-confirm">
                <p id="set-share-confirm" className={styles.shareConfirm}>
                  Turn off this link? People who have it won’t be able to open this set. People who already joined keep their copy.
                </p>
                <div className={styles.shareActions}>
                  {/* On a narrow phone this takes the place of “Turn off”: SHARE_REPEAT_GUARD_MS holds a double tap. */}
                  <button type="button" className={kit.danger} aria-disabled={busy} onClick={turnOff} data-share="confirm">
                    Turn off link
                  </button>
                  <button type="button" className={kit.secondary} data-share="keep" aria-disabled={busy} onClick={keep}>
                    Keep it on
                  </button>
                </div>
              </div>
            ) : (
              <div className={styles.shareActions}>
                <button type="button" className={kit.secondary} data-share="copy" data-autofocus onClick={copy}>
                  Copy link
                </button>
                {typeof globalThis.navigator?.share === 'function' ? (
                  <button type="button" className={kit.secondary} data-share="send" onClick={share}>
                    Send link
                  </button>
                ) : null}
                <button
                  type="button"
                  className={kit.danger}
                  data-share="off"
                  onClick={() => {
                    focusNext.current = 'keep';
                    changedAt.current = Date.now();
                    setMessage('');
                    setConfirming(true);
                  }}
                >
                  Turn off link
                </button>
              </div>
            )}
          </>
        ) : hasSongs ? (
          <div className={styles.shareActions}>
            <button type="button" className={kit.primary} aria-disabled={busy} data-share="share" data-autofocus onClick={turnOn}>
              Create link
            </button>
          </div>
        ) : null}
        <p className={`${styles.shareSaid} ${styles.focusTarget}`} role="status" tabIndex={-1} data-share="said" data-testid="set-share-message">
          {message}
          {signedOut ? (
            <>
              <a className={`${styles.textLink} ${styles.ownLine}`} href={`/login?return_to=/sets/${encodeURIComponent(listId)}`}>
                Sign in
              </a>
            </>
          ) : null}
        </p>
      </section>
    </Sheet>
  );
}
