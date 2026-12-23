'use client';

// S4: "What do you play?", asked once for a whole shared set, right after it lands in the
// bandmate's account. The player's start card question and parts (components/play/StartCard.tsx)
// with the same remembered part (lib/play/presets.ts readPart / writePart), so every song then
// opens with that part taken out. Its own classes, in the page flow: the start card's CSS places
// its card over the player's stage, which is wrong here. "Decide later" saves nothing.
import { useEffect, useRef } from 'react';
import { PARTS, partLabel, writePart, type Part } from '@/lib/play/presets';
import styles from './SetShare.module.css';
import { PART_LATER, PART_TITLE, partText } from './set-share-ui';

export function PartForSet({ setName, onDone }: { setName: string; onDone: (part: Part | null) => void }) {
  const card = useRef<HTMLElement | null>(null);
  const first = useRef<HTMLButtonElement | null>(null);
  // The question replaces the button that was tapped (at the bottom of a long list): bring it
  // into view and put focus on its first answer.
  useEffect(() => {
    card.current?.scrollIntoView?.({ block: 'nearest' });
    first.current?.focus();
  }, []);
  const done = useRef(false);
  const finish = (p: Part | null) => {
    if (done.current) return; // navigation has started
    done.current = true;
    if (p) writePart(p);
    onDone(p);
  };
  return (
    <section ref={card} className={styles.partCard} aria-labelledby="set-part-title" data-testid="set-part">
      <h2 className={styles.partTitle} id="set-part-title">
        {PART_TITLE}
      </h2>
      <p className={styles.partText}>{partText(setName)}</p>
      <div className={styles.partRow} role="group" aria-labelledby="set-part-title">
        {PARTS.map((p, i) => (
          <button
            key={p}
            ref={i === 0 ? first : undefined}
            type="button"
            className={styles.partBtn}
            data-part={p}
            onClick={() => finish(p)}
            data-testid={`set-part-${p}`}
          >
            {partLabel(p)}
          </button>
        ))}
      </div>
      <button type="button" className={styles.partLater} onClick={() => finish(null)} data-testid="set-part-later">
        {PART_LATER}
      </button>
    </section>
  );
}
