/**
 * Play-along engine: the interface contract.
 *
 * This file is TYPES ONLY and deliberately has no implementation. It exists so
 * that the engine, the stem loader, the mixer, the transport, the section
 * looper and the chord playhead can be built CONCURRENTLY without colliding —
 * the seam between them is declared here once, up front.
 *
 * Product source of truth: `claude/user-stories-play-along-2026-11-10.md` v2.0,
 * approved by Jon 2026-11-10. Where that document and the TSD disagree on
 * product behaviour, the user stories win. Every symbol below cites the story
 * whose acceptance criteria it serves.
 *
 * Architecture, from the measured spike (`claude/spike-simple-playback-engine`):
 * plain Web Audio — `decodeAudioData` plus one AudioBufferSourceNode and one
 * GainNode per stem. NOT the TSD §3 Variant D design. No `SharedArrayBuffer`,
 * no WebCodecs, and therefore no COOP/COEP work. Six-stem simultaneous playback
 * with independent gain was measured working in every configuration tested.
 */

/**
 * Fixed display and channel order. Story 2.1.
 * This is the order faders appear in, left to right.
 */
export const PLAYABLE_STEMS = [
  'drums',
  'bass',
  'guitar',
  'keys',
  'vocals',
  'other',
] as const;

export type StemName = (typeof PLAYABLE_STEMS)[number];

/**
 * 48 kHz, mono.
 *
 * ⚠️ UNITS. Every figure in this comment is MiB (2²⁰ bytes), and every one of
 * them used to be labelled "MB". They were never MB: the formula below yields
 * BYTES, and these came from dividing bytes by 2²⁰. The RSS figures are MiB
 * too — they are read from VmRSS, which the kernel reports in KiB — so MiB is
 * the unit that keeps PCM and RSS comparable, and it is the unit Jon's ~600 bar
 * was set against. The labels are fixed; no number below has changed meaning.
 * 1 MiB = 1.048576 MB, so every figure here is ~4.8% LARGER stated in MB.
 *
 * A Web Audio AudioBuffer is always Float32, so PCM bytes are exactly
 *   stems x duration x sampleRate x channels x 4
 * with no slack. The mono downmix is the load-bearing saving, not the rate.
 * These are asserted, not asserted-by-comment: `play-engine.test.mjs`
 * recomputes each one from the constants in this file and fails if they drift.
 *
 * MEASURED, not assumed — 6 stems x 300 s, SETTLED (all six monos resident):
 *   48 kHz stereo  691,200,000 B = 659.2 MiB PCM / 805 MiB RSS  fails
 *   48 kHz mono    345,600,000 B = 329.6 MiB PCM / 576 MiB RSS  SHIPPING
 *   24 kHz mono    172,800,000 B = 164.8 MiB PCM / 356 MiB RSS  fallback
 *
 * The PCM column is arithmetic and is asserted below. The RSS column is
 * INHERITED from the 2026-11-10 measurement and was taken a different way —
 * today's renderer-only figures for the 48 kHz mono row are 480-484 MiB
 * settled, not 576. Treat the three RSS numbers above as that run's record,
 * not as current, and prefer the table further down.
 *
 * ⚠️ PCM IS NOT RSS, AND SETTLED IS NOT PEAK. Three different quantities get
 * quoted as if they were one number. They are not, and the only one that
 * decides whether a tab survives is the last:
 *
 *   PCM         what the formula above computes. Live audio bytes, nothing else.
 *   SETTLED RSS the process once the load is over and memory is reclaimed.
 *   PEAK RSS    the process high-water mark (VmHWM) DURING the load. THIS ONE.
 *
 * `load()` decodes one stem at a time and `decodeAudioData` hands back a
 * STEREO buffer, so at the last decode five mono buffers are already resident
 * beside it: live PCM peaks at SEVEN whole-track mono buffers, not six. That
 * count is not prose — `apps/web/test/play-engine.test.mjs` reads it off the
 * engine in 'peak live whole-track buffers during load is stems + 1'.
 *
 *   6 stems, 48 kHz mono, 300 s        PCM
 *     settled   6 x 57,600,000 B = 345,600,000 B = 329.6 MiB
 *     peak      7 x 57,600,000 B = 403,200,000 B = 384.5 MiB   (+16.7%, = 7/6)
 *
 * ⚠️ BUT PCM IS THE SMALL PART, AND THE ~600 MiB BAR IS NOT MET. Measured
 * renderer VmHWM, reset immediately before the stem loop, real Chromium:
 *
 *                                        before 2026-11-11   after    reps
 *     8 kHz WAV, gc() forced per stem       766-767 MiB    656-658   12+12
 *     8 kHz WAV, NO forced gc()             764-775 MiB    658-776    9+13
 *     real Ogg/Opus 48 kHz (production)     870-871 MiB    762-763     3+3
 *
 * ⚠️ The middle row is BIMODAL: with no forced gc() the after arm lands at
 * base level about as often as it lands low (775, 712, 712, 711, 776, 774 in
 * one block). Claim no benefit on that row.
 *
 * The decode-transient fix of 2026-11-11 lowered the high-water mark by up to
 * ~110 MiB — by releasing each spent channel's store on the spot instead of
 * leaving it to GC. UP TO, and the qualifier is the point: what base pays for
 * is the previous stem's stereo buffer still being resident when the next
 * decode runs, so the saving is exactly the collector's lag. A forced `gc()`
 * in the same turn cannot collect it (base 766); a `gc()` after a yield can
 * (base 656); the release gets it either way (657, both columns). So against
 * a lazy collector the fix is worth ~110 MiB, against an eager one nothing,
 * and under real GC timing somewhere in 0..110 that nobody controls. What it
 * reliably buys is INDEPENDENCE FROM GC TIMING — which is the property that
 * matters on iOS, where WebKit 189337 makes the collector the slow one.
 * It did NOT bring the mark under Jon's ~600 MiB bar
 * (relaxed from 400 on 2026-11-10 so the reference track keeps full
 * bandwidth), and on the production Opus path the mark is ~762 MiB. What sets
 * it now is `decodeAudioData` itself, not the downmix: the mark still sits
 * ~175 MiB above settled and none of that is the mono buffer.
 *
 * The seven-buffer PCM figure above is a LIVE-PCM property, not a VmHWM one.
 * Variants that release late measure the same high-water mark as the shipped
 * one while holding eight buffers live; the difference shows in sampled RSS
 * (592 vs 548), not in the process peak. Do not read 384.5 MiB as a predictor
 * of VmHWM — it is a floor, and a distant one.
 *
 * So MAX_TRACK_SEC below is a hard ceiling, and the bar is currently MISSED,
 * not nearly met. Do not quote 548, 484 or 329.6 as "the peak" — 548 is the
 * highest RSS SAMPLE anyone caught, which is a different and smaller thing
 * than VmHWM, and quoting it is the exact mistake this comment exists to stop.
 * Measured on one headless Chromium on one Linux box; not on WebKit, not on a
 * device. See MEMORY in `./engine.ts` for the method and the caveats.
  */
