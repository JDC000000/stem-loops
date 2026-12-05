// T1a: jw1's in-page probe (AUDIO_PROBE) and snapshot (SNAPSHOT), run against fake browser
// globals, so the numbers the judge sees are proved to be the real objects' numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.JOURNEY_BASE_URL ??= 'http://127.0.0.1:3104';
const { AUDIO_PROBE, SNAPSHOT } = await import('../journeys/jw1-player-ios.mjs');

function fakeBrowser() {
  class EventTargetish {
    constructor() { this.l = {}; }
    addEventListener(t, f) { (this.l[t] ??= []).push(f); }
    fire(t) { for (const f of this.l[t] ?? []) f(); }
  }
  class MediaStream {
    constructor() { this.tracks = [{ kind: 'audio', enabled: true, readyState: 'live' }]; }
    getAudioTracks() { return this.tracks; }
  }
  // `level` is what output 0 carries; `outLevels[i]` overrides output i (a splitter). connect()
  // records (target, output, input) and returns a token, not its target, so a wrapper must pass
  // the real return value through.
  class AudioNode extends EventTargetish {
    constructor(ctx) { super(); this.context = ctx; this.out = []; this.conns = []; this.level = 0; }
    connect(t, output = 0, input = 0) {
      this.out.push(t);
      this.conns.push({ t, output, input });
      if (t instanceof AnalyserNode) t.srcs.push({ node: this, output });
      this.lastRet = { connectedTo: t };
      return this.lastRet;
    }
    disconnect(t) { this.out = t ? this.out.filter((x) => x !== t) : []; }
    levelOf(output) { return this.outLevels ? this.outLevels[output] ?? 0 : output === 0 ? this.level : 0; }
  }
  // A fake analyser: its window is silence except ONE sample (at ctx.peakAt: 'last' by default,
  // or 'first' / 'mid'), which is −(sum of the levels on the outputs wired into it) — so a reader
  // must scan the whole window and take |x|.
  class AnalyserNode extends AudioNode {
    constructor(ctx) { super(ctx); this.fftSize = 2048; this.srcs = []; this.reads = 0; }
    getFloatTimeDomainData(buf) {
      assert.equal(buf.length, this.fftSize, 'the buffer is the analyser window');
      this.reads += 1;
      buf.fill(0);
      const at = { first: 0, mid: buf.length >> 1, last: buf.length - 1 }[this.context.peakAt ?? 'last'];
      buf[at] = -this.srcs.filter((s) => s.node.out.includes(this)).reduce((a, s) => a + s.node.levelOf(s.output), 0);
    }
  }
  class MediaStreamAudioDestinationNode extends AudioNode {
    constructor(ctx) { super(ctx); this.stream = new MediaStream(); }
  }
  class AudioBufferSourceNode extends AudioNode {
    start() { this.startedReal = (this.startedReal ?? 0) + 1; }
  }
  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 24000; this.destination = new AudioNode(this); }
    createGain() { return new AudioNode(this); }
    createBufferSource() { return new AudioBufferSourceNode(this); }
    createMediaStreamDestination() { return new MediaStreamAudioDestinationNode(this); }
    createAnalyser() { const a = new AnalyserNode(this); (this.analysers ??= []).push(a); return a; }
  }
  const els = {};
  const document = {
    createElement(tag) { return { tag, srcObject: null, paused: true, currentTime: 0, muted: false, volume: 1 }; },
    querySelector(sel) { return els[sel] ?? null; },
  };
  const window = { AudioContext, AudioBufferSourceNode, AudioNode, AnalyserNode, MediaStreamAudioDestinationNode, MediaStream };
  return { window, document, els };
}

function install() {
  const f = fakeBrowser();
  globalThis.window = f.window;
  globalThis.document = f.document;
  AUDIO_PROBE();
  const attr = (v) => ({ getAttribute: () => v });
  f.els['[data-testid="transport-play"]'] = attr('Pause');
  f.els['[data-testid="transport-seek"]'] = { value: '12.5', max: '40' };
  f.els['[data-testid="transport-time"]'] = { textContent: ' 0:12 \n -0:27 ' };
  return f;
}

