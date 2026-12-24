/**
 * THE tap-target floor for the chords of the player's stage, in CSS px (QA-73).
 *
 * Brand rule ("tap targets >= 24px, primary controls >= 44px") and WCAG 2.5.8.
 * Every chord slot (ChordPhone.helpers.ts, #312) is at least this wide and this
 * tall where a finger lands on it. The bars of the chord sheet are taller: 48px
 * (ChordSheet.module.css).
 *
 * The real-Chromium gate (packages/web-browser-gate/test/chord-sheet-tap.test.mjs)
 * measures against its own literal 24 and fails if this constant is not 24, so
 * the floor cannot be lowered here alone. Primary controls use the 44px
 * `--touch-min` design token, not this number.
 */
export const MIN_TAP_PX = 24;
