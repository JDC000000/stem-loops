/**
 * The decode half of the #541 Safari fallback — see opus-fallback.ts for the
 * why. THIS MODULE IS LAZY: app code reaches it only through the dynamic
 * `import()` in `loadWasmOpusDecode`, so it, the demuxer (ogg-opus.ts) and
 * `opus-decoder` (MIT, libopus WASM) are split out of the initial bundle.
 *
 * MEMORY. Packets are decoded in batches and averaged straight into ONE mono
 * buffer, so the stereo PCM of a whole stem never exists at once — a lower
 * peak than the native path, which materialises a full stereo buffer before
 * `downmixToMono` (engine.ts).
 *
 * RATE. See opus-fallback.ts: the context rate when libopus supports it
 * (48 kHz desktop, 24 kHz light path), otherwise 48 kHz.
 */

import { OpusDecoder } from 'opus-decoder';

import { OPUS_TIMEBASE_HZ, demuxOggOpus } from './ogg-opus.ts';
import type { FallbackDecode } from './opus-fallback.ts';
import { PLAYBACK_CHANNELS, PLAYBACK_SAMPLE_RATE } from './types.ts';

/** The slice of `opus-decoder`'s `OpusDecoder` we use. Injected in tests. */
export interface OpusDecoderLike {
  readonly ready: Promise<void>;
  decodeFrames(frames: Uint8Array[]): {
    channelData: Float32Array[];
    samplesDecoded: number;
    sampleRate: number;
    errors: unknown[];
  };
  free(): void;
}

export type OpusDecoderFactory = (options: {
  channels: number;
  preSkip: number;
  sampleRate: number;
}) => OpusDecoderLike;

/** Sample rates libopus can decode to directly (RFC 6716 §2). */
export const OPUS_DECODE_RATES: readonly number[] = [8000, 12000, 16000, 24000, 48000];

/** Packets per `decodeFrames` call: ~5 s of 20 ms packets, ~1.9 MB stereo PCM. */
export const DECODE_BATCH_PACKETS = 256;

/** The real libopus (WASM) decoder. */
export const wasmOpusDecoderFactory: OpusDecoderFactory = (options) =>
  new OpusDecoder({
    ...options,
    // `fallbackRate` only ever returns a member of OPUS_DECODE_RATES.
    sampleRate: options.sampleRate as 8000 | 12000 | 16000 | 24000 | 48000,
  }) as unknown as OpusDecoderLike;

/** Pick the rate the fallback decodes at for this context. */
export function fallbackRate(ctxRate: number): number {
  return OPUS_DECODE_RATES.includes(ctxRate) ? ctxRate : PLAYBACK_SAMPLE_RATE;
}

/**
 * Demux + decode one Ogg/Opus stem to a mono AudioBuffer. Throws on anything
 * the demuxer refuses (OggOpusError), on a decoder that will not start (e.g. a
 * CSP that blocks WASM), and on a stream that decodes to nothing.
 */
export async function decodeOggOpusMono(
  bytes: ArrayBuffer,
  ctx: AudioContext,
  makeDecoder: OpusDecoderFactory,
  /** Packets per `decodeFrames` call. Injected by tests to cross batch boundaries. */
  batchPackets: number = DECODE_BATCH_PACKETS,
): Promise<AudioBuffer> {
  const demuxed = demuxOggOpus(new Uint8Array(bytes));
  const { head, packets } = demuxed;
  if (packets.length === 0) throw new Error('Ogg/Opus stream has no audio packets');

  const rate = fallbackRate(ctx.sampleRate);
  // Granule-exact length: libopus removes the pre-skip but NOT the end trim
  // (RFC 7845 §4.4), so the decoder emits up to one packet too many.
  const length = Math.round(demuxed.durationSec * rate);
  if (!(length > 0)) throw new Error('Ogg/Opus stream has zero duration');

  // OpusHead output gain (already clamped to +-20 dB by the demuxer). libopus'
  // packet decoder does not apply it; the native path does.
  const gain = head.outputGainDb === 0 ? 1 : Math.pow(10, head.outputGainDb / 20);

  // OpusHead pre-skip is in 48 kHz samples (RFC 7845 §4.1), but opus-decoder
  // trims it in OUTPUT samples: measured, a 312-sample pre-skip at 24 kHz drops
  // 312 samples (13 ms), not 156 — 6.5 ms out of step with a native stem. Scale it.
  const preSkip = Math.round((head.preSkip * rate) / OPUS_TIMEBASE_HZ);
  const decoder = makeDecoder({ channels: head.channels, preSkip, sampleRate: rate });
  try {
    await decoder.ready;
    const mono = ctx.createBuffer(PLAYBACK_CHANNELS, length, rate);
    const out = mono.getChannelData(0);
    let written = 0;
    let errors = 0;
    const step = Number.isInteger(batchPackets) && batchPackets > 0 ? batchPackets : DECODE_BATCH_PACKETS;
    for (let p = 0; p < packets.length && written < length; p += step) {
      const batch = packets.slice(p, p + step).map((pk) => pk.data);
      const res = decoder.decodeFrames(batch);
      errors += res.errors.length;
      const chans = res.channelData;
      const n = Math.min(res.samplesDecoded, length - written);
      if (chans.length === 0 || n <= 0) continue;
      const scale = gain / chans.length;
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < chans.length; c++) s += chans[c][i];
        out[written + i] = s * scale;
      }
      written += n;
    }
    if (written === 0) throw new Error('Opus decoder produced no samples');
    // A packet error decodes as silence. A few are tolerable (the native path
    // would conceal them too); a stream that is mostly errors is not audio.
    if (errors * 2 > packets.length) throw new Error(`Opus decoder failed on ${errors} of ${packets.length} packets`);
    return mono;
  } finally {
    try {
      decoder.free();
    } catch {
      /* already freed or never started */
    }
  }
}

/** The engine-facing decode: demux + libopus WASM + mono AudioBuffer. */
export const decodeWithWasm: FallbackDecode = (bytes, ctx) =>
  decodeOggOpusMono(bytes, ctx, wasmOpusDecoderFactory);