test('SNAPSHOT reads the newest AudioContext, live/started voices, transport and seek bar', () => {
  const f = install();
  const old = new window.AudioContext();
  const ctx = new window.AudioContext();
  assert.ok(ctx instanceof f.window.AudioContext);
  old.currentTime = 99;
  ctx.currentTime = 7.25;
  ctx.state = 'suspended';
  const a = ctx.createBufferSource();
  const b = ctx.createBufferSource();
  a.start(0, 1);
  b.start(0, 1);
  assert.equal(a.startedReal, 1, 'the real start() still runs');
  a.fire('ended');
  a.fire('ended'); // a second ended event is not counted twice
  const s = SNAPSHOT();
  assert.equal(s.ctxCount, 2);
  assert.equal(s.ctxTime, 7.25);
  assert.equal(s.ctxState, 'suspended');
  assert.equal(s.started, 2);
  assert.equal(s.active, 1);
  assert.equal(s.label, 'Pause');
  assert.equal(s.pos, 12.5);
  assert.equal(s.dur, 40);
  assert.equal(s.time, '0:12 -0:27');
  assert.equal(typeof s.at, 'number');
});

test('SNAPSHOT: route "element" when the mix feeds a MediaStream <audio>; its paused/currentTime are read', () => {
  install();
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  const dest = ctx.createMediaStreamDestination();
  bus.connect(dest);
  const el = document.createElement('audio');
  document.createElement('div');
  el.srcObject = dest.stream;
  el.paused = false;
  el.currentTime = 3.5;
  const s = SNAPSHOT();
  assert.equal(s.route, 'element');
  assert.equal(s.elSrc, true);
  assert.equal(s.elPaused, false);
  assert.equal(s.elTime, 3.5);
  assert.equal(s.elCount, 1, 'only <audio> elements are tracked');
});

test('SNAPSHOT: the silent fallback (bus re-pointed at ctx.destination) reads as route "destination"', () => {
  install();
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  const dest = ctx.createMediaStreamDestination();
  bus.connect(dest);
  const el = document.createElement('audio');
  el.srcObject = dest.stream;
  bus.disconnect();
  bus.connect(ctx.destination);
  assert.equal(SNAPSHOT().route, 'destination');
});

test('SNAPSHOT: no element / no stream → elSrc false, elPaused null; links of an older context do not count', () => {
  install();
  const old = new window.AudioContext();
  old.createGain().connect(old.createMediaStreamDestination());
  new window.AudioContext();
  const s = SNAPSHOT();
  assert.equal(s.route, 'none');
  assert.equal(s.elSrc, false);
  assert.equal(s.elPaused, null);
  assert.ok(Number.isNaN(s.elTime));
  const el = document.createElement('AUDIO');
  el.srcObject = { notAStream: true };
  assert.equal(SNAPSHOT().elSrc, false, 'srcObject that is not a MediaStream is not the phone route');
});

test('SNAPSHOT: a disconnect(target) only drops that one link', () => {
  install();
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  const dest = ctx.createMediaStreamDestination();
  bus.connect(dest);
  bus.connect(ctx.destination);
  bus.disconnect(ctx.destination);
  assert.equal(SNAPSHOT().route, 'element');
});

test('SNAPSHOT without the probe installed reports nothing usable (never a vacuous pass)', () => {
  const f = fakeBrowser();
  globalThis.window = f.window;
  globalThis.document = f.document;
  const s = SNAPSHOT();
  assert.equal(s.ctxState, null);
  assert.ok(Number.isNaN(s.ctxTime));
  assert.ok(Number.isNaN(s.active));
  assert.equal(s.route, 'none');
});

test('SNAPSHOT: a mix wired to BOTH the stream and ctx.destination reads "destination" (it bypasses the <audio>)', () => {
  install();
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  bus.connect(ctx.createMediaStreamDestination());
  bus.connect(ctx.destination);
  assert.equal(SNAPSHOT().route, 'destination');
});

test('SNAPSHOT (R2 G): an <audio> on a second, unfed MediaStream is not the phone route', () => {
  install();
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  bus.connect(ctx.createMediaStreamDestination());
  const el = document.createElement('audio');
  el.srcObject = ctx.createMediaStreamDestination().stream; // nothing feeds this one
  el.paused = false;
  el.currentTime = 4;
  const s = SNAPSHOT();
  assert.equal(s.route, 'element', 'the mix still feeds a stream');
  assert.equal(s.elSrc, false);
  assert.equal(s.elPaused, null);
  assert.ok(Number.isNaN(s.elTime));
});

