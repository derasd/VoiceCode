import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The logger writes to ~/.voice-code/voice-code.log. Point HOME at a temp dir
// BEFORE importing, so fake pacat failures don't show up as ERRORs in the real log.
process.env.HOME = mkdtempSync(join(tmpdir(), 'voice-code-test-'));
const { parseWav, trimSilence, pickGapMs, silence, PcmStream } = await import('./pcm-stream.js');

// ---------- helpers ----------

/** Build a WAV from chunks so odd layouts can be tested. */
function wav({ format = 1, channels = 1, sampleRate = 24000, bits = 16, data, extraChunks = [], dataSizeOverride }) {
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * channels * (bits / 8), 16);
  fmt.writeUInt16LE(channels * (bits / 8), 20);
  fmt.writeUInt16LE(bits, 22);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0);
  dataHdr.writeUInt32LE(dataSizeOverride ?? data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, ...extraChunks, dataHdr, data]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0);
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function samples(arr) {
  const b = Buffer.alloc(arr.length * 2);
  arr.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

function readSamples(buf) {
  const out = [];
  for (let i = 0; i + 1 < buf.length; i += 2) out.push(buf.readInt16LE(i));
  return out;
}

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 4242;
  child.written = [];
  child.ended = false;
  child.dead = false;
  child.stdin = new Writable({
    write(chunk, _enc, cb) {
      if (child.dead) cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      else { child.written.push(chunk); cb(); }
    },
  });
  child.stdin.on('finish', () => { child.ended = true; });
  child.stderr = new EventEmitter();
  child.die = (signal = 'SIGTERM') => {
    child.dead = true;
    child.signalCode = signal;
    child.emit('close', null, signal);
  };
  child.kill = (signal) => child.die(signal);
  return child;
}

function harness(opts = {}) {
  const children = [];
  const sleeps = [];
  let t = 0;
  const stream = new PcmStream({
    tempDir: '/tmp/voice-code',
    leadMs: 250,
    spawn: (cmd, args) => {
      const c = fakeChild();
      c.cmd = cmd;
      c.args = args;
      children.push(c);
      return c;
    },
    now: () => t,
    sleep: (ms) => new Promise((resolve) => sleeps.push({ ms, resolve })),
    ...opts,
  });
  return {
    stream, children, sleeps,
    setNow: (v) => { t = v; },
  };
}

const flush = () => new Promise((r) => setImmediate(r));
const FMT = { sampleRate: 1000, channels: 1 }; // 1000 Hz: 2 bytes per ms

// ---------- parseWav ----------

test('parseWav reads data after an extra LIST chunk with odd size (word padding)', () => {
  const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc'), Buffer.from([0])]);
  const out = parseWav(wav({ data: samples([1, 2, 3]), extraChunks: [list] }));
  assert.ok(out);
  assert.deepEqual(readSamples(out.pcm), [1, 2, 3]);
});

test('parseWav rejects 8-bit and float WAVs instead of misreading them', () => {
  assert.equal(parseWav(wav({ bits: 8, data: Buffer.from([1, 2]) })), null);
  assert.equal(parseWav(wav({ format: 3, bits: 32, data: Buffer.alloc(8) })), null);
});

test('parseWav clamps a streamed data size (0xFFFFFFFF) to the buffer', () => {
  const out = parseWav(wav({ data: samples([5, 6]), dataSizeOverride: 0xffffffff }));
  assert.deepEqual(readSamples(out.pcm), [5, 6]);
});

test('parseWav drops a trailing partial frame (stereo, odd byte count)', () => {
  const data = Buffer.concat([samples([1, 2, 3, 4]), Buffer.from([9, 9])]);
  const out = parseWav(wav({ channels: 2, data }));
  assert.equal(out.pcm.length % 4, 0);
  assert.deepEqual(readSamples(out.pcm), [1, 2, 3, 4]);
});

test('parseWav rejects non-WAV and truncated input', () => {
  assert.equal(parseWav(Buffer.from('ID3 not a wav at all')), null);
  assert.equal(parseWav(Buffer.alloc(4)), null);
});

// ---------- trimSilence ----------

test('trimSilence keeps the margin around voiced audio and clamps at edges', () => {
  // 1000 Hz -> 1 sample per ms; margin 2 ms = 2 samples
  const pcm = samples([0, 0, 0, 0, 0, 900, 900, 0, 0, 0, 0]);
  const out = trimSilence(pcm, { sampleRate: 1000, channels: 1, marginMs: 2 });
  assert.deepEqual(readSamples(out), [0, 0, 900, 900, 0, 0]);

  const edge = samples([900, 0, 0, 0, 900]);
  assert.deepEqual(readSamples(trimSilence(edge, { sampleRate: 1000, channels: 1, marginMs: 10 })), [900, 0, 0, 0, 900]);
});

test('trimSilence counts negative samples as voiced', () => {
  const out = trimSilence(samples([0, 0, -900, 0, 0]), { sampleRate: 1000, channels: 1, marginMs: 0 });
  assert.deepEqual(readSamples(out), [-900]);
});

test('trimSilence returns empty for all-silence', () => {
  assert.equal(trimSilence(samples([0, 10, -10, 0]), { sampleRate: 1000, channels: 1 }).length, 0);
});

test('trimSilence stereo: voice only on the right channel is kept, frames stay aligned', () => {
  // frames: [L,R]
  const pcm = samples([0, 0, 0, 0, 0, 900, 0, 0, 0, 0]);
  const out = trimSilence(pcm, { sampleRate: 1000, channels: 2, marginMs: 0 });
  assert.deepEqual(readSamples(out), [0, 900]);
});

