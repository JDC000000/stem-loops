// REAL-BROWSER GATE (28C PR-24, ASTRA R03): the chord stage's "Now" at EVERY distinct chord of
// the three demo songs, not one playhead position in one fixture.
//
// Why: the earlier Now-size gates (play-fit-961, player-text-size, chord-phone-view) measure Now
// at one or a few positions, but Now's size depends on WHICH chord name is showing (and on the
// Next beside it). This gate walks the playhead to just after the start of each distinct chord
// name of each demo song (apps/web/test/fixtures/demo-chords/*.json), in both chord views
// (Simple, the default, and Detailed), plus extra positions on the longest names, at
//   portrait  320x568, 375x667, 390x844, 412x915
//   landscape 568x320, 640x360, 844x390
// with and without the missing-stem notice, and records per sample: Now font px, whether Now is
// fully visible, whether Next is present and visible.
//
// Assertions, per sample:
//   * Now names the chord the plan says is sounding (the plan is computed with the app's own
//     loader + displayRuns, so a harness/app mismatch shows up here, not as a silent wrong cell);
//   * Now is never clipped: its text box is inside the viewport and inside every clipping
//     ancestor, no line overflows its box (no ellipsis), it is visible and opaque;
//   * Next is present and visible (inside the viewport, unclipped, not over Now) wherever the
//     chord has a following chord (true on the baseline at every sample);
//   * Now px >= NOW_SAMPLES[viewport][song|view|notice][i], the px measured at that very sample
//     on the baseline (CI-equivalent fonts, see below), and >= NOW_BASELINE[viewport][name]
//     [notice], the minimum over every sample of that name (the readable table in the PR). Any
//     PR that shrinks Now for ANY chord at ANY sampled position fails.
// And per viewport: the set of names sampled equals the baseline's names for that viewport, so
// a dropped chord, song, view or notice state fails (and a stale baseline cell is noticed);
// every song/view/notice vector has exactly one value per planned sample; NOW_BASELINE is the
// per-name minimum of NOW_SAMPLES (the two tables cannot drift apart).
// RE-BASELINING: a PR that changes what the stage shows (simplify-chords, the fixtures, the
// sample plan) changes the plan; run with CHORD_SAMPLING_RECORD=out.json and regenerate both
// tables from it (never lower a cell by hand: a lower cell is a shrink and needs Jon's OK).
// The baseline is NOT the 72px floor: cells under 72 exist on base (e.g. F♯m7 at 320x568) and
// are the input of a separate Now-size fix, which will raise them here.
//
// Fonts: the chord overlay is NOT pinned to a web font here (unlike chord-phone-view): it
// renders in whatever the app's stack resolves to, as on CI (DejaVu fallback) and as
// play-fit-961 does. Now's size ladder is chosen from estimated widths (ChordOverlay.tsx
// nameWidthPx), so the px values do not depend on the font; the stage height does a little.
// The baseline was taken in a container with FONTCONFIG_FILE pointing at a config that
// rejects the fonts the CI runner does not have (Inter, Unifont, JetBrains Mono, Crosextra,
// LibreOffice, Type1), which reproduces play-fit-961's CI-measured NOW_FLOOR exactly
// (e.g. 320x568: C 96, F♯m7 56, C♯m7♭5/G♯ 28).
//
// ENVIRONMENT (optional)
//   CHORD_GATE_SRC              apps/web checkout to bundle (default: this one).
//   BROWSER_GATE_CHROME         a local Chrome binary (CI leaves it unset: Playwright's Chromium).
//   CHORD_GATE_LOG=1            print one line per viewport / notice.
//   CHORD_SAMPLING_RECORD=path  write every measured sample and the per-name minimum as JSON.
//
// It FAILS (does not skip) when Chromium or the page is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const LOG = process.env.CHORD_GATE_LOG === '1';
const RECORD = process.env.CHORD_SAMPLING_RECORD ? resolve(process.env.CHORD_SAMPLING_RECORD) : null;

