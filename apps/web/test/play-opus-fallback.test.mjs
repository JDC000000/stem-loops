// #541 — Safari Ogg/Opus fallback (apps/web/src/lib/play/opus-fallback.ts and
// the `fallbackDecode` hook in engine.ts `load()`).
//
// macOS Safari 18.1 REJECTS `decodeAudioData` on our Ogg/Opus play stems. The
// engine now retries ONLY the stems that failed through a WASM Opus decoder
// that is dynamically imported on that failure. These tests run the REAL engine
// against a minimal fake AudioContext whose `decodeAudioData` rejects on
// demand, and the REAL decoder (opus-decoder, WASM, runs in Node) against the
// repo's mono.opus fixture.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ENGINE_ERROR, WebAudioPlayEngine } from '../src/lib/play/engine.ts';
import { createOpusFallback } from '../src/lib/play/opus-fallback.ts';
import {
  decodeOggOpusMono,
  fallbackRate,
  wasmOpusDecoderFactory,
} from '../src/lib/play/opus-fallback-decode.ts';
import { demuxOggOpus } from '../src/lib/play/ogg-opus.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const MONO_OPUS = readFileSync(join(HERE, 'fixtures/mono.opus'));
const monoOpusBytes = () => MONO_OPUS.buffer.slice(MONO_OPUS.byteOffset, MONO_OPUS.byteOffset + MONO_OPUS.byteLength);

// ─── a minimal fake Web Audio ───────────────────────────────────────────────

function makeBuffer(channels, length, sampleRate) {
  const data = Array.from({ length: channels }, () => new Float32Array(length));
  return {
    numberOfChannels: channels,
    length,
    sampleRate,
    duration: length / sampleRate,
    getChannelData: (c) => data[c],
  };
}

const param = () => ({
  value: 1,
  setValueAtTime() {},
  linearRampToValueAtTime() {},
  setTargetAtTime() {},
  cancelScheduledValues() {},
});

class FakeCtx {
  /** `failing`: stem names whose native decode REJECTS (Safari). */
  constructor({ sampleRate = 48000, failing = [], empty = [] } = {}) {
    this.sampleRate = sampleRate;
    this.currentTime = 1;
    this.state = 'running';
    this.destination = { kind: 'destination' };
    this.failing = new Set(failing);
    this.empty = new Set(empty);
    this.sources = [];
    this.nativeBuffers = new Map();
  }
  createGain() {
    return { gain: param(), connect: (d) => d, disconnect() {} };
  }
  createBufferSource() {
    const s = {
      buffer: null,
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      onended: null,
      playbackRate: param(),
      connect: (d) => d,
      disconnect() {},
      start() {},
      stop() {},
    };
    this.sources.push(s);
    return s;
  }
  createBuffer(channels, length, sampleRate) {
    return makeBuffer(channels, length, sampleRate);
  }
  async decodeAudioData(bytes) {
    const name = new TextDecoder().decode(new Uint8Array(bytes));
    await Promise.resolve();
    if (this.failing.has(name)) throw new DOMException('Decoding failed', 'EncodingError');
    if (this.empty.has(name)) return makeBuffer(1, 0, this.sampleRate);
    const b = makeBuffer(1, 2 * this.sampleRate, this.sampleRate);
    this.nativeBuffers.set(name, b);
    return b;
  }
  resume() {
    return Promise.resolve();
  }
  addEventListener() {}
}

const stemSources = () =>
  PLAYABLE_STEMS.map((name) => ({ name, bytes: new TextEncoder().encode(name).buffer }));

/** A fallback spy: records each call, returns a distinct mono buffer per stem. */
function spyFallback({ fail = false } = {}) {
  const calls = [];
  const returned = new Map();
  const fn = async (bytes, ctx) => {
    const name = new TextDecoder().decode(new Uint8Array(bytes));
    calls.push({ name, bytes, ctx });
    if (fail) throw new Error('fallback decode failed');
    const b = makeBuffer(1, 2 * 48000, 48000);
    returned.set(name, b);
    return b;
  };
  return { fn, calls, returned };
}

function engineWith(ctx, fallbackDecode) {
  return new WebAudioPlayEngine({
    createAudioContext: () => ctx,
    scheduleFrame: () => () => {},
    ...(fallbackDecode ? { fallbackDecode } : {}),
  });
}

const availability = (engine) =>
  Object.fromEntries(engine.getSnapshot().stems.map((s) => [s.name, s.availability]));

