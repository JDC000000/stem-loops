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
  class MediaStream {}
  class AudioNode extends EventTargetish {
    constructor(ctx) { super(); this.context = ctx; this.out = []; }
    connect(t) { this.out.push(t); return t; }
    disconnect(t) { this.out = t ? this.out.filter((x) => x !== t) : []; }
  }
  class MediaStreamAudioDestinationNode extends AudioNode {
    constructor(ctx) { super(ctx); this.stream = new MediaStream(); }
  }
  class AudioBufferSourceNode extends AudioNode {
    start() { this.startedReal = (this.startedReal ?? 0) + 1; }
  }
  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = new AudioNode(this); }
    createGain() { return new AudioNode(this); }
    createBufferSource() { return new AudioBufferSourceNode(this); }
    createMediaStreamDestination() { return new MediaStreamAudioDestinationNode(this); }
  }
  const els = {};
  const document = {
    createElement(tag) { return { tag, srcObject: null, paused: true, currentTime: 0 }; },
    querySelector(sel) { return els[sel] ?? null; },
  };
  const window = { AudioContext, AudioBufferSourceNode, AudioNode, MediaStreamAudioDestinationNode, MediaStream };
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
