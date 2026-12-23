'use client';

import { useEffect, useState } from 'react';
import { localDate } from '@/lib/account-usage';

/**
 * " · Bought Nov 30, 2026": the date of a purchase in the visitor's own time zone, added after the
 * page mounts (the server only knows UTC, which can be a day out). Same rule as UsageLine.
 */
export default function LocalDate({ at }: { at?: string | null }) {
  const [date, setDate] = useState<string | null>(null);
  useEffect(() => {
    setDate(at ? localDate(at) : null);
  }, [at]);
  return date ? <> · Bought {date}</> : null;
}
