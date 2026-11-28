/**
 * Safari fallback decoder for the Ogg/Opus play stems (#541).
 *
 * WHY. macOS Safari 18.1 rejects `decodeAudioData` on our `_stems/play/*.opus`
 * files (Ogg container, Opus codec), so every stem failed and the player showed
 * UNDECODABLE_MESSAGE while the rest of the page rendered. iPhone Safari and every
 * Chromium/Firefox decode them natively. This module is the second attempt the
 * engine makes for a stem whose native decode REJECTED — it is never chosen by
 * user-agent, only by an observed failure (engine.ts `load()`).
 *
 * HOW. Two stages, one ours and one vendored:
 *   1. `demuxOggOpus` (ogg-opus.ts) — the bounded, hostile-input-hardened Ogg
 *      demuxer this repo already owns; it yields raw Opus packets, the OpusHead
 *      and the granule-exact duration.
 *   2. `opus-decoder` (MIT, wasm-audio-decoders) — libopus compiled to WASM,
 *      which decodes raw packets to float PCM. We deliberately do NOT use
 *      `ogg-opus-decoder`: it pulls in `codec-parser`, which is LGPL-3.0, and we
 *      already have a demuxer.
 *
 * COST ON THE HAPPY PATH: none. This file is the only part in the initial
 * bundle: a loader and a memo. Everything that decodes — the demuxer, libopus
 * WASM and the PCM-to-AudioBuffer code — lives in `opus-fallback-decode.ts`,
 * reached ONLY through the dynamic `import()` in `loadWasmOpusDecode`, which
 * webpack splits into its own chunks, and that loader runs only the first time
 * a stem's native decode has already failed. Creating the fallback
 * (`createOpusFallback()`) allocates one closure and imports nothing.
 *
 * MEMORY (opus-fallback-decode.ts). Packets are decoded in batches and averaged straight into ONE mono
 * buffer at the context rate (or 48 kHz), so the stereo PCM of a whole stem
 * never exists at once — lower peak than the native path, which materialises a
 * full stereo buffer before `downmixToMono` (engine.ts).
 *
 * RATE. libopus can decode at 8/12/16/24/48 kHz, so the buffer is produced AT
 * the AudioContext rate whenever that is one of those (48 kHz desktop, 24 kHz
 * LIGHT_DECODE_SAMPLE_RATE), and the fallback stem matches native stems sample
 * for sample. Any other context rate gets a 48 kHz buffer, which an
 * AudioBufferSourceNode resamples on playback (Web Audio spec); durations are in
 * seconds, so sample-lock offsets are unaffected.
 *
 * CSP: the WASM is embedded in the JS chunk and compiled with
 * `WebAssembly.compile/instantiate`, which `script-src 'wasm-unsafe-eval'`
 * (middleware.ts, already there for ORT Web) allows. The main-thread
 * `OpusDecoder` is used, not `OpusDecoderWebWorker`, so no blob worker is
 * spawned. No CSP change.
 */

/** Second-chance decode for one stem. Resolves a MONO AudioBuffer or rejects. */
export type FallbackDecode = (bytes: ArrayBuffer, ctx: AudioContext) => Promise<AudioBuffer>;

/** Loads the decode path. Injected in tests; the real one is `loadWasmOpusDecode`. */
export type LoadFallbackDecode = () => Promise<FallbackDecode>;

/**
 * The real loader. THE ONLY way into `opus-fallback-decode.ts` (and so into
 * `opus-decoder` and the demuxer) from app code, and it is a dynamic import: do
 * not add a static one anywhere, or Chrome/Firefox/iOS users download ~90 KB
 * of WASM they will never run. Gated by play-opus-fallback.test.mjs.
 */
export const loadWasmOpusDecode: LoadFallbackDecode = async () =>
  (await import('./opus-fallback-decode.ts')).decodeWithWasm;

/**
 * Build the engine's `fallbackDecode`. The decoder module is loaded on the
 * FIRST call and shared by every later stem; a failed load is forgotten so the
 * next song can retry it.
 */
export function createOpusFallback(load: LoadFallbackDecode = loadWasmOpusDecode): FallbackDecode {
  let loading: Promise<FallbackDecode> | null = null;
  return async (bytes, ctx) => {
    if (!loading) {
      loading = load();
      loading.catch(() => {
        loading = null;
      });
    }
    const decode = await loading;
    return decode(bytes, ctx);
  };
}
