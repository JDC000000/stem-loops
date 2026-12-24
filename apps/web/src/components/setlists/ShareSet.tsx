'use client';

// "Share" on /sets/[id] (an account's own list or a bandmate's copy; never the Demo set): a sheet over
// the page. It says who can see what first, and only then "Create link" makes one. With a link on:
// Copy, the phone's own share sheet where there is one, and "Turn off" with a confirm in the sheet.
// It stays mounted while closed, so the page knows if a link is on and the sheet opens as it is. Turned off, a link never works again: the next
// share makes a new one.
import { useEffect, useRef, useState } from 'react';
import { SHARE_NOTE, type ShareResponse } from '@/lib/set-share';
import { SHARE_FULL_NOTE, SHARE_LIMIT_NOTE } from '@/lib/set-share-join';
import { fieldStyle } from '@/lib/ui/form-styles';
import { Sheet } from '@/components/play/Sheet';
import { kit } from '@/components/ui/PageKit';
import styles from './SetLists.module.css';

const FAILED = 'We could not reach stem-loops. Check your connection and try again.';

export interface ShareSetProps {
  readonly open: boolean;
  readonly onClose: () => void;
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

export function ShareSet({ open, onClose, returnFocus, listId, name, hasSongs, copyNote, onLink }: ShareSetProps) {
  const api = `/api/set-lists/${encodeURIComponent(listId)}/share`;
  const [url, setUrl] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState('');
  const field = useRef<HTMLInputElement | null>(null);
  const root = useRef<HTMLElement | null>(null);
  /** What to focus after the next render (a button, or 'said': the message line), so focus never falls to <body>. */
  const focusNext = useRef<'copy' | 'keep' | 'off' | 'share' | 'said' | null>(null);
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
        setMessage(b?.message ?? FAILED);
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
      setBusy(false);
    }
  };

  const turnOn = async () => {
    if (busy) return;
    if (await send('POST')) {
      focusNext.current = 'copy';
      setMessage('Your link is ready.');
    }
  };
  const turnOff = async () => {
    if (busy) return;
    if (await send('DELETE')) {
      focusNext.current = hasSongs ? 'share' : 'said'; // an empty set has no Share button to go back to
      setConfirming(false);
      setMessage('Link turned off. It no longer opens this set.');
    }
  };
  const keep = () => {
    focusNext.current = 'off';
    setConfirming(false);
  };
  // Opened again, the sheet starts from its first step, not from what was said last time.
  useEffect(() => {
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
  const share = async () => {
    try {
      await navigator.share({ title: name, url: url as string });
    } catch (e) {
      // Closing the share sheet is not an error.
      if ((e as Error)?.name !== 'AbortError') setMessage('Sharing did not open. Copy the link instead.');
    }
  };

  return (
    <Sheet open={open} onClose={onClose} labelledBy="set-share-title" returnFocus={returnFocus} testId="set-share-sheet" keepMounted className={styles.narrowSheet}>
      <section ref={root} className={styles.sheetBody} aria-labelledby="set-share-title" data-testid="set-share">
        <div className={styles.sheetHead}>
          <h2 id="set-share-title" className={styles.sheetTitle}>
            Share this set
          </h2>
          <button type="button" className={`${styles.iconBtn} ${styles.quietBtn}`} aria-label="Close" onClick={onClose}>
            ×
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
                  {/* First, so a double tap on “Turn off” lands on “Keep it on”, never here. */}
                  <button type="button" className={kit.danger} aria-disabled={busy} onClick={turnOff} data-share="confirm">
                    Turn off link
                  </button>
                  <button type="button" className={kit.secondary} data-share="keep" onClick={keep}>
                    Keep it on
                  </button>
                </div>
              </div>
            ) : (
              <div className={styles.shareActions}>
                <button type="button" className={kit.primary} data-share="copy" data-autofocus onClick={copy}>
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
                    setMessage('');
                    setConfirming(true);
                  }}
                >
                  Turn off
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
        </p>
      </section>
    </Sheet>
  );
}
