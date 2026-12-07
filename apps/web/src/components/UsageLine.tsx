'use client';

import { useEffect, useState } from 'react';
import { resetsClause } from '@/lib/account-usage';

/**
 * The plan section's usage line. The server sends the sentence and the reset INSTANT; the
 * browser adds "· resets <date>" in the visitor's own time zone after it mounts (a UTC date
 * would say 1 December to someone whose month ends on 30 November). lib/account-usage.ts.
 */
export default function UsageLine({ head, resetsAt, style }: { head: string; resetsAt: string | null; style?: React.CSSProperties }) {
  const [clause, setClause] = useState('');
  useEffect(() => {
    setClause(resetsClause(resetsAt));
  }, [resetsAt]);
  return (
    <p style={style} data-testid="usage-line">
      {head}
      {clause}
    </p>
  );
}
