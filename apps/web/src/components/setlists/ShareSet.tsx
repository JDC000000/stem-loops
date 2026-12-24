'use client';

// "Share this set" on /sets/[id] (an account's own list; never the Demo set). One tap makes the
// link, or shows the live one; then Copy, the phone's own share sheet where there is one, and
// "Turn off link" with a confirm in the page. Turned off, a link never works again: the next
// share makes a new one.
import { useEffect, useRef, useState } from 'react';
import { SHARE_NOTE, type ShareResponse } from '@/lib/set-share';
import { SHARE_FULL_NOTE, SHARE_LIMIT_NOTE } from '@/lib/set-share-join';
import { fieldStyle } from '@/lib/ui/form-styles';
import styles from './SetLists.module.css';

const FAILED = 'We could not reach stem-loops. Check your connection and try again.';

export interface ShareSetProps {
  readonly listId: string;
  readonly name: string;
  readonly hasSongs: boolean;
  /** The note when this set is itself a copy, whose copied chords do not go further. */
  readonly copyNote?: string;
  /** Told whether a link is on, once known and after every change (the delete confirm says so). */
  readonly onLink?: (on: boolean) => void;
}

export function ShareSet({ listId, name, hasSongs, copyNote, onLink }: ShareSetProps) {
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

  // Is a link already on? A failure shows "Share this set", which returns the live link anyway.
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

  // An empty set has nothing to share, but a link that is on can always be turned off.
  if (!hasSongs && !url && !message) return null;
  return (
    <section ref={root} className={styles.share} aria-label="Share this set" data-testid="set-share">
      {url ? (
        <>
          <label className={styles.label} htmlFor="set-share-link">
            Link to this set
          </label>
          <input id="set-share-link" ref={field} readOnly value={url} onFocus={(e) => e.currentTarget.select()} style={fieldStyle} />
          {confirming ? (
            <div role="group" aria-labelledby="set-share-confirm">
              <p id="set-share-confirm" className={styles.status}>
                Turn off this link? People who have it won’t be able to open this set. People who already joined keep their copy.
              </p>
              <div className={styles.shareActions}>
                <button type="button" className={styles.danger} aria-disabled={busy} onClick={turnOff} data-share="confirm">
                  Turn off link
                </button>
                <button
                  type="button"
                  className={styles.secondary}
                  data-share="keep"
                  onClick={() => {
                    focusNext.current = 'off';
                    setConfirming(false);
                  }}
                >
                  Keep it on
                </button>
              </div>
            </div>
          ) : (
            <div className={styles.shareActions}>
              <button type="button" className={styles.secondary} data-share="copy" onClick={copy}>
                Copy link
              </button>
              {typeof globalThis.navigator?.share === 'function' ? (
                <button type="button" className={styles.secondary} data-share="send" onClick={share}>
                  Send link
                </button>
              ) : null}
              <button
                type="button"
                className={styles.secondary}
                data-share="off"
                onClick={() => {
                  focusNext.current = 'keep';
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
        <button type="button" className={styles.secondary} aria-disabled={busy} data-share="share" onClick={turnOn}>
          Share this set
        </button>
      ) : null}
      <p className={styles.status}>{copyNote ?? SHARE_NOTE}</p>
      <p className={styles.status} data-testid="set-share-limit">
        {full ? SHARE_FULL_NOTE : SHARE_LIMIT_NOTE}
      </p>
      <p className={`${styles.status} ${styles.focusTarget}`} role="status" tabIndex={-1} data-share="said" data-testid="set-share-message">
        {message}
      </p>
    </section>
  );
}
