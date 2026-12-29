'use client';

/**
 * One song's loops on /loops: choose parts, then ONE press gets them (29C loops redesign).
 *
 * Top to bottom, every action at the TOP (Jon: no primary actions at the bottom):
 *   1. "Choose parts": a chip per part the song was MADE with (multi-select, aria-pressed), and one
 *      quiet text button on the label line: "Clear" when every part is chosen, else "Select all".
 *      The last choice is remembered in this browser (localStorage); a remembered part the song does
 *      not have falls back to all. An older song made with fewer parts gets no dead chips, only one
 *      line: "This song has drums and bass only. Add it again to get all six parts."
 *   2. ONE primary, "Download 8 drum loops" / "Download all 48 loops" (round 2, review M1: one press
 *      for one intent). If the loops are not made yet, the press makes them: the button turns
 *      NEUTRAL and unpressable with the progress inside it, "Making loops… 14 of 48", and when making
 *      finishes the ZIP of the chosen parts downloads by itself. Round 3 (R2 Opus M1/m10): the SAME
 *      button element stays through every state, so keyboard focus is never dropped; once the ZIP
 *      starts it turns neutral (never lime) and reads "Download again", beside "8 drum loops
 *      downloading" (not "downloaded": the page cannot know the file landed). The polite live
 *      region says the same.
 *      On a phone or tablet the ZIP is not saved by itself (its browser may ignore a download that no
 *      tap started): the button then reads "Save ZIP of 48 loops", and that tap saves it.
 *   3. One quiet line: "24-bit WAV, bar-length loops." plus, for an unmade song, "Takes about a minute
 *      the first time." The drag sentence shows only while a loop row is on screen, and never on
 *      touch screens (loops-page.css `.lp-drag-hint`).
 *   4. The loops, grouped by part under headings that stick under the dock, chosen parts only.
 * The parts and the primary stick to the top while the loops scroll (`.lp-dock`). When stuck it
 * collapses (phone: one line with the song name and a "Parts: Drums" summary, then the primary;
 * desktop: the song name replaces the "Choose parts" line, and a hairline edge appears). The space it
 * gives up is put back as a bottom margin, so the loops never jump.
 *
 * RESUME (review M4). A return visit while loops are being made reads GET /api/jobs/:id/loops
 * `request.status`; queued or running starts in "Making loops…" and polls. Nothing downloads by
 * itself on a resumed visit: only a press in this visit does that.
 *
 * THE CUT IS WHOLE-SONG. POST /api/jobs/:id/loops takes no body and writes one loop_requests row
 * per job; worker/loop_cutter.py then cuts every uncut loop of that job. So the progress counts the
 * whole song. The ZIP holds the parts chosen AT THE PRESS, and starts as soon as all of their loops
 * are cut, even while the rest of the song is still being cut; changing the chips while making
 * neither starts nor redirects it (round 5, code review M1). Cutting only some parts
 * needs a column on loop_requests (a database change): not done (CHANGES.md).
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Job, Loop } from '@stem-loops/types';
import { LoopCard, loopTitles } from '@/components/LoopCard';
import { SESSION_PROBE_URL, readSessionProbe } from '@/lib/job-poll';
import { downloadLoopPack } from '@/lib/zipLoops';
import {
  LOOPS_CLOSED_SHORT,
  expiresAtMsOf,
  loopsWindowOpen,
  type LoopsClosedReason,
} from '@/lib/loops/availability';

// Stable stem order for the filter tabs (guitar is first-class, never 'piano').
// THE stem order, the mixer's (Story 2.1; brand book A3). test/brand-tokens.test.mjs pins it.
const STEM_ORDER = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
export { STEM_ORDER };

/** The chip and heading name of each part. */
export const STEM_LABEL: Readonly<Record<string, string>> = {
  drums: 'Drums',
  bass: 'Bass',
  guitar: 'Guitar',
  keys: 'Keys',
  vocals: 'Vocals',
  other: 'Other',
};

/** How often the retention window is re-checked while the page is open, in ms. */
export const WINDOW_CHECK_MS = 30 * 1000;

/** How often to re-poll while a cut is running, in ms. */
export const CUT_POLL_MS = 2500;
/** Stop polling a cut that has not finished after this long, and say so. */
export const CUT_POLL_MAX_MS = 10 * 60 * 1000;

/** Where the last choice of parts is remembered (this browser only). */
export const PARTS_STORAGE_KEY = 'sl-loops-parts';

type LoopRow = Loop & { signed_url?: string | null };