export const PLAYBACK_SAMPLE_RATE = 48_000;
export const PLAYBACK_CHANNELS = 1;

/**
 * 300 s hard ceiling. Story 1.4, approved by Jon 2026-11-10: refuse clearly
 * above this rather than silently degrading quality.
 *
 * Revised 2026-11-14 (Jon): a longer SONG is no longer refused — the worker trims
 * every input to its first MAX_UPLOAD_DURATION_SEC (= this) seconds, so a track
 * should never reach the player over it. The engine's check stays as the safety net.
 *
 * Deliberately equal to the worker's KLANGIO_MAX_AUDIO_SEC so that chords and
 * playback share ONE product ceiling. If either moves, move both.
 */
export const MAX_TRACK_SEC = 300;

/** Per-stem availability. Story 5 — a missing stem must be visible, not silent. */
export type StemAvailability =
  | 'ready'
  | 'unavailable'   // never produced
  | 'encode_failed'; // produced then failed to encode or upload

export interface StemState {
  readonly name: StemName;
  readonly availability: StemAvailability;
  /** 0..1. Story 2.2 — continuous, not binary. */
  readonly gain: number;
  /** Story 2.3. Independent of gain: unmuting restores the previous gain. */
  readonly muted: boolean;
  /** Story 2.4 — Jon: "we want what Moises has", both mute AND solo. */
  readonly soloed: boolean;
  /**
   * True when this stem is currently silent for any reason. The engine is the
   * ONLY place this is computed; the mixer renders from it rather than
   * re-deriving solo logic, so there is exactly one implementation to be right.
   *
   *   effectivelySilent = muted || (anySoloed && !soloed)
   *
   * where `anySoloed` is true when ANY stem in the mix has `soloed === true`.
   *
   *   - nothing soloed        → only muted stems are silent
   *   - one or more soloed    → every NON-soloed stem is silent; all the
   *                             soloed ones play, however many there are
   *   - soloed AND muted      → still silent; mute wins
   *
   * ⚠️ The first version of this comment said "muted, or some OTHER stem is
   * soloed", which is wrong and was caught by an agent building against it.
   * Read literally, two soloed stems each see "some other stem is soloed" and
   * silence each other — the opposite of additive solo. The predicate above is
   * normative; the prose is not. Any implementation needs a test for the
   * TWO-STEMS-SOLOED case specifically, because that is the case the wrong
   * reading breaks and the only one that distinguishes them.
   */
  readonly effectivelySilent: boolean;
}

