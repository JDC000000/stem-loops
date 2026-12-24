'use client';

import { useEffect, useRef, useState } from 'react';
import type { StemState } from '@/lib/play/types';
import {
  DEFAULT_PART,
  PARTS,
  PART_QUESTION,
  PRESET_NAMES,
  PRESET_ORDER,
  PRESET_VERBS,
  type Part,
  type PresetId,
  activePreset,
  isPartPreset,
  partLabel,
  presetBlocked,
} from '@/lib/play/presets';
import styles from './Presets.module.css';

export interface PresetsProps {
  readonly stems: readonly StemState[];
  /** The remembered part, or null when the player has not been asked yet. */
  readonly part: Part | null;
  /** Apply a preset. For 'mine' and 'solo', `part` is the part to mute or solo. */
  readonly onPreset: (id: PresetId, part: Part) => void;
  /** The player answered "Which part do you play?" (remember it). */
  readonly onPart: (part: Part) => void;
  /** Visible legend; the stage's no-chords state and the Mix sheet both use "Practice presets". */
  readonly legend?: string;
  readonly idPrefix?: string;
  /** false: the player already says and changes the part elsewhere (the line by Play). */
  readonly showPart?: boolean;
}

/**
 * The three practice presets in one row (design v1.4, P1.3; Phase A D5): Mute
 * my part · Solo my part · Full song, each one tap. Which is pressed is derived
 * from the mix (lib/play/presets.ts), so touching any control afterwards shows
 * "Custom" in the legend by construction.
 *
 * DB-13 option (a): the FIRST tap of either part preset asks "Which part do you
 * play?" (Guitar pre-selected · Bass · Keys · Drums · Vocals), then applies it
 * and remembers the answer; after that it is one tap, with a "Change" link.
 */
export function Presets({ stems, part, onPreset, onPart, legend = 'Practice presets', idPrefix = 'presets', showPart = true }: PresetsProps) {
  // Which part preset the question is for; 'mine' when "Change" opened it.
  const [asking, setAsking] = useState<'mine' | 'solo' | null>(null);
  const [choice, setChoice] = useState<Part>(part ?? DEFAULT_PART);
  // Focus follows the question (#720): the control that opened it is unmounted while it is
  // open, so focus is handed to the pre-selected part on open and back to the opener on close.
  const rootRef = useRef<HTMLFieldSetElement>(null);
  const changeRef = useRef<HTMLButtonElement | null>(null);
  const opener = useRef<PresetId | 'change'>('mine');
  const prevAsking = useRef<'mine' | 'solo' | null>(null);
  useEffect(() => {
    const was = prevAsking.current;
    prevAsking.current = asking;
    if (was === asking) return;
    const root = rootRef.current;
    if (!root) return;
    if (asking) {
      root.querySelector<HTMLElement>('[data-autofocus]')?.focus();
      return;
    }
    const target =
      opener.current === 'change'
        ? changeRef.current
        : root.querySelector<HTMLElement>(`[data-preset="${opener.current}"]`);
    (target ?? root.querySelector<HTMLElement>('[data-preset]'))?.focus();
  }, [asking]);
  const active = activePreset(stems, part);
  // Both part presets act on the same stem, so they are blocked together.
  const blockedPart = presetBlocked('mine', part, stems);

  const pick = (id: PresetId) => {
    if (isPartPreset(id) && !part) {
      setChoice(DEFAULT_PART);
      opener.current = id;
      setAsking(id);
      return;
    }
    onPreset(id, part ?? DEFAULT_PART);
  };

  return (
    <fieldset ref={rootRef} className={styles.root} data-testid={`${idPrefix}`}>
      <legend className={styles.legend}>
        {legend}
        {active === 'custom' ? ' · Custom' : ''}
      </legend>
      {asking ? (
        <div className={styles.ask} role="group" aria-labelledby={`${idPrefix}-ask`}>
          <p className={styles.question} id={`${idPrefix}-ask`}>
            {PART_QUESTION}
          </p>
          <div className={styles.parts}>
            {PARTS.map((p) => (
              <button
                key={p}
                type="button"
                className={styles.part}
                aria-pressed={choice === p}
                onClick={() => setChoice(p)}
                data-autofocus={p === choice ? true : undefined}
              >
                {partLabel(p)}
              </button>
            ))}
          </div>
          <div className={styles.askActions}>
            <button
              type="button"
              className={styles.confirm}
              onClick={() => {
                setAsking(null);
                onPart(choice);
                onPreset(asking, choice);
              }}
            >
              {PRESET_VERBS[asking]} {partLabel(choice).toLowerCase()}
            </button>
            <button type="button" className={styles.cancel} onClick={() => setAsking(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className={styles.grid}>
            {PRESET_ORDER.map((id) => {
              const blocked = isPartPreset(id) ? blockedPart : null;
              return (
                <button
                  key={id}
                  type="button"
                  className={styles.preset}
                  aria-pressed={active === id}
                  aria-disabled={blocked ? true : undefined}
                  aria-describedby={blocked ? `${idPrefix}-blocked` : undefined}
                  data-preset={id}
                  onClick={() => {
                    if (!blocked) pick(id);
                  }}
                >
                  {PRESET_NAMES[id]}
                </button>
              );
            })}
          </div>
          {blockedPart ? (
            <p className={styles.note} id={`${idPrefix}-blocked`}>
              {blockedPart}
            </p>
          ) : part && showPart ? (
            <p className={styles.note}>
              Your part: {partLabel(part)}.{' '}
              <button
                type="button"
                className={styles.change}
                ref={changeRef}
                onClick={() => {
                  setChoice(part);
                  opener.current = 'change';
                  setAsking('mine');
                }}
              >
                Change
              </button>
            </p>
          ) : null}
        </>
      )}
    </fieldset>
  );
}

export default Presets;