// ─── engine: when the fallback runs ─────────────────────────────────────────

test('decodeAudioData rejects for every stem -> fallback runs per stem -> the engine plays its buffers', async () => {
  const ctx = new FakeCtx({ failing: PLAYABLE_STEMS });
  const spy = spyFallback();
  const engine = engineWith(ctx, spy.fn);
  const sources = stemSources();
  await engine.load(sources);

  assert.deepEqual(spy.calls.map((c) => c.name), [...PLAYABLE_STEMS]);
  // The fallback gets the loader's own bytes (not a detached copy) and the engine's context.
  for (const [i, c] of spy.calls.entries()) {
    assert.ok(c.bytes === sources[i].bytes, `${c.name}: fallback must get the source bytes`);
    assert.ok(c.ctx === ctx, `${c.name}: fallback must get the engine context`);
  }
  const snap = engine.getSnapshot();
  assert.equal(snap.error, null);
  assert.equal(snap.status, 'ready');
  assert.ok(Object.values(availability(engine)).every((a) => a === 'ready'));

  engine.play();
  assert.equal(ctx.sources.length, PLAYABLE_STEMS.length);
  for (const s of ctx.sources) {
    const owner = [...spy.returned.entries()].find(([, b]) => b === s.buffer);
    assert.ok(owner, 'every playing source must be fed a buffer the fallback returned');
  }
  engine.dispose();
});

test('decode succeeds -> the fallback is never called and the decoder module is never loaded', async () => {
  const ctx = new FakeCtx();
  let loads = 0;
  const fallback = createOpusFallback(async () => {
    loads++;
    throw new Error('must not load on the happy path');
  });
  let fallbackCalls = 0;
  const engine = engineWith(ctx, (b, c) => {
    fallbackCalls++;
    return fallback(b, c);
  });
  await engine.load(stemSources());
  assert.equal(fallbackCalls, 0);
  assert.equal(loads, 0);
  assert.equal(engine.getSnapshot().status, 'ready');
  engine.play();
  for (const s of ctx.sources) {
    assert.ok([...ctx.nativeBuffers.values()].some((b) => b === s.buffer), 'native buffers play');
  }
  engine.dispose();
});

test('fallback also fails -> PLAY_DECODE_FAILED (Player shows UNDECODABLE_MESSAGE)', async () => {
  const ctx = new FakeCtx({ failing: PLAYABLE_STEMS });
  const spy = spyFallback({ fail: true });
  const engine = engineWith(ctx, spy.fn);
  await engine.load(stemSources());
  assert.equal(spy.calls.length, PLAYABLE_STEMS.length);
  assert.equal(engine.getSnapshot().error?.code, ENGINE_ERROR.DECODE_FAILED);
  engine.dispose();
});

test('fallback whose decoder module will not load (e.g. WASM blocked) -> PLAY_DECODE_FAILED', async () => {
  const ctx = new FakeCtx({ failing: PLAYABLE_STEMS });
  let loads = 0;
  const engine = engineWith(
    ctx,
    createOpusFallback(async () => {
      loads++;
      throw new Error('CompileError: WebAssembly.compile() refused by CSP');
    }),
  );
  await engine.load(stemSources());
  assert.ok(loads >= 1);
  assert.equal(engine.getSnapshot().error?.code, ENGINE_ERROR.DECODE_FAILED);
  engine.dispose();
});

test('real fallback on non-Opus bytes rejects (demux refuses) -> PLAY_DECODE_FAILED', async () => {
  const ctx = new FakeCtx({ failing: PLAYABLE_STEMS });
  const engine = engineWith(ctx, createOpusFallback());
  await engine.load(stemSources());
  assert.equal(engine.getSnapshot().error?.code, ENGINE_ERROR.DECODE_FAILED);
  engine.dispose();
});

test('mixed: only the stems that failed natively go through the fallback', async () => {
  const failing = ['vocals', 'drums'].filter((n) => PLAYABLE_STEMS.includes(n));
  assert.equal(failing.length, 2, 'fixture stems exist in the contract');
  const ctx = new FakeCtx({ failing });
  const spy = spyFallback();
  const engine = engineWith(ctx, spy.fn);
  await engine.load(stemSources());
  assert.deepEqual(
    spy.calls.map((c) => c.name),
    PLAYABLE_STEMS.filter((n) => failing.includes(n)),
  );
  assert.ok(Object.values(availability(engine)).every((a) => a === 'ready'));
  assert.equal(engine.getSnapshot().degraded, null);
  engine.dispose();
});