// ---------- pickGapMs / silence ----------

test('pickGapMs: clause vs sentence, ignoring closing quotes and trailing space', () => {
  const g = { sentenceGapMs: 200, clauseGapMs: 80 };
  assert.equal(pickGapMs('The worker already prefetches the next sentence,', g), 80);
  assert.equal(pickGapMs('Two corrections:  ', g), 80);
  assert.equal(pickGapMs('He said "yes,"', g), 80);
  assert.equal(pickGapMs('A tag means "finished."', g), 200);
  assert.equal(pickGapMs('both workbooks, patches/, speak.sh)?', g), 200);
  assert.equal(pickGapMs('no punctuation at all', g), 200);
});

test('silence has whole frames', () => {
  assert.equal(silence(80, 24000, 1).length, 1920 * 2);
  assert.equal(silence(1, 44100, 2).length % 4, 0);
});

// ---------- PcmStream ----------

test('PcmStream spawns pacat with a client name that the shutup/skip pkill pattern matches', async () => {
  const h = harness();
  const p = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  const c = h.children[0];
  assert.equal(c.cmd, 'pacat');
  assert.ok(c.args.join(' ').includes('/tmp/voice-code/chunk-'), c.args.join(' '));
  assert.ok(c.args.includes('--rate=1000'));
  h.sleeps[0].resolve();
  await p;
});

test('PcmStream paces writes: next chunk is queued leadMs before the current ends', async () => {
  const h = harness();
  // chunk 1: 2000 bytes = 1000 ms
  const p1 = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  assert.equal(h.sleeps[0].ms, 750);
  h.setNow(750);
  h.sleeps[0].resolve();
  assert.deepEqual(await p1, { killed: false, started: true });

  // chunk 2 starts at estimated 1000 (not "now" = 750) and ends at 2000
  const p2 = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  assert.equal(h.sleeps[1].ms, 2000 - 250 - 750);
  assert.equal(h.children.length, 1, 'must reuse the same pacat');
  assert.equal(h.children[0].written.length, 2);
  h.sleeps[1].resolve();
  await p2;
});

test('PcmStream: after an underrun the playhead restarts at now, not in the past', async () => {
  const h = harness();
  const p1 = h.stream.play(Buffer.alloc(200), FMT); // 100 ms
  await flush();
  h.sleeps[0].resolve();
  await p1;
  h.setNow(5000); // synthesis was slow
  const p2 = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  assert.equal(h.sleeps[1].ms, 750);
  h.sleeps[1].resolve();
  await p2;
});

test('PcmStream: killed before the chunk started reports started=false (worker replays it)', async () => {
  const h = harness();
  const p1 = h.stream.play(Buffer.alloc(2000), FMT); // 0..1000
  await flush();
  h.setNow(750);
  h.sleeps[0].resolve();
  await p1;
  const p2 = h.stream.play(Buffer.alloc(2000), FMT); // est. 1000..2000
  await flush();
  h.setNow(800); // skip while chunk 1 still audible
  h.children[0].die();
  assert.deepEqual(await p2, { killed: true, started: false });
  assert.equal(h.stream.isOpen(), false);

  // replay opens a NEW pacat and starts at now
  const p3 = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  assert.equal(h.children.length, 2);
  assert.equal(h.sleeps[2].ms, 750);
  h.sleeps[2].resolve();
  assert.deepEqual(await p3, { killed: false, started: true });
});

test('PcmStream: killed during the chunk reports started=true (skip, no replay)', async () => {
  const h = harness();
  const p = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  h.setNow(300);
  h.children[0].die();
  assert.deepEqual(await p, { killed: true, started: true });
});

test('PcmStream: writing to a pacat that already died does not crash (EPIPE)', async () => {
  const h = harness();
  const p1 = h.stream.play(Buffer.alloc(200), FMT);
  await flush();
  const c = h.children[0];
  c.dead = true; // died, but 'close' not yet delivered
  h.sleeps[0].resolve();
  await p1;
  const p2 = h.stream.play(Buffer.alloc(200), FMT);
  await flush();
  c.die();
  const res = await p2;
  assert.equal(res.killed, true);
});

test('PcmStream: format change ends the old pacat and opens one with the new rate', async () => {
  const h = harness();
  const p1 = h.stream.play(Buffer.alloc(200), FMT);
  await flush();
  h.sleeps[0].resolve();
  await p1;
  const p2 = h.stream.play(Buffer.alloc(400), { sampleRate: 2000, channels: 1 });
  await flush();
  assert.equal(h.children.length, 2);
  assert.equal(h.children[0].ended, true);
  assert.ok(h.children[1].args.includes('--rate=2000'));
  h.sleeps[1].resolve();
  await p2;
});

test('PcmStream: a late close event from an old pacat does not reset the new one', async () => {
  const h = harness();
  const p1 = h.stream.play(Buffer.alloc(200), FMT);
  await flush();
  h.sleeps[0].resolve();
  await p1;
  h.stream.close(); // old pacat drains...
  const p2 = h.stream.play(Buffer.alloc(2000), FMT);
  await flush();
  h.children[0].die(); // ...and exits while the new one plays
  h.sleeps[1].resolve();
  assert.deepEqual(await p2, { killed: false, started: true });
  assert.equal(h.stream.isOpen(), true);
});

test('PcmStream: spawn error (pacat missing) resolves as killed instead of hanging', async () => {
  const h = harness({
    spawn: () => {
      const c = fakeChild();
      setImmediate(() => c.emit('error', new Error('spawn pacat ENOENT')));
      return c;
    },
  });
  const res = await h.stream.play(Buffer.alloc(200), FMT);
  assert.equal(res.killed, true);
});