const SLUGS = ['lucky-ticket', 'im-asking-you', 'offline'];
// demo-catalog.ts values (the prod rows carry them; the player header shows them).
const META = {
  'lucky-ticket': { title: 'Lucky Ticket', bpm: 102, key: 'A major' },
  'im-asking-you': { title: 'I’m Asking You', bpm: 128, key: 'A minor' },
  offline: { title: 'Offline', bpm: 95, key: 'G major' },
};
const ARTIST = 'The Royal Sundowners';
const MODES = ['simple', 'detailed'];
const NOTICES = [false, true];
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
// Extra positions for the longest names: every occurrence, up to this many per name, so the
// widest Now is seen beside several different Nexts.
const LONGEST_NAMES = 2;
const LONGEST_OCCURRENCES = 4;
const FIX = Object.fromEntries(SLUGS.map((s) => [s, JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords', `${s}.json`), 'utf8'))]));

// ---------------------------------------------------------------------------
// THE BASELINE: Now px as measured on 405f4b9, raised by #993 PR-26 (chord type set smaller and
// raised when the whole name does not fit; 134 of 1,610 samples up, none down), and by #993
// 29C (landscape header 44px: 74 more samples up, all at 568x320, none down), and by #993 option C
// (29C, Jon's card 2026-12-19: on short portrait phones a bar line whose chords cannot get Now >= 72
// is shown without bar lines; 100 more samples up, all at 320x568, none down, 0 under 72 anywhere), and by the player redesign of the site audit (the pills and
// presets under the chords are gone, so the stage is taller: of 1,610 samples 72 are larger and 74 went from 96 or
// 120 to 72 because a line of chords more fits now (68) or the line is drawn at its full height
// (6), all at 320x568 and, with a notice, 375x667; 0 under 72 anywhere; the owner sees the
// pictures before it merges), and by the fixed chord row (Jon's card 2026-12-24, asked with before and after pictures: a wide
// chord is set smaller beside Next so the bars never jump; phones got the steps 112, 104, 88 and 80; 308 of 1,610 samples
// down, 411 up, 0 under 72 anywhere); minimum over every sample of the name (both views,
// every song that has it). [viewport][name] = [notice off, notice on].
// ---------------------------------------------------------------------------
export const NOW_BASELINE = {
  /* BASELINE-START */
  '320x568': { "?": [72, 120], "A": [72, 72], "A7": [72, 72], "Am": [72, 72], "Am7": [72, 72], "B": [72, 72], "B7": [72, 72], "Bm": [72, 72], "Bm7": [72, 72], "C": [72, 72], "Cmaj7": [72, 72], "C♯7": [72, 72], "C♯m": [80, 72], "C♯m7": [72, 72], "D": [96, 72], "D7": [72, 72], "Dm": [72, 72], "Dm7": [72, 72], "Dmaj7": [72, 72], "E": [96, 72], "E7": [72, 72], "Em": [72, 72], "Em7": [72, 72], "F": [72, 72], "Fm": [96, 72], "F♯dim": [72, 72], "F♯m": [72, 72], "F♯m6": [72, 72], "F♯m7": [72, 72], "G": [72, 72], "G7": [72, 72], "Gmaj7": [72, 72] },
  '375x667': { "?": [72, 72], "A": [72, 72], "A7": [72, 72], "Am": [72, 72], "Am7": [72, 72], "B": [72, 72], "B7": [72, 72], "Bm": [72, 72], "Bm7": [72, 72], "C": [72, 72], "Cmaj7": [72, 72], "C♯7": [72, 72], "C♯m": [104, 104], "C♯m7": [80, 80], "D": [120, 104], "D7": [96, 72], "Dm": [96, 72], "Dm7": [88, 72], "Dmaj7": [72, 72], "E": [120, 104], "E7": [72, 72], "Em": [72, 72], "Em7": [72, 72], "F": [96, 72], "Fm": [120, 104], "F♯dim": [72, 72], "F♯m": [80, 80], "F♯m6": [80, 80], "F♯m7": [72, 72], "G": [72, 72], "G7": [96, 72], "Gmaj7": [72, 72] },
  '390x844': { "?": [120, 120], "A": [120, 120], "A7": [120, 120], "Am": [120, 120], "Am7": [96, 96], "B": [120, 120], "B7": [120, 120], "Bm": [120, 120], "Bm7": [96, 96], "C": [120, 120], "Cmaj7": [72, 72], "C♯7": [80, 80], "C♯m": [104, 104], "C♯m7": [72, 72], "D": [120, 120], "D7": [120, 120], "Dm": [120, 120], "Dm7": [96, 96], "Dmaj7": [72, 72], "E": [120, 120], "E7": [120, 120], "Em": [120, 120], "Em7": [104, 104], "F": [120, 120], "Fm": [120, 120], "F♯dim": [80, 80], "F♯m": [72, 72], "F♯m6": [72, 72], "F♯m7": [88, 88], "G": [120, 120], "G7": [120, 120], "Gmaj7": [72, 72] },
  '412x915': { "?": [120, 120], "A": [120, 120], "A7": [120, 120], "Am": [120, 120], "Am7": [104, 104], "B": [120, 120], "B7": [120, 120], "Bm": [120, 120], "Bm7": [112, 112], "C": [120, 120], "Cmaj7": [72, 72], "C♯7": [88, 88], "C♯m": [112, 112], "C♯m7": [72, 72], "D": [120, 120], "D7": [120, 120], "Dm": [120, 120], "Dm7": [104, 104], "Dmaj7": [72, 72], "E": [120, 120], "E7": [120, 120], "Em": [120, 120], "Em7": [112, 112], "F": [120, 120], "Fm": [120, 120], "F♯dim": [80, 80], "F♯m": [80, 80], "F♯m6": [72, 72], "F♯m7": [96, 96], "G": [120, 120], "G7": [120, 120], "Gmaj7": [72, 72] },
  '568x320': { "?": [72, 72], "A": [72, 72], "A7": [72, 72], "Am": [72, 72], "Am7": [72, 72], "B": [72, 72], "B7": [72, 72], "Bm": [72, 72], "Bm7": [72, 72], "C": [72, 72], "Cmaj7": [72, 72], "C♯7": [72, 72], "C♯m": [80, 80], "C♯m7": [72, 72], "D": [88, 88], "D7": [72, 72], "Dm": [72, 72], "Dm7": [72, 72], "Dmaj7": [72, 72], "E": [88, 88], "E7": [72, 72], "Em": [72, 72], "Em7": [72, 72], "F": [72, 72], "Fm": [88, 88], "F♯dim": [72, 72], "F♯m": [72, 72], "F♯m6": [72, 72], "F♯m7": [72, 72], "G": [72, 72], "G7": [72, 72], "Gmaj7": [72, 72] },
  '640x360': { "?": [72, 72], "A": [72, 72], "A7": [72, 72], "Am": [72, 72], "Am7": [72, 72], "B": [72, 72], "B7": [72, 72], "Bm": [72, 72], "Bm7": [72, 72], "C": [72, 72], "Cmaj7": [72, 72], "C♯7": [72, 72], "C♯m": [96, 96], "C♯m7": [72, 72], "D": [120, 120], "D7": [72, 72], "Dm": [72, 72], "Dm7": [72, 72], "Dmaj7": [72, 72], "E": [120, 120], "E7": [72, 72], "Em": [72, 72], "Em7": [72, 72], "F": [72, 72], "Fm": [120, 120], "F♯dim": [72, 72], "F♯m": [80, 80], "F♯m6": [72, 72], "F♯m7": [72, 72], "G": [72, 72], "G7": [72, 72], "Gmaj7": [72, 72] },
  '844x390': { "?": [72, 72], "A": [72, 72], "A7": [72, 72], "Am": [72, 72], "Am7": [72, 72], "B": [72, 72], "B7": [72, 72], "Bm": [72, 72], "Bm7": [72, 72], "C": [72, 72], "Cmaj7": [72, 72], "C♯7": [112, 112], "C♯m": [120, 120], "C♯m7": [80, 80], "D": [120, 120], "D7": [120, 120], "Dm": [120, 120], "Dm7": [120, 120], "Dmaj7": [72, 72], "E": [120, 120], "E7": [72, 72], "Em": [72, 72], "Em7": [72, 72], "F": [120, 120], "Fm": [120, 120], "F♯dim": [104, 104], "F♯m": [104, 104], "F♯m6": [96, 96], "F♯m7": [72, 72], "G": [72, 72], "G7": [120, 120], "Gmaj7": [72, 72] },
  /* BASELINE-END */
};
// Every sample, in plan order: [viewport]['slug|view|notice 0/1'] = 'px,px,...'.
export const NOW_SAMPLES = {
  /* SAMPLES-START */
  '320x568': {
    'lucky-ticket|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|simple|1': '120,120,120,80,80,88,120,80,96,120,120,80,80,80,96,120',
    'lucky-ticket|detailed|0': '96,96,96,96,96,96,96,96,96,96,80,72,72,72,72,72,96,80,96,72,96,72,72,72,72',
    'lucky-ticket|detailed|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|simple|1': '120,120,120,120,120,120,120,120,120,120,120,120,120,120,120',
    'im-asking-you|detailed|0': '96,88,80,96,80,80,80,96,80,96,96,96,96,96,72,96',
    'im-asking-you|detailed|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|simple|1': '120,120,120,120,120,80,80,80,80,80,80,88,120,120,120,80,80,120,120,120',
    'offline|detailed|0': '96,96,96,96,88,80,80,72,96,96,96,72,72,72,96,80,96,96,96,96,72,96,96',
    'offline|detailed|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
  },
  '375x667': {
    'lucky-ticket|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|detailed|0': '120,120,120,120,120,120,120,80,120,80,80,80,80,72,80,72,120,104,120,72,80,72,80,72,96',
    'lucky-ticket|detailed|1': '104,104,104,104,104,104,104,80,104,80,80,80,80,72,80,72,104,104,104,72,80,72,80,72,96',
    'im-asking-you|simple|0': '96,96,96,96,96,88,96,96,96,96,96,96,96,96,96',
    'im-asking-you|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|detailed|0': '120,120,104,120,104,104,104,120,88,120,120,120,120,120,72,120',
    'im-asking-you|detailed|1': '104,104,104,104,104,104,104,104,88,104,104,104,104,104,72,104',
    'offline|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|detailed|0': '120,120,120,120,112,104,96,72,80,120,80,72,72,72,80,80,120,120,120,120,72,120,120',
    'offline|detailed|1': '104,104,104,104,104,104,96,72,80,104,80,72,72,72,80,80,104,104,104,104,72,104,104',
  },
  '390x844': {
    'lucky-ticket|simple|0': '120,120,120,72,80,88,120,72,88,120,120,72,80,72,80,120',
    'lucky-ticket|simple|1': '120,120,120,72,80,88,120,72,88,120,120,72,80,72,80,120',
    'lucky-ticket|detailed|0': '120,120,120,120,120,120,120,88,120,88,88,72,72,72,80,72,120,104,120,72,88,72,72,80,104',
    'lucky-ticket|detailed|1': '120,120,120,120,120,120,120,88,120,88,88,72,72,72,80,72,120,104,120,72,88,72,72,80,104',
    'im-asking-you|simple|0': '120,120,112,112,112,96,112,120,112,112,112,120,120,120,120',
    'im-asking-you|simple|1': '120,120,112,112,112,96,112,120,112,112,112,120,120,120,120',
    'im-asking-you|detailed|0': '120,120,112,120,112,112,112,120,96,120,120,120,120,120,80,120',
    'im-asking-you|detailed|1': '120,120,112,120,112,112,112,120,96,120,120,120,120,120,80,120',
    'offline|simple|0': '120,120,104,112,96,72,72,72,72,72,80,88,120,120,120,72,72,120,120,120',
    'offline|simple|1': '120,120,104,112,96,72,72,72,72,72,80,88,120,120,120,72,72,120,120,120',
    'offline|detailed|0': '120,120,120,120,120,112,96,72,88,120,88,72,72,72,88,88,120,120,120,120,72,120,120',
    'offline|detailed|1': '120,120,120,120,120,112,96,72,88,120,88,72,72,72,88,88,120,120,120,120,72,120,120',
  },
  '412x915': {
    'lucky-ticket|simple|0': '120,120,120,80,72,96,120,80,96,120,120,80,72,80,88,120',
    'lucky-ticket|simple|1': '120,120,120,80,72,96,120,80,96,120,120,80,72,80,88,120',
    'lucky-ticket|detailed|0': '120,120,120,120,120,120,120,96,120,96,96,72,80,80,72,80,120,112,120,80,96,80,72,88,112',
    'lucky-ticket|detailed|1': '120,120,120,120,120,120,120,96,120,96,96,72,80,80,72,80,120,112,120,80,96,80,72,88,112',
    'im-asking-you|simple|0': '120,120,120,120,120,104,120,120,120,120,120,120,120,120,120',
    'im-asking-you|simple|1': '120,120,120,120,120,104,120,120,120,120,120,120,120,120,120',
    'im-asking-you|detailed|0': '120,120,120,120,120,120,120,120,104,120,120,120,120,120,80,120',
    'im-asking-you|detailed|1': '120,120,120,120,120,120,120,120,104,120,120,120,120,120,80,120',
    'offline|simple|0': '120,120,112,120,112,80,80,80,80,80,72,96,120,120,120,80,80,120,120,120',
    'offline|simple|1': '120,120,112,120,112,80,80,80,80,80,72,96,120,120,120,80,80,120,120,120',
    'offline|detailed|0': '120,120,120,120,120,120,112,80,96,120,96,80,72,80,96,96,120,120,120,120,80,120,120',
    'offline|detailed|1': '120,120,120,120,120,120,112,80,96,120,96,80,72,80,96,96,120,120,120,120,80,120,120',
  },
  '568x320': {
    'lucky-ticket|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|detailed|0': '88,88,88,88,88,88,88,88,88,88,72,72,72,72,72,72,88,80,88,72,88,72,72,72,72',
    'lucky-ticket|detailed|1': '88,88,88,88,88,88,88,88,88,88,72,72,72,72,72,72,88,80,88,72,88,72,72,72,72',
    'im-asking-you|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|detailed|0': '88,88,80,88,80,80,80,88,72,88,88,88,88,88,72,88',
    'im-asking-you|detailed|1': '88,88,80,88,80,80,80,88,72,88,88,88,88,88,72,88',
    'offline|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|detailed|0': '88,88,88,88,88,80,72,72,88,88,88,72,72,72,88,72,88,88,88,88,72,88,88',
    'offline|detailed|1': '88,88,88,88,88,80,72,72,88,88,88,72,72,72,88,72,88,88,88,88,72,88,88',
  },
  '640x360': {
    'lucky-ticket|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|detailed|0': '120,120,120,120,120,120,120,80,120,80,72,72,80,88,72,72,120,96,120,88,80,88,72,72,88',
    'lucky-ticket|detailed|1': '120,120,120,120,120,120,120,80,120,80,72,72,80,88,72,72,120,96,120,88,80,88,72,72,88',
    'im-asking-you|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'im-asking-you|detailed|0': '120,112,96,120,96,96,96,120,80,120,120,120,120,120,72,120',
    'im-asking-you|detailed|1': '120,112,96,120,96,96,96,120,80,120,120,120,120,120,72,120',
    'offline|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|detailed|0': '120,120,120,120,104,96,88,88,80,120,80,88,72,88,80,72,120,120,120,120,88,120,120',
    'offline|detailed|1': '120,120,120,120,104,96,88,88,80,120,80,88,72,88,80,72,120,120,120,120,88,120,120',
  },
  '844x390': {
    'lucky-ticket|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'lucky-ticket|detailed|0': '120,120,120,120,120,120,120,112,120,112,112,96,104,80,80,96,120,120,120,80,112,80,80,112,120',
    'lucky-ticket|detailed|1': '120,120,120,120,120,120,120,112,120,112,112,96,104,80,80,96,120,120,120,80,112,80,80,112,120',
    'im-asking-you|simple|0': '120,120,120,120,120,120,120,120,120,120,120,120,120,120,120',
    'im-asking-you|simple|1': '120,120,120,120,120,120,120,120,120,120,120,120,120,120,120',
    'im-asking-you|detailed|0': '120,120,120,120,120,120,120,120,120,120,120,120,120,120,104,120',
    'im-asking-you|detailed|1': '120,120,120,120,120,120,120,120,120,120,120,120,120,120,104,120',
    'offline|simple|0': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|simple|1': '72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72,72',
    'offline|detailed|0': '120,120,120,120,120,120,120,80,112,120,112,80,96,80,112,112,120,120,120,120,80,120,120',
    'offline|detailed|1': '120,120,120,120,120,120,120,80,112,120,112,80,96,80,112,112,120,120,120,120,80,120,120',
  },
  /* SAMPLES-END */
};
export const VIEWPORTS = ['320x568', '375x667', '390x844', '412x915', '568x320', '640x360', '844x390'];

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import { deriveSections, beatGridFromLoops } from './src/lib/play/sections.ts';
        import { fetchPlayChords } from './src/chord/play-chords-loader.ts';
        import { observationsToRuns, displayRuns } from './src/components/ChordOverlay.helpers.ts';
        import { leadSheetSymbol } from './src/components/ChordPhone.helpers.ts';
        import './src/app/globals.css';
        const noop = () => {};
        const root = createRoot(document.getElementById('root'));
        let cur = null;
        const ctx = (slug, dur, rows) => {
          const sections = deriveSections(rows, { durationSec: dur });
          return { sections, grid: beatGridFromLoops(rows) };
        };
        const draw = () => {
          const c = cur;
          root.render(React.createElement(PlayerView, {
            key: c.slug + '|' + c.mode,
            jobId: 'gate-' + c.slug, phase: { kind: 'ready' }, snapshot: c.snap,
            sections: c.sections, beatGrid: c.grid,
            lightAudio: true, onSpeed: noop, bpm: c.meta.bpm, musicalKey: c.meta.key, title: c.meta.title, artist: c.meta.artist,
            onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
          }));
        };
        // The runs the stage draws, through the app's own loader and display layer.
        window.__plan = async (slug, mode, dur, rows) => {
          const r = await fetchPlayChords('gate-' + slug);
          if (r.status !== 'ready') throw new Error('chords not ready: ' + JSON.stringify(r));
          const { sections, grid } = ctx(slug, dur, rows);
          const runs = displayRuns(observationsToRuns(r.observations), { simplify: mode === 'simple', grid, anchors: sections.map((s) => s.startSec) });
          return runs.map((x) => ({ s: x.startSec, e: x.endSec, kind: x.kind, name: leadSheetSymbol(x) }));
        };
        window.__mount = (o) => {
          try { localStorage.setItem('sl.play.chordMode.v1', o.mode); } catch (e) {}
          cur = { ...o, ...ctx(o.slug, o.snap.durationSec, o.rows) };
          draw();
        };
        window.__move = (snap) => { cur = { ...cur, snap }; draw(); };
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'chord-sampling-entry.js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.onnx': 'empty', '.wasm': 'empty' },
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-sentry',
        setup(b) {
          b.onResolve({ filter: /^@sentry\/nextjs$/ }, () => ({ path: 'sentry-stub', namespace: 'gate-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'gate-stub' }, () => ({ contents: 'export function captureMessage() {}', loader: 'js' }));
        },
      },
    ],
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS for PlayerView');
  return { js: js.text, css: nextCss(res) };
}

/** The loops rows the job page hands the player: the fixture's sections, with the job bpm. */
const rowsOf = (slug) => FIX[slug].sections.map((s) => ({ section_label: s.label, start_sec: s.start_sec, end_sec: s.end_sec, bpm: FIX[slug].bpm }));
/** The play-chords payload, shaped like the worker's artifact. */
const payloadOf = (slug) => ({ key: null, provider: 'klangio', provider_version: 'demo', duration_sec: FIX[slug].duration_sec, model_ms: 1, segments: FIX[slug].segments.map((s) => ({ ...s, confidence: 1 })) });

const snapAt = (slug, positionSec, notice) => ({
  status: 'playing',
  positionSec,
  durationSec: FIX[slug].duration_sec,
  // The notice: Keys missing (its pill stays, disabled), as play-fit-961.
  stems: STEMS.map((n) => ({ name: n, availability: notice && n === 'keys' ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
  loop: null,
  degraded: notice ? { missing: ['keys'] } : null,
  error: null,
});

async function openPage(browser, built, [width, height]) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  await ctx.addInitScript(() => localStorage.setItem('sl.play.sectionHintSeen.v1', '1'));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div><script src="/out.js"></script></body></html>',
      });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    const pm = /^\/api\/jobs\/gate-([a-z-]+)\/play-chords$/.exec(u.pathname);
    if (pm && FIX[pm[1]]) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: `/signed-${pm[1]}.json`, expires_in_sec: 60 }) });
    const sm = /^\/signed-([a-z-]+)\.json$/.exec(u.pathname);
    if (sm && FIX[sm[1]]) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payloadOf(sm[1])) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  await page.waitForFunction(() => typeof window.__mount === 'function', null, { timeout: 30000 });
  return { ctx, page, errors };
}

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/**
 * The positions to sample in one song and view: just after the start of the FIRST run of
 * every distinct chord name, plus up to LONGEST_OCCURRENCES runs of each of the
 * LONGEST_NAMES longest names. "Just after": 50 ms in, or a quarter of a shorter run.
 */