test('mixed, fallback fails: the natively decoded stems still play, the others are encode_failed', async () => {
  const ctx = new FakeCtx({ failing: ['bass'] });
  const spy = spyFallback({ fail: true });
  const engine = engineWith(ctx, spy.fn);
  await engine.load(stemSources());
  assert.deepEqual(spy.calls.map((c) => c.name), ['bass']);
  const a = availability(engine);
  assert.equal(a.bass, 'encode_failed');
  assert.equal(engine.getSnapshot().error, null);
  assert.equal(Object.values(a).filter((x) => x === 'ready').length, PLAYABLE_STEMS.length - 1);
  engine.dispose();
});

test('a native decode that resolves EMPTY is also retried through the fallback', async () => {
  const ctx = new FakeCtx({ empty: ['guitar'] });
  const spy = spyFallback();
  const engine = engineWith(ctx, spy.fn);
  await engine.load(stemSources());
  assert.deepEqual(spy.calls.map((c) => c.name), ['guitar']);
  assert.equal(availability(engine).guitar, 'ready');
  engine.dispose();
});

test('no fallback configured: behaviour is unchanged (every stem encode_failed -> PLAY_DECODE_FAILED)', async () => {
  const ctx = new FakeCtx({ failing: PLAYABLE_STEMS });
  const engine = engineWith(ctx, null);
  await engine.load(stemSources());
  assert.equal(engine.getSnapshot().error?.code, ENGINE_ERROR.DECODE_FAILED);
  engine.dispose();
});

// ─── createOpusFallback: lazy, shared, retryable load ───────────────────────

test('createOpusFallback loads the decode path lazily, once, and retries a failed load', async () => {
  let loads = 0;
  let failNext = true;
  const decoded = [];
  const fb = createOpusFallback(async () => {
    loads++;
    if (failNext) {
      failNext = false;
      throw new Error('chunk load failed');
    }
    return async (bytes, ctx) => {
      const b = makeBuffer(1, 10, ctx.sampleRate);
      decoded.push({ bytes, b });
      return b;
    };
  });
  assert.equal(loads, 0, 'creating the fallback imports nothing');
  const ctx = new FakeCtx();
  await assert.rejects(fb(monoOpusBytes(), ctx), /chunk load failed/);
  const bytes = monoOpusBytes();
  const a = await fb(bytes, ctx);
  const b = await fb(monoOpusBytes(), ctx);
  assert.equal(loads, 2, 'one failed load, then one shared successful load');
  assert.ok(a === decoded[0].b && b === decoded[1].b, 'the loaded decode result is returned as-is');
  assert.ok(decoded[0].bytes === bytes);
});

test('the real loader resolves the WASM decode path (dynamic import works under Node)', async () => {
  const { loadWasmOpusDecode } = await import('../src/lib/play/opus-fallback.ts');
  const decode = await loadWasmOpusDecode();
  const buf = await decode(monoOpusBytes(), new FakeCtx());
  assert.equal(buf.numberOfChannels, 1);
  assert.ok(buf.length > 0);
});

// ─── decodeOggOpusMono: PCM -> AudioBuffer ──────────────────────────────────

function fakeDecoder({ channels, value = (c) => (c + 1) * 0.5, errorsPerBatch = 0, rec = {} }) {
  return (opts) => {
    rec.opts = opts;
    rec.freed = 0;
    return {
      ready: Promise.resolve(),
      decodeFrames: (frames) => {
        const n = frames.length * (opts.sampleRate / 50); // 20 ms packets
        return {
          channelData: Array.from({ length: channels }, (_, c) => new Float32Array(n).fill(value(c))),
          samplesDecoded: n,
          sampleRate: opts.sampleRate,
          errors: Array.from({ length: Math.min(errorsPerBatch, frames.length) }, () => ({})),
        };
      },
      free() {
        rec.freed++;
      },
    };
  };
}