test('SNAPSHOT: of two elements on the fed stream, the NEWEST is read, and its paused flag is read as is', () => {
  install();
  const ctx = new window.AudioContext();
  const dest = ctx.createMediaStreamDestination();
  ctx.createGain().connect(dest);
  const first = document.createElement('audio');
  first.srcObject = dest.stream;
  first.paused = false;
  first.currentTime = 9;
  const newest = document.createElement('audio');
  newest.srcObject = dest.stream;
  newest.paused = true;
  newest.currentTime = 2;
  const s = SNAPSHOT();
  assert.equal(s.elSrc, true);
  assert.equal(s.elPaused, true);
  assert.equal(s.elTime, 2);
  newest.paused = false;
  assert.equal(SNAPSHOT().elPaused, false);
});

test("SNAPSHOT after a #562 rebuild: the old context's element and links are ignored", () => {
  install();
  const old = new window.AudioContext();
  const oldDest = old.createMediaStreamDestination();
  old.createGain().connect(oldDest);
  const oldEl = document.createElement('audio');
  oldEl.srcObject = oldDest.stream;
  oldEl.paused = false;
  const ctx = new window.AudioContext();
  const s = SNAPSHOT();
  assert.equal(s.route, 'none');
  assert.equal(s.elSrc, false);
  const dest = ctx.createMediaStreamDestination();
  ctx.createGain().connect(dest);
  const el = document.createElement('audio');
  el.srcObject = dest.stream;
  el.paused = false;
  el.currentTime = 1.25;
  const t = SNAPSHOT();
  assert.equal(t.route, 'element');
  assert.equal(t.elTime, 1.25);
});

test('SNAPSHOT.at is the page clock (Date.now) at the time of the snapshot', () => {
  install();
  const before = Date.now();
  const s = SNAPSHOT();
  assert.ok(s.at >= before && s.at <= Date.now(), String(s.at));
});

// ─── #589: audible — element mute/volume, the stream's track, and the feeder's signal level ──

/** The app's phone route: bus → MediaStreamDestination → <audio>.srcObject. */
function phoneRoute(level = 0.4) {
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  bus.level = level;
  const dest = ctx.createMediaStreamDestination();
  const ret = bus.connect(dest);
  const el = document.createElement('audio');
  el.srcObject = dest.stream;
  el.paused = false;
  return { ctx, bus, dest, el, ret };
}

test('#589 SNAPSHOT: reads the element\'s muted/volume, the track, and the peak on the node feeding its stream', () => {
  install();
  const { ctx, bus, dest, el, ret } = phoneRoute(0.4);
  assert.equal(ret?.connectedTo, dest, "the real connect still runs and ITS return value (the fake's token) is passed through");
  assert.notEqual(ret, dest);
  assert.equal(ctx.analysers.length, 1, 'one tap for the one stream link');
  const tap = ctx.analysers[0];
  assert.equal(tap.fftSize, 16384, 'the 0.68 s window at 24 kHz');
  assert.deepEqual(bus.out, [dest, tap], 'the tap hangs off the bus that feeds the stream');
  let s = SNAPSHOT();
  assert.equal(s.route, 'element', 'the tap is not a route link');
  assert.equal(s.elMuted, false);
  assert.equal(s.elVolume, 1);
  assert.equal(s.trackOn, true);
  assert.ok(Math.abs(s.peak - 0.4) < 1e-6, `|negative last sample| is the peak: ${s.peak}`);
  assert.equal(tap.reads, 1);
  assert.equal(s.tapSec, 16384 / 24000, 'the window in seconds of the context clock');
  el.muted = true;
  el.volume = 0.25;
  s = SNAPSHOT();
  assert.equal(s.elMuted, true);
  assert.equal(s.elVolume, 0.25);
  bus.level = 0; // bus gain 0
  assert.equal(SNAPSHOT().peak, 0);
});

test('#589: only a link INTO a MediaStream destination gets a tap (speakers and plain nodes do not)', () => {
  install();
  const ctx = new window.AudioContext();
  const g = ctx.createGain();
  g.connect(ctx.destination);
  g.connect(ctx.createGain());
  assert.equal(ctx.analysers?.length ?? 0, 0);
  g.connect(ctx.createMediaStreamDestination());
  assert.equal(ctx.analysers.length, 1);
});