export function samplePlan(runs) {
  // Every run the stage names: chords and "?" (unknown). "No chord" is skipped, as the app's
  // Next (ChordPhone.helpers nextChord) skips it; "?" is a Next there, so it is one here (#991).
  const chords = runs.map((r, i) => ({ ...r, i })).filter((r) => r.kind !== 'none' && r.e > r.s);
  const at = (r) => r.s + Math.min(0.05, (r.e - r.s) / 4);
  const picks = new Map();
  for (const r of chords) if (!picks.has(r.i) && ![...picks.values()].some((p) => p.name === r.name)) picks.set(r.i, r);
  const longest = [...new Set(chords.map((r) => r.name))].sort((a, b) => b.length - a.length || a.localeCompare(b)).slice(0, LONGEST_NAMES);
  for (const name of longest) for (const r of chords.filter((x) => x.name === name).slice(0, LONGEST_OCCURRENCES)) picks.set(r.i, r);
  return [...picks.values()]
    .sort((a, b) => a.s - b.s)
    .map((r) => {
      const next = chords.find((x) => x.i > r.i && x.name !== r.name) ?? null;
      return { t: at(r), name: r.name, run: r.i, hasNext: next !== null, nextName: next?.name ?? null };
    });
}

function measure() {
  const q = (s) => document.querySelector(s);
  const stage = q('[data-testid="phone-chords"]');
  const name = stage?.querySelector('[data-testid="playhead-now-name"]');
  if (!name) return { now: null };
  const cs = getComputedStyle(name);
  const rg = document.createRange();
  rg.selectNodeContents(name);
  const t = rg.getBoundingClientRect();
  const clippedBy = (el, box) => {
    const out = [];
    for (let e = el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const ecs = getComputedStyle(e);
      if (ecs.overflowX !== 'visible' || ecs.overflowY !== 'visible') {
        const er = e.getBoundingClientRect();
        if (box.left < er.left - 0.02 || box.right > er.right + 0.02 || box.top < er.top - 0.02 || box.bottom > er.bottom + 0.02)
          out.push(e.getAttribute('data-testid') || e.className || e.tagName.toLowerCase());
      }
      if (ecs.position === 'fixed') break;
    }
    return out;
  };
  const shown = (el) => {
    let alpha = 1;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden') return 0;
      alpha *= Number(s.opacity);
    }
    return alpha;
  };
  const inView = (b) => b.left >= -0.5 && b.right <= innerWidth + 0.5 && b.top >= -0.5 && b.bottom <= innerHeight + 0.5 && b.width > 1 && b.height > 1;
  // A line is cut (ellipsis or overflow) when its content is wider than its box.
  const lines = [...name.children];
  const cut = [name, ...lines].some((e) => e.scrollWidth > e.clientWidth + 1 || getComputedStyle(e).textOverflow === 'ellipsis');
  const nowBox = { left: t.left, right: t.right, top: t.top, bottom: t.bottom, width: t.width, height: t.height };
  const now = {
    text: name.textContent,
    lines: lines.map((l) => l.textContent),
    px: parseFloat(cs.fontSize) || 0,
    fit: name.dataset.fit ?? null,
    placeholder: name.dataset.placeholder === 'true',
    alpha: shown(name),
    inView: inView(nowBox),
    clippedBy: clippedBy(name, nowBox),
    cut,
  };
  let next = null;
  const nx = stage.querySelector('[data-testid="phone-next"]');
  if (nx) {
    const nn = nx.querySelector('[data-testid="phone-next-name"]');
    const r = (nn ?? nx).getBoundingClientRect();
    let overlap = false;
    for (const el of [nx, ...nx.querySelectorAll('*')]) {
      const b = el.getBoundingClientRect();
      if (Math.min(t.right, b.right) - Math.max(t.left, b.left) > 0.5 && Math.min(t.bottom, b.bottom) - Math.max(t.top, b.top) > 0.5) overlap = true;
    }
    next = {
      name: nn?.textContent ?? null,
      px: nn ? parseFloat(getComputedStyle(nn).fontSize) : 0,
      alpha: shown(nn ?? nx),
      inView: inView(r),
      clippedBy: clippedBy(nn ?? nx, r),
      overlap,
    };
  }
  return { now, next };
}