test('stereo PCM is averaged to ONE channel at the context rate, trimmed to the granule length', async () => {
  const demux = demuxOggOpus(new Uint8Array(monoOpusBytes()));
  const rec = {};
  const buf = await decodeOggOpusMono(monoOpusBytes(), new FakeCtx({ sampleRate: 48000 }), fakeDecoder({ channels: 2, rec }));
  assert.equal(buf.numberOfChannels, 1);
  assert.equal(buf.sampleRate, 48000);
  assert.equal(buf.length, Math.round(demux.durationSec * 48000));
  const d = buf.getChannelData(0);
  assert.ok(Math.abs(d[0] - 0.75) < 1e-6 && Math.abs(d[d.length - 1] - 0.75) < 1e-6, `mono = mean of 0.5 and 1.0, got ${d[0]}`);
  assert.deepEqual(rec.opts, { channels: demux.head.channels, preSkip: demux.head.preSkip, sampleRate: 48000 });
  assert.equal(rec.freed, 1);
});

test('decode rate follows the context: 24 kHz light path decodes at 24 kHz, 44.1 kHz gets 48 kHz', async () => {
  assert.equal(fallbackRate(48000), 48000);
  assert.equal(fallbackRate(24000), 24000);
  assert.equal(fallbackRate(44100), 48000);
  const demux = demuxOggOpus(new Uint8Array(monoOpusBytes()));
  const rec = {};
  const light = await decodeOggOpusMono(monoOpusBytes(), new FakeCtx({ sampleRate: 24000 }), fakeDecoder({ channels: 1, rec }));
  assert.equal(light.sampleRate, 24000);
  // pre-skip is 48 kHz samples in the header; the decoder trims output samples.
  assert.deepEqual(rec.opts, { channels: demux.head.channels, preSkip: Math.round(demux.head.preSkip / 2), sampleRate: 24000 });
  assert.equal(light.length, Math.round(demux.durationSec * 24000));
  const odd = await decodeOggOpusMono(monoOpusBytes(), new FakeCtx({ sampleRate: 44100 }), fakeDecoder({ channels: 1 }));
  assert.equal(odd.sampleRate, 48000);
});

test('a stream that is mostly decoder errors is refused, and the decoder is still freed', async () => {
  const rec = {};
  await assert.rejects(
    decodeOggOpusMono(monoOpusBytes(), new FakeCtx(), fakeDecoder({ channels: 1, errorsPerBatch: 1e9, rec })),
    /Opus decoder failed/,
  );
  assert.equal(rec.freed, 1);
});

test('a decoder that never becomes ready rejects (and is freed)', async () => {
  let freed = 0;
  const bad = () => ({
    ready: Promise.reject(new Error('CompileError')),
    decodeFrames: () => assert.fail('must not decode'),
    free: () => {
      freed++;
    },
  });
  await assert.rejects(decodeOggOpusMono(monoOpusBytes(), new FakeCtx(), bad), /CompileError/);
  assert.equal(freed, 1);
});

test('non-Ogg bytes are refused by the demuxer before any decoder is built', async () => {
  let built = 0;
  await assert.rejects(
    decodeOggOpusMono(new TextEncoder().encode('not an ogg file at all, just text....').buffer, new FakeCtx(), () => {
      built++;
      throw new Error('unreachable');
    }),
  );
  assert.equal(built, 0);
});

// ─── the REAL WASM decoder in Node, on the repo fixture ─────────────────────

test('real opus-decoder (WASM) decodes mono.opus to a sane, non-silent mono buffer', async () => {
  const demux = demuxOggOpus(new Uint8Array(monoOpusBytes()));
  const factory = wasmOpusDecoderFactory;
  for (const rate of [48000, 24000]) {
    const buf = await decodeOggOpusMono(monoOpusBytes(), new FakeCtx({ sampleRate: rate }), factory);
    assert.equal(buf.numberOfChannels, 1);
    assert.equal(buf.sampleRate, rate);
    assert.equal(buf.length, Math.round(demux.durationSec * rate));
    assert.ok(Math.abs(buf.duration - 1.234) < 0.005, `fixture is 1.234 s, got ${buf.duration}`);
    const d = buf.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
    assert.ok(peak > 0.01 && peak <= 1.5, `peak ${peak} is not audio`);
  }
});

// ─── bundle gate: the decoder is reachable ONLY through the dynamic import ──