test('#589 SNAPSHOT: trackOn needs an audio track that is BOTH enabled and live', () => {
  install();
  const { dest } = phoneRoute();
  const [k] = dest.stream.tracks;
  k.enabled = false;
  assert.equal(SNAPSHOT().trackOn, false, 'disabled');
  k.enabled = true;
  k.readyState = 'ended';
  assert.equal(SNAPSHOT().trackOn, false, 'stopped');
  k.readyState = 'live';
  k.enabled = 'yes';
  assert.equal(SNAPSHOT().trackOn, false, 'only enabled === true');
  k.enabled = true;
  dest.stream.tracks.push({ kind: 'audio', enabled: false, readyState: 'live' });
  assert.equal(SNAPSHOT().trackOn, true, 'one audible track is enough');
  dest.stream.tracks.length = 0;
  assert.equal(SNAPSHOT().trackOn, false, 'no audio track');
});

test('#589 SNAPSHOT: no matched element → elMuted null, elVolume NaN, trackOn null, peak NaN', () => {
  install();
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  bus.level = 0.9;
  bus.connect(ctx.createMediaStreamDestination()); // fed, but no element plays it
  const s = SNAPSHOT();
  assert.equal(s.elMuted, null);
  assert.ok(Number.isNaN(s.elVolume));
  assert.equal(s.trackOn, null);
  assert.ok(Number.isNaN(s.peak), 'a tap with no element to tie it to is never read');
});

test('#589 SNAPSHOT: the peak is read ONLY from the node feeding the element\'s stream', () => {
  install();
  const { ctx } = phoneRoute(0); // the element's stream: silent bus
  const loud = ctx.createGain(); // a loud node on a second stream that no element plays
  loud.level = 0.9;
  loud.connect(ctx.createMediaStreamDestination());
  const s = SNAPSHOT();
  assert.equal(s.route, 'element');
  assert.equal(s.elSrc, true);
  assert.equal(s.peak, 0, 'the loud second stream is not read');
});

test('#589 SNAPSHOT: the feeder of an OLDER context is never read after a rebuild', () => {
  install();
  const old = phoneRoute(0.9);
  old.el.srcObject = old.dest.stream;
  const ctx = new window.AudioContext();
  const bus = ctx.createGain();
  bus.level = 0;
  // an element of the new context that (wrongly) plays the OLD stream: not the new mix's stream
  const el = document.createElement('audio');
  el.srcObject = old.dest.stream;
  bus.connect(ctx.createMediaStreamDestination());
  const s = SNAPSHOT();
  assert.equal(s.elSrc, false);
  assert.ok(Number.isNaN(s.peak));
});

test('#589 SNAPSHOT: two nodes feeding the same stream → the larger peak; a dropped link is not read', () => {
  install();
  const { ctx, bus, dest } = phoneRoute(0.5);
  const b2 = ctx.createGain();
  b2.level = 0.2;
  b2.connect(dest);
  assert.ok(Math.abs(SNAPSHOT().peak - 0.5) < 1e-6, 'the larger, not the last');
  b2.level = 0.7;
  bus.disconnect(dest); // that link goes; its tap stays wired but must not be read
  bus.level = 0.9;
  assert.ok(Math.abs(SNAPSHOT().peak - 0.7) < 1e-6);
  b2.disconnect();
  assert.ok(Number.isNaN(SNAPSHOT().peak), 'nothing feeds the stream any more');
});

test('#589 vacuity: no createAnalyser, a throwing one, or a tap that cannot read → peak NaN, route still tracked', () => {
  for (const breakIt of [
    (C) => { delete C.prototype.createAnalyser; },
    (C) => { C.prototype.createAnalyser = () => { throw new Error('no analyser'); }; },
    (C) => { const orig = C.prototype.createAnalyser; C.prototype.createAnalyser = function () { const a = orig.call(this); a.getFloatTimeDomainData = undefined; return a; }; },
  ]) {
    const f = install();
    breakIt(Object.getPrototypeOf(f.window.AudioContext)); // the real (fake) class under the probe's subclass
    const { el } = phoneRoute(0.8);
    const s = SNAPSHOT();
    assert.equal(s.route, 'element');
    assert.equal(s.elSrc, true);
    assert.equal(s.elPaused, el.paused);
    assert.ok(Number.isNaN(s.peak), String(s.peak));
  }
});

test('#589: a tap whose fftSize cannot be set keeps its default window and is still read', () => {
  const f = install();
  const Base = Object.getPrototypeOf(f.window.AudioContext);
  const orig = Base.prototype.createAnalyser;
  Base.prototype.createAnalyser = function () {
    const a = orig.call(this);
    Object.defineProperty(a, 'fftSize', { get: () => 2048, set: () => { throw new Error('IndexSizeError'); } });
    return a;
  };
  phoneRoute(0.3);
  const s = SNAPSHOT();
  assert.ok(Math.abs(s.peak - 0.3) < 1e-6);
  assert.equal(s.tapSec, 2048 / 24000, 'tapSec is the window actually used');
});

