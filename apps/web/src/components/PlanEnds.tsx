'use client';

import { useEffect, useState } from 'react';
import { localDate } from '@/lib/account-usage';

/** A cancelled plan: when it ends, in the visitor's own time zone (added after mount, as in UsageLine). */
export default function PlanEnds({ at, style }: { at: string; style?: React.CSSProperties }) {
  const [date, setDate] = useState<string | null>(null);
  useEffect(() => {
    setDate(localDate(at));
  }, [at]);
  return (
    <p style={style} data-testid="plan-ends">
      Your plan won’t renew.{date && ` It ends on ${date}, and you can use it until then.`}
    </p>
  );
}
