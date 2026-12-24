'use client';

import { useRef } from 'react';
import type { ConfirmToken } from '@/lib/auth/confirm-link';
import { buttonBase, primaryButton } from '@/lib/ui/form-styles';

/** A second press this soon is a double press, not a retry. */
const DOUBLE_PRESS_MS = 3000;

/** The one button on /auth/confirm: a plain form POST, so it works before hydration. */
export default function ConfirmEmailForm({ token, next, label }: { token: ConfirmToken; next: string; label: string }) {
  // The token works once: a double press would send it twice, and the second answer ("that link
  // could not be completed") would replace the first, successful one.
  const sentAt = useRef(-Infinity);
  return (
    <form method="post" action="/api/auth/confirm"
      onSubmit={(e) => {
        if (Date.now() - sentAt.current < DOUBLE_PRESS_MS) e.preventDefault();
        else sentAt.current = Date.now();
      }}>
      <input type="hidden" name="token_hash" value={token.token_hash} />
      <input type="hidden" name="type" value={token.type} />
      <input type="hidden" name="next" value={next} />
      <button type="submit" style={{ ...buttonBase, ...primaryButton }}>{label}</button>
    </form>
  );
}