test('#589: without the probe the audible fields are empty (never a vacuous pass)', () => {
  const f = fakeBrowser();
  globalThis.window = f.window;
  globalThis.document = f.document;
  const s = SNAPSHOT();
  assert.equal(s.elMuted, null);
  assert.equal(s.trackOn, null);
  assert.ok(Number.isNaN(s.peak));
  assert.ok(Number.isNaN(s.elVolume));
});

// ─── #592 R1: output index, whole window, every feeder, the element's own track ─────────────

test('#592 M: the tap reads the SAME output the link uses (a splitter whose output 1 is silent fails)', () => {
  install();
  const ctx = new window.AudioContext();
  const sp = ctx.createGain(); // stands for a ChannelSplitter
  sp.outLevels = [0.9, 0];
  const dest = ctx.createMediaStreamDestination();
  sp.connect(dest, 1, 0);
  assert.deepEqual(sp.conns[0], { t: dest, output: 1, input: 0 }, 'output and input reach the real connect');
  const tap = ctx.analysers[0];
  assert.deepEqual(sp.conns[1], { t: tap, output: 1, input: 0 }, 'the tap is on output 1');
  const el = document.createElement('audio');
  el.srcObject = dest.stream;
  assert.equal(SNAPSHOT().peak, 0, 'output 0 is loud but feeds nothing');
  sp.outLevels = [0, 0.6];
  assert.ok(Math.abs(SNAPSHOT().peak - 0.6) < 1e-6);
});

test('#592: connect(dest) with no index keeps the defaults (output 0) for the link and the tap', () => {
  install();
  const { bus } = phoneRoute(0.4);
  assert.deepEqual(bus.conns.map((c) => c.output), [0, 0]);
  assert.ok(Math.abs(SNAPSHOT().peak - 0.4) < 1e-6);
});

test('#592: the peak is found anywhere in the window — first sample, middle, last', () => {
  for (const at of ['first', 'mid', 'last']) {
    install();
    const { ctx } = phoneRoute(0.45);
    ctx.peakAt = at;
    assert.ok(Math.abs(SNAPSHOT().peak - 0.45) < 1e-6, at);
  }
});

test('#592: of several feeders of the element\'s stream, the LOUDEST is read whatever the order', () => {
  install();
  const { ctx, dest } = phoneRoute(0.1); // first feeder: quiet
  const b2 = ctx.createGain();
  b2.level = 0.8; // second feeder: loud
  b2.connect(dest);
  const b3 = ctx.createGain();
  b3.level = 0.3; // third, in between
  b3.connect(dest);
  assert.ok(Math.abs(SNAPSHOT().peak - 0.8) < 1e-6);
});

test("#592: trackOn is read from the ELEMENT's own stream, not another fed stream", () => {
  install();
  const ctx = new window.AudioContext();
  const other = ctx.createMediaStreamDestination(); // fed first, no element plays it
  ctx.createGain().connect(other);
  const mine = ctx.createMediaStreamDestination();
  const bus = ctx.createGain();
  bus.level = 0.5;
  bus.connect(mine);
  const el = document.createElement('audio');
  el.srcObject = mine.stream;
  mine.stream.tracks[0].enabled = false; // the element's track off, the other stream's on
  assert.equal(SNAPSHOT().trackOn, false);
  mine.stream.tracks[0].enabled = true;
  other.stream.tracks[0].enabled = false; // and the reverse
  assert.equal(SNAPSHOT().trackOn, true);
});

test('#592: one audible track is enough even when it is not the first', () => {
  install();
  const { dest } = phoneRoute();
  dest.stream.tracks[0].enabled = false;
  dest.stream.tracks.push({ kind: 'audio', enabled: true, readyState: 'live' });
  assert.equal(SNAPSHOT().trackOn, true);
});

test('#592: tapSec is NaN without a readable tap, and the widest window of several feeders', () => {
  install();
  const ctx = new window.AudioContext();
  ctx.createGain().connect(ctx.createMediaStreamDestination());
  assert.ok(Number.isNaN(SNAPSHOT().tapSec), 'no element');
  const f = install();
  const Base = Object.getPrototypeOf(f.window.AudioContext);
  const orig = Base.prototype.createAnalyser;
  let n = 0;
  Base.prototype.createAnalyser = function () {
    const a = orig.call(this);
    if (n++ === 0) Object.defineProperty(a, 'fftSize', { get: () => 32768, set: () => {} }); // FIRST tap: wider
    return a;
  };
  const { ctx: c2, dest } = phoneRoute(0.2);
  const b2 = c2.createGain();
  b2.level = 0.2;
  b2.connect(dest);
  assert.equal(SNAPSHOT().tapSec, 32768 / 24000, 'the wider window wins, not the last one read');
});