/** A loop whose WAV exists in R2. Migration 033: `cut_at` null means described, not cut. */
export function isCut(loop: Pick<LoopRow, 'cut_at'>): boolean {
  return loop.cut_at !== null && loop.cut_at !== undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The parts this song was made with: `requested_stems` when the job carries it (it decides which
 * loop rows exist), else the stems its loop rows name. Always in STEM_ORDER.
 */
export function partsMade(requested: readonly string[] | null | undefined, loops: readonly Pick<Loop, 'stem'>[]): string[] {
  const fromRows = new Set(loops.map((l) => l.stem));
  const req = Array.isArray(requested) && requested.length ? new Set(requested) : null;
  return STEM_ORDER.filter((s) => (req ? req.has(s) || fromRows.has(s) : fromRows.has(s)));
}

/** Round 4 (code review Sonnet M4): "every part" is remembered as this word, never as a list, so
 *  "Select all" on a two-part song does not narrow the next six-part song. */
export const ALL_PARTS = 'all';
export type RememberedParts = readonly string[] | typeof ALL_PARTS;

/**
 * The parts chosen when a song opens: the remembered choice, in STEM_ORDER, when every remembered
 * part is in this song; otherwise (nothing remembered, "all", an empty choice, or a part this song
 * does not have) every part it was made with.
 */
export function initialParts(remembered: RememberedParts | null | undefined, made: readonly string[]): string[] {
  if (remembered === ALL_PARTS || !Array.isArray(remembered) || remembered.length === 0) return [...made];
  if (remembered.some((s) => !made.includes(s))) return [...made];
  return STEM_ORDER.filter((s) => remembered.includes(s));
}

/** "8 drum loops", "1 bass loop", "8 loops from Other": one part's loops, by name. */
function onePartLoops(stem: string, n: number): string {
  const noun: Record<string, string> = { drums: 'drum', bass: 'bass', guitar: 'guitar', keys: 'keys', vocals: 'vocal' };
  if (stem in noun) return `${n} ${noun[stem]} ${n === 1 ? 'loop' : 'loops'}`;
  return `${plural(n, 'loop', 'loops')} from ${STEM_LABEL[stem] ?? stem}`;
}

/**
 * What the chosen loops are called, the primary's words: one part by name ("8 drum loops"), every
 * part of a song with several ("all 48 loops"), else a count ("24 loops").
 */
export function chosenLoopsPhrase(chosenStems: readonly string[], made: readonly string[], n: number): string {
  if (chosenStems.length === 1) return onePartLoops(chosenStems[0], n);
  if (made.length > 1 && chosenStems.length === made.length) return `all ${n} loops`;
  return plural(n, 'loop', 'loops');
}

/** "48 loops downloading", "8 drum loops downloading": the finish line (round 3: not "downloaded"). */
export function downloadingLine(phrase: string): string {
  const p = zipWords(phrase);
  return `${p.charAt(0).toUpperCase()}${p.slice(1)} downloading`;
}

/** Round 4 (design minor): after this long the finish line stops saying "downloading" (the
 *  browser has had the ZIP for a while) and says what happened instead. */
export const DOWNLOAD_SETTLED_MS = 8000;

/** "48 loops", "8 drum loops": the chosen loops as said of a ZIP ("ZIP of ..."). */
const zipWords = (phrase: string): string => phrase.replace(/^all /, '');

/** "ZIP of 48 loops started", "ZIP of 8 drum loops started": the finish line once it has settled. */
export function startedLine(phrase: string): string {
  return `ZIP of ${zipWords(phrase)} started`;
}

/** "drums and bass", "drums, bass and keys". */
export function partsList(stems: readonly string[]): string {
  const names = stems.map((s) => (STEM_LABEL[s] ?? s).toLowerCase());
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The stuck dock's one-line summary of the choice: "Parts: All", "Parts: Drums, Bass", "Parts: 3 of 6". */
export function partsSummary(chosenStems: readonly string[], made: readonly string[]): string {
  if (chosenStems.length === 0) return 'Parts: none';
  if (chosenStems.length === made.length) return 'Parts: All';
  if (chosenStems.length <= 2) return `Parts: ${chosenStems.map((s) => STEM_LABEL[s] ?? s).join(', ')}`;
  return `Parts: ${chosenStems.length} of ${made.length}`;
}

/** The primary action's state. Pure so tests can read it without a DOM. */
export type PrimaryState =
  | { kind: 'none' }
  /** One press: downloads now when `ready`, else makes the loops first. `count` = chosen loops. */
  | { kind: 'get'; count: number; ready: boolean }
  /** Whole-song progress (the worker cuts the whole song). */
  | { kind: 'making'; done: number; total: number };

export function primaryState(
  chosen: readonly Pick<LoopRow, 'cut_at'>[],
  all: readonly Pick<LoopRow, 'cut_at'>[],
  making: boolean,
): PrimaryState {
  if (chosen.length === 0) return { kind: 'none' };
  const allDone = all.filter(isCut).length;
  // Round 4 (Sonnet M5): once every CHOSEN loop is cut, Download is offered even while the rest
  // of the song is still being cut.
  if (making && allDone < all.length && !chosen.every(isCut)) return { kind: 'making', done: allDone, total: all.length };
  return { kind: 'get', count: chosen.length, ready: chosen.every(isCut) };
}

/** The cut was refused because the session ended: trying again cannot work, signing in can. */
export class SignedOutError extends Error {}
export const SIGNED_OUT_CUT = 'You’re signed out, so we can’t make your loops.';

export interface LoopResultsDeps {
  /** POST /api/jobs/:id/loops — ask for the cut (the whole song: see the header). Throws SignedOutError when the session ended. */
  requestCut: (jobId: string) => Promise<void>;
  /**
   * Re-read this job's loop rows so freshly cut ones (and their signed URLs) arrive.
   * Returns the rows, or nothing when it could not read them (the poll just tries again).
   */
  refresh: (jobId: string) => Promise<LoopRow[] | null | void>;
  /** The ZIP: saved, or (on a phone) the function that saves it. Injectable so a test need not drive a real Blob/anchor. */
  zip: typeof downloadLoopPack;
  /** GET /api/jobs/:id/loops `request.status` (the latest request), or null. Read once on open (resume) and
   *  while a cut brings no new loop (to stop when it is over). Optional: absent does neither. */
  readRequest?: (jobId: string) => Promise<string | null>;
  /** The remembered choice of parts. Optional: absent remembers nothing. */
  loadParts?: () => RememberedParts | null;
  saveParts?: (parts: RememberedParts) => void;
}

export const defaultDeps: LoopResultsDeps = {
  requestCut: async (jobId) => {
    const res = await fetch(`/api/jobs/${jobId}/loops`, { method: 'POST' });
    if (res.ok) return;
    // Signed out, the route answers the same 404 as for a song that is gone: ask the session which.
    if (res.status === 404) {
      const probe = await fetch(SESSION_PROBE_URL, { cache: 'no-store' }).catch(() => null);
      if (probe && readSessionProbe(probe).kind === 'missing') throw new SignedOutError();
    }
    throw new Error(`cut request failed: ${res.status}`);
  },
  // NOT a page reload. A reload reset `cutting` mid-cut, so the page came back
  // showing part of the set beside a "Cut N loops" button and stopped polling (W4
  // browser journey j1), and it re-fetched every stem each time. The job page's own
  // poll has stopped (the job is `done`), so this component reads the rows itself.
  refresh: async (jobId) => {
    const res = await fetch(`/api/jobs/${jobId}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { loops?: unknown } | null;
    return Array.isArray(body?.loops) ? (body.loops as LoopRow[]) : null;
  },
  zip: downloadLoopPack,
  readRequest: async (jobId) => {
    try {
      const res = await fetch(`/api/jobs/${jobId}/loops`, { cache: 'no-store' });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as { request?: { status?: unknown } | null } | null;
      const s = body?.request?.status;
      return typeof s === 'string' ? s : null;
    } catch {
      return null;
    }
  },
  loadParts: () => {
    try {
      const v: unknown = JSON.parse(window.localStorage.getItem(PARTS_STORAGE_KEY) ?? 'null');
      if (v === ALL_PARTS) return ALL_PARTS;
      return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : null;
    } catch {
      return null;
    }
  },
  saveParts: (parts) => {
    try {
      window.localStorage.setItem(PARTS_STORAGE_KEY, JSON.stringify(parts));
    } catch {
      /* private mode: the choice is just not remembered */
    }
  },
};

export function LoopResults({
  job,
  deps = defaultDeps,
  closed = null,
  now = Date.now,
  songName,
  partHeading: PartHeading = 'h2',
  onLoopsChange,
  onMakingChange,
}: {
  job: Job & { title?: string | null; requested_stems?: string[] | null };
  deps?: LoopResultsDeps;
  /**
   * A reason making must be off that the CALLER knows and this component cannot (e.g. the job
   * kept no stems). The retention window is checked here, from `job.expires_at`, so a page left
   * open past it turns off by itself.
   */
  closed?: LoopsClosedReason | null;
  /** Clock seam for tests. */
  now?: () => number;
  /** The song's short name, shown in the dock once it is stuck. Absent: the job title. */
  songName?: string;
  /** One level under the song's own heading, which is an h1 on a phone and an h2 beside the list. */
  partHeading?: 'h2' | 'h3';
  /** Told the loop rows whenever they change (the page's list row knows once all are cut). */
  onLoopsChange?: (loops: readonly LoopRow[]) => void;
  /** Told when making starts or stops (the page's list row says "Making loops…"). */
  onMakingChange?: (making: boolean) => void;
}) {
  // Rows read by the cut poll win over the props once there are any.
  const [fresh, setFresh] = useState<LoopRow[] | null>(null);
  const loops = useMemo(() => (fresh ?? job.loops ?? []) as LoopRow[], [fresh, job.loops]);
  // Bumped after every refresh, so a reply with an unchanged pending count still
  // schedules the next poll (the effect would otherwise not re-run).
  const [pollTick, setPollTick] = useState(0);
  const cutStarted = useRef<number | null>(null);
  // The server said this request is over (done or failed) while loops are still uncut. One more read
  // of the rows follows, because the last loops may have landed between the two reads; if they are
  // still uncut after it, nothing more is coming.
  const requestOver = useRef(false);
  // The server has taken THIS cut's request. Until then the latest request it knows is an earlier
  // one, and that one being over says nothing about this cut.
  const requestTaken = useRef(false);
  const [zipping, setZipping] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [cutError, setCutError] = useState<string | null>(null);
  // A press in THIS visit: the parts chosen AT THE PRESS (round 5, code review M1). Only this set
  // downloads by itself, once all of its loops are cut; a chip tap while making neither starts nor
  // redirects it. null = nothing to download by itself.
  const wantZip = useRef<{ stems: readonly string[]; key: string } | null>(null);
  // A ZIP started by itself during this make (early): the end of the make then announces nothing,
  // so the live region never says "downloading" and then "ready" (round 5, m1).
  const zippedEarly = useRef(false);
  // A built ZIP that a tap saves (phones and tablets). Kept once saved, so "Download again" needs no
  // second build; a change of parts lets it go.
  const [held, setHeld] = useState<{ key: string; words: string; save: () => void; saved: boolean } | null>(null);
  // The last ZIP failed: its links may be too old (they last up to 24 hours), so the next try reads new ones.
  const askNewLinks = useRef(false);
  // The choice that was last downloaded ("8 drum loops downloaded" until the choice changes).
  const [downloadedKey, setDownloadedKey] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');
  // Bumped by every ZIP that started; DOWNLOAD_SETTLED_MS later the finish line says "started".
  const [zipCount, setZipCount] = useState(0);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setSettled(false);
    if (zipCount === 0) return;
    const t = setTimeout(() => setSettled(true), DOWNLOAD_SETTLED_MS);
    return () => clearTimeout(t);
  }, [zipCount]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const partsLabelId = useId();
  const quietId = useId();

  const made = useMemo(() => partsMade(job.requested_stems, loops), [job.requested_stems, loops]);
  // A part is a key here, so a chip's state survives the poll.
  const [chosen, setChosen] = useState<readonly string[]>(() => initialParts(deps.loadParts?.() ?? null, made));
  const chosenStems = useMemo(() => made.filter((s) => chosen.includes(s)), [chosen, made]);
  const countByStem = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of loops) m.set(l.stem, (m.get(l.stem) ?? 0) + 1);
    return m;
  }, [loops]);
  // Counts on the chips only when they tell the parts apart (six "8"s are noise).
  const showCounts = new Set(made.map((s) => countByStem.get(s) ?? 0)).size > 1;

  useEffect(() => {
    onLoopsChange?.(loops);
  }, [loops, onLoopsChange]);
  useEffect(() => {
    onMakingChange?.(making);
  }, [making, onMakingChange]);
  // Round 4 (code review M3): leaving the song (unmount, or a switch to another song) stops saying
  // "Making loops…" for it. The latest callback is kept in a ref, so this runs once, at unmount.
  const makingCb = useRef(onMakingChange);
  useEffect(() => {
    makingCb.current = onMakingChange;
  }, [onMakingChange]);
  useEffect(() => () => makingCb.current?.(false), []);

  // Jon, 2026-11-14: loops can be requested only while the song is kept.
  // Re-checked on a slow tick so a page left open across the line disables
  // itself instead of offering a press the server will refuse.
  const expiresAtMs = expiresAtMsOf(job.expires_at);
  const [windowOpen, setWindowOpen] = useState(() => loopsWindowOpen({ expiresAtMs }, now()));
  useEffect(() => {
    setWindowOpen(loopsWindowOpen({ expiresAtMs }, now()));
    if (expiresAtMs === null) return;
    const id = setInterval(() => setWindowOpen(loopsWindowOpen({ expiresAtMs }, now())), WINDOW_CHECK_MS);
    return () => clearInterval(id);
  }, [expiresAtMs, now]);
  const closedReason: LoopsClosedReason | null = closed ?? (windowOpen ? null : 'expired');

  // Migration 033: the worker records every loop and encodes none of them, so a
  // job can be `done` with a full set of rows and nothing yet in R2. Only a cut
  // row has bytes to offer; an uncut one has no signed URL (the API withholds
  // it) and must not be presented as a download.
  const pending = loops.filter((l) => !isCut(l)).length;
  const chosenLoops = useMemo(() => loops.filter((l) => chosenStems.includes(l.stem)), [loops, chosenStems]);
  const chosenCut = useMemo(() => chosenLoops.filter(isCut), [chosenLoops]);
  const state = primaryState(chosenLoops, loops, making);
  const title = job.title || '';
  const chosenKey = chosenStems.join(',');
  const phrase = chosenLoopsPhrase(chosenStems, made, chosenLoops.length);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // RESUME (review M4): a cut already queued or running when the song opens starts in "Making".
  useEffect(() => {
    if (pending === 0 || closedReason || !deps.readRequest) return;
    let live = true;
    deps.readRequest(job.id).then(
      (s) => {
        if (!live || (s !== 'queued' && s !== 'running')) return;
        cutStarted.current = Date.now();
        requestOver.current = false;
        requestTaken.current = true;
        setMaking(true);
      },
      () => {},
    );
    return () => {
      live = false;
    };
    // Once per song: a later poll must not re-ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.id]);

  // The request is over and some loops were never made: stop, hand over the pressed loops that do
  // exist, and say so. Pressing again asks for the missing ones.
  const endUnfinished = (rows: LoopRow[]) => {
    const want = wantZip.current;
    const early = zippedEarly.current;
    wantZip.current = null;
    zippedEarly.current = false;
    requestOver.current = false;
    setMaking(false);
    // The pressed loops were all made and are downloading already: nothing the visitor asked for is missing.
    if (early) return;
    const asked = want ? rows.filter((l) => want.stems.includes(l.stem)) : rows;
    const ready = asked.filter(isCut);
    if (want && ready.length > 0) void doZip(ready, plural(ready.length, 'loop', 'loops'), want.key);
    setCutError(
      ready.length === 0
        ? 'We could not make these loops. Try again.'
        : `We could not make ${asked.length - ready.length} of the ${asked.length} loops. Try again to get the rest.`,
    );
  };

  // Once a cut is running, nothing pushes the finished rows here — poll until
  // the refresh brings them in. `pending` reaching 0 ends it via the re-render.
  useEffect(() => {
    if (!making || pending === 0) return;
    if (cutStarted.current !== null && Date.now() - cutStarted.current > CUT_POLL_MAX_MS) {
      setMaking(false);
      wantZip.current = null;
      setCutError('This is taking longer than usual. Reload the page in a few minutes to check on your loops.');
      return;
    }
    let live = true;
    timer.current = setTimeout(async () => {
      let rows: LoopRow[] | null = null;
      try {
        rows = (await deps.refresh(job.id)) || null;
        if (live && rows) setFresh(rows);
      } catch {
        /* a failed read is retried on the next tick */
      }
      // A request can end with loops still uncut (a missing song file, a loop that is too short, a
      // failed cut). Asked only when this read brought no new loop: no extra requests while loops
      // are arriving.
      const left = rows ? rows.filter((l) => !isCut(l)).length : 0;
      if (live && rows && left > 0 && left === pending && requestTaken.current && deps.readRequest) {
        if (requestOver.current) {
          endUnfinished(rows);
          return;
        }
        const status = await deps.readRequest(job.id).catch(() => null);
        if (live) requestOver.current = status === 'done' || status === 'failed';
      } else if (rows) {
        requestOver.current = false;
      }
      if (live) setPollTick((n) => n + 1);
    }, CUT_POLL_MS);
    return () => {
      live = false;
      if (timer.current) clearTimeout(timer.current);
    };
    // endUnfinished reads refs and the current zip only; the poll must not restart when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [making, pending, deps, job.id, pollTick]);

  const saved = useCallback((words: string, key: string) => {
    setDownloadedKey(key);
    setZipCount((n) => n + 1);
    // Round 5 (m7): a second identical line would not be announced again, so it says "again".
    const line = `${downloadingLine(words)}.`;
    setAnnounce((prev) => (prev === line ? `${downloadingLine(words)} again.` : line));
  }, []);

  const doZip = useCallback(
    async (rows: LoopRow[], words: string, key: string) => {
      setZipError(null);
      setHeld(null);
      setZipping(true);
      try {
        let linked = rows;
        if (askNewLinks.current) {
          const read = (await deps.refresh(job.id).catch(() => null)) || null;
          if (read) {
            setFresh(read);
            const byId = new Map(read.map((l) => [l.id, l]));
            linked = rows.map((l) => byId.get(l.id) ?? l);
          }
        }
        const save = await deps.zip(linked, title);
        askNewLinks.current = false;
        if (typeof save === 'function') {
          setHeld({ key, words, save, saved: false });
          setAnnounce(`Your ZIP of ${zipWords(words)} is ready to save.`);
        } else saved(words, key);
      } catch {
        askNewLinks.current = true;
        setAnnounce(''); // an earlier "ready to save" is no longer true
        setZipError('We could not build the ZIP. Try again.');
      } finally {
        setZipping(false);
      }
    },
    [deps, title, job.id, saved],
  );

  const saveHeld = () => {
    if (!held) return;
    held.save();
    setHeld({ ...held, saved: true });
    saved(held.words, held.key);
  };

  // The loops of the PRESSED set (wantZip, the choice at the press), and the words for them.
  const pressedZip = useCallback(() => {
    const want = wantZip.current;
    if (!want) return null;
    const rows = loops.filter((l) => want.stems.includes(l.stem));
    const cut = rows.filter(isCut);
    return { rows, cut, key: want.key, words: chosenLoopsPhrase(want.stems, made, rows.length) };
  }, [loops, made]);

  // The PRESSED loops are all cut while the rest is still being cut: download them now (round 4,
  // Sonnet M5). Making goes on, and so does its poll. Round 5 (code review M1): this keys on the
  // loop rows only, never on the current chips, so changing the choice cannot start a download.
  useEffect(() => {
    if (!making || pending === 0) return;
    const p = pressedZip();
    if (!p || p.rows.length === 0 || p.cut.length !== p.rows.length) return;
    wantZip.current = null;
    zippedEarly.current = true;
    void doZip(p.cut, p.words, p.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [making, pending, loops]);

  // Making finished: stop, and if the press was in this visit, download the pressed set.
  useEffect(() => {
    if (pending !== 0 || !making) return;
    setMaking(false);
    const p = pressedZip();
    wantZip.current = null;
    const early = zippedEarly.current;
    zippedEarly.current = false;
    if (p) {
      if (p.cut.length > 0) void doZip(p.cut, p.words, p.key);
    } else if (!early && chosenCut.length > 0) {
      setAnnounce(`${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} ready.`);
    }
  }, [pending, making, chosenCut, phrase, pressedZip, doZip]);

  const onPress = useCallback(async () => {
    if (zipping) return;
    if (state.kind !== 'get') return;
    if (state.ready) {
      await doZip(chosenCut, phrase, chosenKey);
      return;
    }
    if (making || closedReason) return;
    setCutError(null);
    setMaking(true);
    wantZip.current = { stems: [...chosenStems], key: chosenKey };
    zippedEarly.current = false;
    requestOver.current = false;
    requestTaken.current = false;
    cutStarted.current = Date.now();
    try {
      await deps.requestCut(job.id);
      requestTaken.current = true;
    } catch (e) {
      setMaking(false);
      wantZip.current = null;
      setCutError(e instanceof SignedOutError ? SIGNED_OUT_CUT : 'We could not start making your loops. Try again.');
    }
  }, [zipping, making, state, doZip, chosenCut, chosenStems, phrase, chosenKey, closedReason, deps, job.id]);

  const choose = (next: readonly string[]) => {
    setChosen(next);
    setCutError(null);
    setHeld(null);
    setAnnounce(''); // it spoke of the parts chosen before
    if (next.length === 0) return;
    const list = STEM_ORDER.filter((s) => next.includes(s) && made.includes(s));
    deps.saveParts?.(list.length === made.length ? ALL_PARTS : list);
  };
  const toggle = (stem: string) => choose(chosenStems.includes(stem) ? chosenStems.filter((s) => s !== stem) : [...chosenStems, stem]);
  const allChosen = chosenStems.length === made.length;

  // ── the sticky dock: stuck or not, its height, and the room it gives back ──────────────────
  const sentinelRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const firstChipRef = useRef<HTMLButtonElement>(null);
  const [stuck, setStuck] = useState(false);
  const fullH = useRef(0);
  const [comp, setComp] = useState(0);
  const [dockH, setDockH] = useState(0);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => setStuck(!e.isIntersecting && e.boundingClientRect.top < 0), { threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useLayoutEffect(() => {
    const d = dockRef.current;
    if (!d) return;
    const h = d.offsetHeight;
    if (!stuck) {
      fullH.current = h;
      setComp(0);
    } else {
      setComp(Math.max(0, fullH.current - h));
    }
    setDockH(h);
  }, [stuck, chosenKey, state.kind, downloadedKey, made.length, held]);

  // A closed song (past its window, or kept no stems) cannot be made. Its already-cut loops stay
  // downloadable unless the song itself is gone (expired).
  const blocked = closedReason !== null && ((state.kind === 'get' && !state.ready) || state.kind === 'making' || closedReason === 'expired');
  // A ZIP waiting for its tap is the one thing to do, whatever else the page is doing.
  const toSave = held && !held.saved ? held : null;
  const downloaded = !toSave && downloadedKey !== null && downloadedKey === chosenKey && state.kind === 'get' && state.ready && !zipping;

  // Round 3 (R2 Opus M1): ONE stable <button> through making, preparing, downloaded and "choose a
  // part", so a keyboard user who pressed it keeps focus at the moment of success. It is never
  // `disabled` (a disabled button drops focus); an unpressable state is aria-disabled and onPress
  // ignores it. Only the closed state swaps it for a link (there is nothing to press).
  const view: PrimaryState = toSave ? { kind: 'get', count: chosenLoops.length, ready: true } : state;
  const zippingNow = view.kind === 'get' && zipping;
  const inert = view.kind === 'making' || zippingNow || view.kind === 'none';
  const pct = view.kind === 'making' ? Math.round((view.done / Math.max(1, view.total)) * 100) : 0;
  const primary: React.ReactNode = blocked && !toSave ? (
    <a href="/" className="jp-primary lp-primary" data-testid="remake-song" aria-describedby={quietId}>
      Add this song again
    </a>
  ) : (
    <button
      type="button"
      onClick={toSave || (downloaded && held?.key === chosenKey) ? saveHeld : downloaded ? () => void doZip(chosenCut, phrase, chosenKey) : onPress}
      aria-disabled={inert ? 'true' : undefined}
      aria-busy={view.kind === 'making' || zippingNow ? 'true' : undefined}
      aria-describedby={view.kind === 'none' ? undefined : quietId}
      className={
        view.kind === 'get' && !zippingNow && !downloaded
          ? 'jp-primary lp-primary'
          : downloaded
            ? 'lp-primary lp-again-primary'
            : 'lp-primary lp-busy'
      }
      // Round 4 (code review B1): the SAME element through every state, named by what the next
      // press does: "cut-loops" while the loops are not made (or being made), "zip-loops" once they
      // are, including "Download again". Browser journey j1 waits for cut-loops, then for zip-loops
      // after the cut, and presses zip-loops for a .zip (packages/web-browser-gate/journeys).
      data-testid={view.kind === 'none' ? 'no-parts' : view.kind === 'get' && view.ready ? 'zip-loops' : 'cut-loops'}
    >
      {view.kind === 'making' && <span className="lp-busy-fill" style={{ width: `${pct}%` }} aria-hidden="true" />}
      <span className="lp-busy-text">
        {view.kind === 'making'
          ? `Making loops… ${view.done} of ${view.total}`
          : zippingNow
            ? `Preparing ${phrase}…`
            : toSave
              ? `Save ZIP of ${zipWords(toSave.words)}`
              : downloaded
                ? 'Download again'
                : view.kind === 'get'
                  ? `Download ${phrase}`
                  : 'Choose at least one part'}
      </span>
    </button>
  );

  const shownStems = chosenStems;
  const dockStyle = { marginBottom: comp || undefined } as React.CSSProperties;

  return (
    <div className="loop-results" data-testid="loop-results" style={{ ['--lp-dock-h' as string]: `${dockH}px` }}>
      <p className="lp-sr" role="status" aria-live="polite" data-testid="lp-results-announce">
        {announce}
      </p>
      <div ref={sentinelRef} className="lp-dock-sentinel" aria-hidden="true" />
      <div ref={dockRef} className="lp-dock" data-testid="lp-dock" data-stuck={stuck ? 'true' : undefined} style={dockStyle}>
        {stuck && (
          <div className="lp-dock-bar" data-testid="lp-dock-bar">
            <span className="lp-dock-song">{songName || title}</span>
            <button
              type="button"
              className="lp-dock-summary"
              data-testid="lp-dock-summary"
              onClick={() => {
                const s = sentinelRef.current;
                if (s) window.scrollTo({ top: Math.max(0, s.getBoundingClientRect().top + window.scrollY - 96) });
                // the chips show again once the dock un-sticks (the observer answers a frame later)
                setTimeout(() => firstChipRef.current?.focus({ preventScroll: true }), 80);
              }}
            >
              {partsSummary(chosenStems, made)}
            </button>
          </div>
        )}
        <div className="lp-parts" role="group" aria-labelledby={partsLabelId} data-testid="lp-parts">
          <div className="lp-parts-head">
            <p className="lp-parts-label" id={partsLabelId}>
              Choose parts
            </p>
            {made.length > 1 && (
              <button
                type="button"
                className="lp-allnone"
                data-testid="lp-allnone"
                onClick={() => choose(allChosen ? [] : made)}
              >
                {allChosen ? 'Clear' : 'Select all'}
              </button>
            )}
          </div>
          <div className="lp-chips">
            {made.map((s, i) => {
              const n = countByStem.get(s) ?? 0;
              return (
                <button
                  key={s}
                  ref={i === 0 ? firstChipRef : undefined}
                  type="button"
                  className="lp-chip"
                  data-stem={s}
                  data-testid="lp-chip"
                  aria-pressed={chosenStems.includes(s)}
                  aria-label={`${STEM_LABEL[s]}, ${plural(n, 'loop', 'loops')}`}
                  onClick={() => toggle(s)}
                >
                  <span className="lp-chip-mark" aria-hidden="true" />
                  <span className="lp-chip-name">{STEM_LABEL[s]}</span>
                  {showCounts && <span className="lp-chip-n">{n}</span>}
                </button>
              );
            })}
          </div>
          {made.length > 0 && made.length < STEM_ORDER.length && (
            <p className="lp-parts-note" data-testid="lp-not-made">
              This song has {partsList(made)} only.{' '}
              <a href="/" className="lp-link lp-inline-link">
                Add it again
              </a>{' '}
              to get all six parts (counts as a new song).
            </p>
          )}
        </div>
        <div className="lp-action">
          {primary}
          {downloaded && (
            <p className="lp-done" data-testid="lp-downloaded">
              <svg className="lp-state-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {settled ? startedLine(phrase) : downloadingLine(phrase)}
            </p>
          )}
        </div>
      </div>

      {blocked ? (
        <p className="lp-quiet" id={quietId} role="status" data-testid="cut-closed" data-reason={closedReason ?? ''}>
          {LOOPS_CLOSED_SHORT[closedReason as LoopsClosedReason]}
        </p>
      ) : (
        <p className="lp-quiet" id={quietId} data-testid="cut-explainer">
          {state.kind === 'making' ? (
            'This takes about a minute. You can leave and come back: your loops will be here.'
          ) : (
            <>
              24-bit WAV, bar-length loops.
              {/* round 3 (R2 minor 5 / m5): an unmade song warns of the wait before the press */}
              {state.kind === 'get' && !state.ready && ' Takes about a minute the first time.'}
              {/* round 3 (R2 minor 3 / m3): only while a loop row is on screen (touch: CSS hides it) */}
              {chosenCut.length > 0 && <span className="lp-drag-hint"> Drag any loop into your DAW.</span>}
            </>
          )}
        </p>
      )}
      {zipError && (
        <p role="alert" className="lp-alert" data-testid="zip-error">
          {zipError}
        </p>
      )}
      {cutError && (
        <p role="alert" className="lp-alert" data-testid="cut-error">
          {cutError}
          {cutError === SIGNED_OUT_CUT && (
            <>
              {' '}
              <a className="lp-link" href={`/login?return_to=${encodeURIComponent(`/loops?job=${job.id}`)}`}>
                Sign in
              </a>
            </>
          )}
        </p>
      )}

      {shownStems.map((s) => {
        const rows = loops.filter((l) => l.stem === s).sort((a, b) => Number(a.start_sec) - Number(b.start_sec));
        const cut = rows.filter(isCut);
        // Titled over the part's whole song order, so a loop keeps its name whether or not the ones
        // before it are cut yet.
        const titles = loopTitles(rows);
        if (!cut.length) return null;
        return (
          <section key={s} className="lp-group" data-stem={s} aria-labelledby={`lp-g-${s}`} data-testid="lp-group">
            <PartHeading className="lp-group-h" id={`lp-g-${s}`}>
              <span className="lp-group-mark" aria-hidden="true" />
              {STEM_LABEL[s]}
              <span className="lp-group-n">{plural(cut.length, 'loop', 'loops')}</span>
            </PartHeading>
            <ul className="loop-grid">
              {rows.map((loop, i) => (isCut(loop) ? <LoopCard key={loop.id} loop={loop} n={i + 1} title={titles[i]} /> : null))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