export type TransportStatus = 'idle' | 'loading' | 'ready' | 'playing' | 'ended' | 'error';

/** Story 4.5 — section looping, from `loops.section_label` we already compute. */
export interface LoopRegion {
  readonly startSec: number;
  readonly endSec: number;
  /** e.g. "chorus". Absent for a hand-dragged region. */
  readonly label?: string;
  /** The name the screen shows for it, once decided (saved names included); absent = named from `label`. */
  readonly name?: string;
  /**
   * D16 phase B: how sure the worker is of `label`, 0..1 (the weakest
   * `loops.section_confidence` among the rows the region was built from).
   * Absent when any of those rows is unscored (NULL: rows made before
   * migration 047, stub rows). Read through reliableSectionName.
   */
  readonly confidence?: number;
  /** True when the whole song was heard to name this part (lib/song-parts.ts): an unsure name shows as "Bridge?". */
  readonly detected?: boolean;
}

export interface EngineSnapshot {
  readonly status: TransportStatus;
  /** Seconds. Story 3.3 — the chord playhead reads THIS, nothing else. */
  readonly positionSec: number;
  readonly durationSec: number;
  readonly stems: readonly StemState[];
  readonly loop: LoopRegion | null;
  /** Story 5.1 — present when some stem could not be made ready. */
  readonly degraded: { readonly missing: readonly StemName[] } | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  /**
   * Phase C C1 (Beta): the speed actually playing (1 = 100%, 0.9, 0.75). Pitch
   * is kept. `positionSec` is always SONG time, already corrected for the
   * stretch latency, so nothing that reads it needs to know the speed.
   * Absent on engines without slow-down: read as 1.
   */
  readonly playbackRate?: number;
  /** True while a requested speed waits for the stretch nodes to start. */
  readonly speedPending?: boolean;
  /** #448: the requested speed while `speedPending`; absent otherwise. */
  readonly pendingRate?: number;
  /**
   * #545: the last Play could not get sound out (iOS left the AudioContext
   * 'interrupted' / resume() refused). Status is 'ready', never 'playing'; the
   * next Play rebuilds the context inside the tap. Absent = false.
   */
  readonly audioBlocked?: boolean;
}

/**
 * The engine.
 *
 * Implementations MUST hold these invariants — they are the Gate 2 and Gate 3
 * pass conditions, and each is an acceptance criterion a user can feel:
 *
 *  - All stems stay SAMPLE-LOCKED through play, pause, seek and loop. No drift.
 *    (Story 4.3.)
 *  - `setGain` / `setMute` / `setSolo` must NOT restart or reseek playback, and
 *    must not produce an audible click. (Stories 2.5 and 2.6.)
 *  - `positionSec` advances monotonically while playing, except across a seek
 *    or a loop wrap.
 *  - Every method is safe to call in any status; calls that cannot apply are
 *    no-ops rather than throws. A UI must never need a status guard to be safe.
 */
export interface PlayEngine {
  load(input: StemSource[], opts?: EngineLoadOptions): Promise<void>;
  /** Per-stem decode outcome of the last finished load (#partial-load). Optional for fakes. */
  getLoadReport?(): EngineLoadReport | null;
  /**
   * Open (or resume) the AudioContext and its output inside a tap that comes BEFORE the song
   * has loaded: iOS lets audio start only from a tap. Does not change the status; `load()`
   * reuses both. Optional for fakes.
   */
  prime?(): void;
  play(): void;
  pause(): void;
  /** Clamped to [0, durationSec]. Safe while paused. */
  seek(positionSec: number): void;

  /** `gain` is clamped to [0, 1]. */
  setGain(stem: StemName, gain: number): void;
  setMute(stem: StemName, muted: boolean): void;
  /** Solo is additive: several stems may be soloed at once. */
  setSolo(stem: StemName, soloed: boolean): void;

  /** `null` clears the loop. Story 4.5. */
  setLoop(region: LoopRegion | null): void;
  /** Phase C C1 (Beta): 1, 0.9 or 0.75; anything else is a no-op. Optional: engines without slow-down omit it. */
  setPlaybackRate?(rate: number): void;
  /** False when this engine cannot slow down (no stretch support, or it failed to start). */
  readonly canChangeSpeed?: boolean;