// ─── #592 R2: sample rates, the element's own stream whatever the feed order, input index ───

test('#592 R2: tapSec uses the context\'s own sampleRate (48 kHz, 44.1 kHz, 8 kHz), never an assumed 24 kHz', () => {
  for (const rate of [48000, 44100, 8000]) {
    install();
    const { ctx } = phoneRoute(0.4);
    ctx.sampleRate = rate;
    assert.equal(SNAPSHOT().tapSec, 16384 / rate, `${rate} Hz`);
  }
});

test('#592 R2: of two feeders with different windows, the widest wins when it is read SECOND too', () => {
  const f = install();
  const Base = Object.getPrototypeOf(f.window.AudioContext);
  const orig = Base.prototype.createAnalyser;
  let n = 0;
  Base.prototype.createAnalyser = function () {
    const a = orig.call(this);
    if (n++ === 1) Object.defineProperty(a, 'fftSize', { get: () => 32768, set: () => {} }); // SECOND tap: wider
    return a;
  };
  const { ctx, dest } = phoneRoute(0.2);
  const b2 = ctx.createGain();
  b2.level = 0.2;
  b2.connect(dest);
  assert.equal(SNAPSHOT().tapSec, 32768 / 24000);
});

test("#592 R2: trackOn is the element's own stream when it was fed FIRST and another stream LAST", () => {
  install();
  const ctx = new window.AudioContext();
  const mine = ctx.createMediaStreamDestination();
  const bus = ctx.createGain();
  bus.level = 0.5;
  bus.connect(mine); // the element's stream, fed first
  const other = ctx.createMediaStreamDestination();
  ctx.createGain().connect(other); // fed last, no element plays it
  const el = document.createElement('audio');
  el.srcObject = mine.stream;
  mine.stream.tracks[0].enabled = false; // only the OTHER stream is live
  assert.equal(SNAPSHOT().trackOn, false);
  mine.stream.tracks[0].enabled = true;
  other.stream.tracks[0].readyState = 'ended'; // and the reverse
  assert.equal(SNAPSHOT().trackOn, true);
});

test('#592 R2: the real connect gets the output AND input index of every call', () => {
  install();
  const ctx = new window.AudioContext();
  const g = ctx.createGain();
  const merger = ctx.createGain(); // stands for a ChannelMerger
  g.connect(merger, 1, 1);
  assert.deepEqual(g.conns[0], { t: merger, output: 1, input: 1 });
  const dest = ctx.createMediaStreamDestination();
  g.connect(dest, 1, 0);
  assert.deepEqual(g.conns[1], { t: dest, output: 1, input: 0 });
});

test('jw1 seeds its demo song through chromium whatever the engine under test (#789)', async () => {
  const { SEED_ENGINE, seedContext } = await import('../journeys/jw1-player-ios.mjs');
  assert.equal(SEED_ENGINE, 'chromium');
  const seen = [];
  const r = await seedContext({ user: { id: 'u' } }, async (o) => { seen.push(o); return 'ctx'; });
  assert.equal(r, 'ctx');
  assert.deepEqual(seen, [{ user: { id: 'u' }, engine: 'chromium' }]);
  await seedContext(undefined, async (o) => { seen.push(o); });
  assert.deepEqual(seen[1], { engine: 'chromium' });
});

test('jw1 setup wires makeDemo to seedContext, and getBrowser caches per requested engine (#789)', async () => {
  const { readFileSync } = await import('node:fs');
  const jw1 = readFileSync(new URL('../journeys/jw1-player-ios.mjs', import.meta.url), 'utf8');
  assert.match(jw1, /return makeDemo\(j, \{ newContext: seedContext \}\);/);
  const lib = readFileSync(new URL('../journeys/lib.mjs', import.meta.url), 'utf8');
  assert.match(lib, /if \(!browsers\.has\(engine\)\) \{\n\s+browsers\.set\(engine, await BROWSER_TYPES\[engine\]/);
  assert.match(lib, /return browsers\.get\(engine\);/);
});
