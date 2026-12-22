'use client';

// S4: "What do you play?", asked once for a whole shared set, right after it lands in the
// bandmate's account. The same question, parts and look as the player's start card
// (components/play/StartCard.tsx), and the same remembered part (lib/play/presets.ts readPart /
// writePart), so every song then opens with that part taken out. "Decide later" saves nothing.
import { useEffect, useRef } from 'react';
import { PARTS, partLabel, writePart, type Part } from '@/lib/play/presets';
import startStyles from '@/components/play/StartCard.module.css';
import styles from './SetShare.module.css';
import { PART_LATER, PART_TITLE, partText } from './set-share-ui';

export function PartForSet({ setName, onDone }: { setName: string; onDone: (part: Part | null) => void }) {
  const first = useRef<HTMLButtonElement | null>(null);
  // The question replaces the button that was tapped, so focus moves to its first answer.
  useEffect(() => {
    first.current?.focus({ preventScroll: true });
  }, []);
  const pick = (p: Part) => () => {
    writePart(p);
    onDone(p);
  };
  return (
    <section className={`${startStyles.card} ${styles.sheet}`} aria-labelledby="set-part-title" data-testid="set-part">
      <h2 className={startStyles.title} id="set-part-title">
        {PART_TITLE}
      </h2>
      <p className={startStyles.text}>{partText(setName)}</p>
      <div className={startStyles.row} role="group" aria-labelledby="set-part-title">
        {PARTS.map((p, i) => (
          <button
            key={p}
            ref={i === 0 ? first : undefined}
            type="button"
            className={`${startStyles.part} ${styles.partBtn}`}
            data-part={p}
            onClick={pick(p)}
            data-testid={`set-part-${p}`}
          >
            {partLabel(p)}
          </button>
        ))}
      </div>
      <button type="button" className={startStyles.quiet} onClick={() => onDone(null)} data-testid="set-part-later">
        {PART_LATER}
      </button>
    </section>
  );
}