  getSnapshot(): EngineSnapshot;
  /** Returns an unsubscribe fn. Fires at least on every status change. */
  subscribe(listener: (s: EngineSnapshot) => void): () => void;
  /**
   * Resume a suspended / interrupted AudioContext while playing, without
   * touching the transport (phones: screen wake, app switch back, a tap).
   * Optional so existing fakes stay valid; the Web Audio engine implements it.
   */
  resumeAudio?(): void;
  /** The AudioContext's reported `outputLatency` / `baseLatency`, or null. Optional for fakes. */
  audioLatency?(): { outputLatency?: number; baseLatency?: number } | null;
  /**
   * Seconds from a voice starting to it being heard through the time-stretch
   * pipeline at the rate now playing (#383): 0 at 100% or with no stretch nodes.
   * A start from `play()` is heard this much later. Optional for fakes.
   */
  stretchLatencySec?(): number;
  /** Subscribe to AudioContext state changes; returns an unsubscribe fn. Optional for fakes. */
  onAudioStateChange?(cb: (state: string) => void): () => void;

  /** Releases AudioContext and buffers. Safe to call twice. */
  dispose(): void;
  /**
   * dispose(), but the AudioContext stays open and is handed back (null when there is none), for
   * the next song's engine (lib/play/auto-next.ts). Optional for fakes.
   */
  disposeKeepingContext?(): AudioContext | null;
}

/**
 * #partial-load (2026-12-13). Optional hooks for `PlayEngine.load`; all absent = the old load.
 */
export interface EngineLoadOptions {
  /**
   * Called at most ONCE per stem, only when its decode (native, then the fallback) failed.
   * Resolves fresh bytes for ONE more decode, or null to give up. A throw counts as null.
   */
  readonly heal?: (name: StemName, bytes: ArrayBuffer) => Promise<ArrayBuffer | null>;
  /** Called after a stem decoded, before the next decode starts, with the bytes that decoded. Awaited. */
  readonly onDecoded?: (name: StemName, bytes: ArrayBuffer) => Promise<unknown> | void;
  /** Remove each decoded stem from `input` (the caller's array), so its compressed bytes can go. */
  readonly release?: boolean;
  /**
   * Stems that arrive DURING the load (stem-feed.ts), in any order; null ends it. When given,
   * `input` is not read: the engine decodes each stem as it comes, while the rest download.
   */
  readonly feed?: () => Promise<StemSource | null>;
  /**
   * How many stems may decode at once; default 1. 2 is for a desktop only, and the engine
   * keeps to 1 for a long song: see "TWO AT ONCE" in engine.ts. Any other value is 1.
   */
  readonly lanes?: 1 | 2;
}

export interface StemDecodeReport {
  /** `not_supplied`: the loader had no bytes for it; `failed`: bytes did not decode, after any heal. */
  readonly outcome: 'ok' | 'not_supplied' | 'failed';
  /** Error NAME(s), e.g. `EncodingError`, `EncodingError/fb:Error>EncodingError`; null when none. */
  readonly error: string | null;
  /** The first decode failed and the heal hook was called. */
  readonly retried: boolean;
  /** The heal's bytes decoded. */
  readonly healed: boolean;
}

export interface EngineLoadReport {
  readonly stems: Readonly<Record<StemName, StemDecodeReport>>;
  /** AudioContext state when the load finished (a closed / interrupted context explains a run of failures). */
  readonly ctxState: string | null;
}

/** One stem's bytes plus where they came from. Produced by the stem loader. */
export interface StemSource {
  readonly name: StemName;
  readonly bytes: ArrayBuffer;
}

/**
 * What the loader returns. `missing` feeds `EngineSnapshot.degraded`, which is
 * what Story 5.1 renders — PR #176 added `expected`/`complete` to the stems
 * route for exactly this.
 */
export interface LoadedStems {
  readonly sources: readonly StemSource[];
  readonly missing: readonly StemName[];
}

// ─── UI props ────────────────────────────────────────────────────────────────
// Components take a snapshot plus callbacks. They never reach into the engine
// directly, so each can be built and tested against a plain object.

export interface MixerProps {
  readonly stems: readonly StemState[];
  readonly onGain: (stem: StemName, gain: number) => void;
  readonly onMute: (stem: StemName, muted: boolean) => void;
  readonly onSolo: (stem: StemName, soloed: boolean) => void;
}

export interface TransportProps {
  readonly status: TransportStatus;
  readonly positionSec: number;
  readonly durationSec: number;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onSeek: (positionSec: number) => void;
}

export interface SectionLoopProps {
  readonly sections: readonly LoopRegion[];
  readonly active: LoopRegion | null;
  readonly onLoop: (region: LoopRegion | null) => void;
}

/**
 * The ONLY addition to ChordOverlay's existing props. Story 3.
 *
 * `positionSec` drives a marker that STEPS to each chord change, Chordify-style
 * — not a continuously scrolling score (Jon, 2026-11-10).
 *
 * Trap for implementers: the existing `<input type="range">` in
 * ChordOverlay.tsx is the ZOOM slider, not a seek bar. Do not wire transport
 * to it.
 */
export interface ChordPlayheadProps {
  readonly positionSec: number | null;
}