test('the decoder is never imported statically from app code', () => {
  const root = join(HERE, '../src');
  const staticHits = [];
  const dynamicHits = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(t|j)sx?$/.test(e.name)) {
        const src = readFileSync(p, 'utf8');
        const rel = p.slice(root.length);
        for (const m of src.matchAll(/(?:from\s+|import\s+)['"]([^'"]*(?:opus-decoder|opus-fallback-decode(?:\.ts)?))['"]/g)) {
          staticHits.push(`${rel} -> ${m[1]}`);
        }
        for (const m of src.matchAll(/import\(\s*['"]([^'"]*(?:opus-decoder|opus-fallback-decode(?:\.ts)?))['"]\s*\)/g)) {
          dynamicHits.push(`${rel} -> ${m[1]}`);
        }
      }
    }
  };
  walk(root);
  // The lazy module itself is the only static importer of opus-decoder, and
  // nothing imports the lazy module except the one dynamic import.
  assert.deepEqual(staticHits, ['/lib/play/opus-fallback-decode.ts -> opus-decoder']);
  assert.deepEqual(dynamicHits, ['/lib/play/opus-fallback.ts -> ./opus-fallback-decode.ts']);
  // And the initial-bundle half does not pull the demuxer in either.
  assert.doesNotMatch(readFileSync(join(root, 'lib/play/opus-fallback.ts'), 'utf8'), /from\s+['"]\.\/ogg-opus/);
});

// ─── PR #544 R1: OpusHead output gain and the packet-error boundary ─────────

/** mono.opus with the OpusHead output gain (int16 LE, 1/256 dB) set to `db`. */
function withOutputGain(db) {
  const bytes = new Uint8Array(monoOpusBytes());
  const at = Buffer.from(bytes).indexOf('OpusHead');
  assert.ok(at >= 0, 'fixture has an OpusHead');
  new DataView(bytes.buffer).setInt16(at + 16, Math.round(db * 256), true);
  assert.equal(demuxOggOpus(bytes).head.outputGainDb, db, 'demuxer reads the patched gain');
  return bytes.buffer;
}

test('OpusHead output gain scales the amplitude by 10^(dB/20) against the 0 dB decode', async () => {
  const decode = (bytes) =>
    decodeOggOpusMono(bytes, new FakeCtx(), fakeDecoder({ channels: 2, value: () => 0.4 }));
  const ref = (await decode(withOutputGain(0))).getChannelData(0)[100];
  assert.ok(Math.abs(ref - 0.4) < 1e-6, `0 dB is unity, got ${ref}`);
  for (const db of [6, -6]) {
    const got = (await decode(withOutputGain(db))).getChannelData(0)[100];
    const want = ref * Math.pow(10, db / 20); // +6 dB -> x1.995, -6 dB -> x0.501
    assert.ok(Math.abs(got / ref - want / ref) < 1e-5, `${db} dB: ratio ${got / ref}, want ${want / ref}`);
  }
});

test('packet errors: exactly half is tolerated, one more than half is refused', async () => {
  // Truncated at a page boundary (the demuxer keeps whole pages): 50 packets,
  // so "half" is an integer and the `>` vs `>=` boundary is observable.
  const cut = () => {
    const b = new Uint8Array(monoOpusBytes()).slice(0, 9050);
    assert.equal(demuxOggOpus(b).packets.length, 50, 'fixture cut yields 50 packets');
    return b.buffer;
  };
  const half = await decodeOggOpusMono(cut(), new FakeCtx(), fakeDecoder({ channels: 1, errorsPerBatch: 25 }));
  assert.ok(half.length > 0, '25 errors in 50 packets is still audio');
  await assert.rejects(
    decodeOggOpusMono(cut(), new FakeCtx(), fakeDecoder({ channels: 1, errorsPerBatch: 26 })),
    /Opus decoder failed on 26 of 50 packets/,
  );
});

// ─── PR #544 R2: batch boundaries ───────────────────────────────────────────

test('real WASM decode in batches of 8 is sample-identical to one batch (no packet lost at a boundary)', async () => {
  const demux = demuxOggOpus(new Uint8Array(monoOpusBytes()));
  assert.ok(demux.packets.length > 8 * 2 && demux.packets.length % 8 !== 0, 'fixture crosses several batches and ends mid-batch');
  const one = await decodeOggOpusMono(monoOpusBytes(), new FakeCtx(), wasmOpusDecoderFactory, demux.packets.length);
  const eight = await decodeOggOpusMono(monoOpusBytes(), new FakeCtx(), wasmOpusDecoderFactory, 8);
  assert.equal(eight.length, one.length);
  const a = one.getChannelData(0);
  const b = eight.getChannelData(0);
  let firstDiff = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      firstDiff = i;
      break;
    }
  }
  assert.equal(firstDiff, -1, `batched decode diverges at sample ${firstDiff}`);
});