/** Ok-ness of one sample; returns the list of failures (empty = ok). */
export function judge(s, floor, atFloor) {
  const f = [];
  const tag = `${s.vp} ${s.notice ? 'notice' : 'no notice'} ${s.slug} ${s.mode} t=${s.t.toFixed(3)} "${s.name}"`;
  if (!s.now) return [`${tag}: no Now rendered`];
  if (s.now.placeholder || s.now.text !== s.name) f.push(`${tag}: Now reads ${JSON.stringify(s.now.text)}, the plan says ${JSON.stringify(s.name)}`);
  if (!(s.now.alpha >= 0.99)) f.push(`${tag}: Now is not fully shown (alpha ${s.now.alpha})`);
  if (!s.now.inView) f.push(`${tag}: Now runs off the ${s.vp} screen`);
  if (s.now.clippedBy.length) f.push(`${tag}: Now is clipped by ${s.now.clippedBy.join(', ')}`);
  if (s.now.cut) f.push(`${tag}: Now overflows its line (cut or ellipsized)`);
  if (floor === undefined) f.push(`${tag}: no baseline cell for this name (add it to NOW_BASELINE)`);
  else if (!(s.now.px >= floor)) f.push(`${tag}: Now ${s.now.px}px < baseline ${floor}px for this name (baseline)`);
  if (atFloor === undefined) f.push(`${tag}: no frozen value for this sample (NOW_SAMPLES)`);
  else if (!(s.now.px >= atFloor)) f.push(`${tag}: Now ${s.now.px}px < ${atFloor}px measured at this sample on the baseline`);
  if (s.hasNext) {
    if (!s.next) f.push(`${tag}: no Next (the next chord is ${s.nextName})`);
    else {
      if (s.next.name !== s.nextName) f.push(`${tag}: Next reads ${JSON.stringify(s.next.name)}, the plan says ${JSON.stringify(s.nextName)}`);
      if (!(s.next.alpha >= 0.99) || !s.next.inView || s.next.clippedBy.length) f.push(`${tag}: Next is not fully visible (alpha ${s.next.alpha}, in view ${s.next.inView}, clipped by ${s.next.clippedBy.join(',') || '-'})`);
      if (s.next.overlap) f.push(`${tag}: Next overlaps Now`);
    }
  }
  return f;
}

let browser;
let built;
const plans = {};
const record = { samples: [], min: {} };
const measuredNames = {};

test('setup: bundle PlayerView, launch Chromium, plan the samples', async () => {
  built = await bundle();
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  const { ctx, page } = await openPage(browser, built, [390, 844]);
  try {
    for (const slug of SLUGS)
      for (const mode of MODES) {
        const runs = await page.evaluate(([s, m, d, r]) => window.__plan(s, m, d, r), [slug, mode, FIX[slug].duration_sec, rowsOf(slug)]);
        plans[`${slug}|${mode}`] = samplePlan(runs);
      }
  } finally {
    await ctx.close();
  }
  // The plan must cover every distinct chord name each song has in that view.
  for (const [k, p] of Object.entries(plans)) assert.ok(p.length >= 10, `${k}: only ${p.length} samples planned`);
});

for (const vp of VIEWPORTS) {
  test(`chord sampling @ ${vp}: Now at every distinct chord of the 3 demos (Simple + Detailed, notice off/on) is unclipped, >= the baseline; Next present and visible`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const [w, h] = vp.split('x').map(Number);
    // RECORD mode measures with no baseline (every cell is then a finding, and the run fails).
    const base = NOW_BASELINE[vp] ?? (RECORD ? {} : null);
    const vecs = NOW_SAMPLES[vp] ?? (RECORD ? {} : null);
    assert.ok(base && vecs, `no NOW_BASELINE / NOW_SAMPLES row for ${vp}`);
    const f = [];
    // The frozen vectors: one per song x view x notice, one value per planned sample, and
    // NOW_BASELINE is exactly their per-name minimum.
    const wantKeys = SLUGS.flatMap((sl) => MODES.flatMap((m) => NOTICES.map((nt) => `${sl}|${m}|${nt ? 1 : 0}`)));
    if (!RECORD) assert.deepEqual(Object.keys(vecs).sort(), [...wantKeys].sort(), `${vp}: NOW_SAMPLES keys`);
    const floors = {};
    const mins = {};
    for (const k of wantKeys) {
      if (!vecs[k]) continue;
      const [sl, m, nt] = k.split('|');
      const plan = plans[`${sl}|${m}`];
      const v = vecs[k].split(',').map(Number);
      if (v.length !== plan.length) f.push(`${vp} ${k}: ${v.length} frozen values for ${plan.length} planned samples (re-baseline, see the header)`);
      floors[k] = v;
      plan.forEach((p, i) => {
        if (!Number.isFinite(v[i])) return;
        const cell = (mins[p.name] ??= [Infinity, Infinity]);
        cell[Number(nt)] = Math.min(cell[Number(nt)], v[i]);
      });
    }
    if (!RECORD)
      for (const [name, cell] of Object.entries(base))
        if (JSON.stringify(cell) !== JSON.stringify(mins[name] ?? null)) f.push(`${vp} "${name}": NOW_BASELINE ${JSON.stringify(cell)} is not the minimum of NOW_SAMPLES ${JSON.stringify(mins[name] ?? null)}`);
    const { ctx, page, errors } = await openPage(browser, built, [w, h]);
    const names = [new Set(), new Set()];
    let n = 0;
    try {
      for (const slug of SLUGS)
        for (const mode of MODES) {
          const plan = plans[`${slug}|${mode}`];
          assert.ok(plan && plan.length, `no plan for ${slug} ${mode}`);
          await page.evaluate((o) => window.__mount(o), {
            slug, mode, rows: rowsOf(slug), meta: { ...META[slug], artist: ARTIST }, snap: snapAt(slug, plan[0].t, false),
          });
          await page.waitForFunction((want) => {
            const el = document.querySelector('[data-testid="phone-chords"] [data-testid="playhead-now-name"]');
            return el && !el.dataset.placeholder && el.textContent === want;
          }, plan[0].name, { timeout: 30000 }).catch(() => {});
          for (const notice of NOTICES)
            for (const [i, p] of plan.entries()) {
              await page.evaluate((s) => window.__move(s), snapAt(slug, p.t, notice));
              await settle(page);
              const m = await page.evaluate(measure);
              const s = { vp, notice, slug, mode, ...p, ...m };
              n++;
              names[notice ? 1 : 0].add(p.name);
              const at = floors[`${slug}|${mode}|${notice ? 1 : 0}`]?.[i];
              f.push(...judge(s, base[p.name]?.[notice ? 1 : 0], at));
              if (RECORD) record.samples.push({ vp, notice, slug, mode, t: p.t, name: p.name, nowPx: m.now?.px ?? null, fit: m.now?.fit ?? null, next: m.next?.name ?? null, nextPx: m.next?.px ?? null });
            }
        }
      if (errors.length) f.push(`${vp}: page errors ${errors.join(' | ')}`);
    } finally {
      await ctx.close();
    }
    // Coverage: every baseline name was sampled in both notice states, and nothing else.
    const want = Object.keys(base).sort();
    for (const i of [0, 1]) {
      const got = [...names[i]].sort();
      if (JSON.stringify(got) !== JSON.stringify(want)) f.push(`${vp} notice ${i ? 'on' : 'off'}: sampled names ${JSON.stringify(got)} != baseline names ${JSON.stringify(want)}`);
    }
    if (LOG) console.log(`# chord sampling ${vp}: ${n} samples, ${want.length} names, ${f.length} findings`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length} (${vp}):\n  ${f.slice(0, 60).join('\n  ')}${f.length > 60 ? `\n  ... ${f.length - 60} more` : ''}`);
  });
}

test('coverage: the baseline has exactly the 7 viewports, and every viewport the same names', () => {
  assert.deepEqual(Object.keys(NOW_BASELINE), VIEWPORTS);
  assert.deepEqual(Object.keys(NOW_SAMPLES), VIEWPORTS);
  const names = (vp) => JSON.stringify(Object.keys(NOW_BASELINE[vp]).sort());
  for (const vp of VIEWPORTS) assert.equal(names(vp), names(VIEWPORTS[0]), `${vp} names differ from ${VIEWPORTS[0]}`);
  for (const vp of VIEWPORTS) for (const [k, v] of Object.entries(NOW_BASELINE[vp])) assert.ok(Array.isArray(v) && v.length === 2 && v.every((x) => Number.isFinite(x) && x >= 28), `${vp} ${k}: ${JSON.stringify(v)}`);
});

test('teardown', async () => {
  await browser?.close();
  if (RECORD) {
    for (const s of record.samples) {
      const k = `${s.vp}|${s.name}`;
      const cell = (record.min[k] ??= [null, null]);
      const i = s.notice ? 1 : 0;
      if (s.nowPx !== null && (cell[i] === null || s.nowPx < cell[i])) cell[i] = s.nowPx;
    }
    writeFileSync(RECORD, JSON.stringify(record, null, 1));
  }
});
