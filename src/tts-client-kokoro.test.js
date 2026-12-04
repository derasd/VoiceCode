// Integration tests: these load the real Kokoro model (cached locally) and
// take ~20-40 s. Run: node --test src/tts-client-kokoro.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Isolated HOME: own config.json and log, never the user's real ones.
const HOME = mkdtempSync(join(tmpdir(), 'voice-code-test-'));
process.env.HOME = HOME;
const CONFIG = join(HOME, '.voice-code', 'config.json');
const LOG = join(HOME, '.voice-code', 'voice-code.log');
mkdirSync(dirname(CONFIG), { recursive: true });
const setConfig = (cfg) => writeFileSync(CONFIG, JSON.stringify(cfg));
setConfig({ kokoroThreads: 2 });

const { synthesize, resetClient } = await import('./tts-client-kokoro.js');

after(() => resetClient());

const LONG = 'Question for you: why does copier update work with tags like v0.2.0 and not just the newest commit on main?';

/** Duration of the 44-byte-header mono 16-bit WAV that synthesize() returns. */
function durationMs(wav) {
  assert.ok(Buffer.isBuffer(wav), 'synthesize must return a Buffer');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 36, 40), 'data', 'expected the plain 44-byte WAV header');
  assert.equal(wav.readUInt16LE(22), 1, 'mono');
  assert.equal(wav.readUInt16LE(34), 16, '16-bit');
  return (wav.readUInt32LE(40) / (2 * wav.readUInt32LE(24))) * 1000;
}

test('synthesis does not block the event loop (the pacat feeder must keep running)', async () => {
  await synthesize('warm up'); // model load is not what we measure
  let last = performance.now();
  let maxLag = 0;
  const iv = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - last - 10);
    last = now;
  }, 10);
  const wav = await synthesize(LONG);
  clearInterval(iv);
  assert.ok(durationMs(wav) > 3000, 'sanity: long text gives several seconds of audio');
  assert.ok(maxLag < 150, `event loop blocked for ${maxLag.toFixed(0)} ms during synthesis`);
});

test('concurrent requests each get their own audio, in any order of completion', async () => {
  const [long, short] = await Promise.all([synthesize(LONG), synthesize('Hi.')]);
  const dl = durationMs(long);
  const ds = durationMs(short);
  assert.ok(ds < 1500, `short text gave ${ds.toFixed(0)} ms`);
  assert.ok(dl > ds * 3, `long ${dl.toFixed(0)} ms vs short ${ds.toFixed(0)} ms: replies mixed up?`);
});

test('invalid kokoroThreads is logged as an error and synthesis still works', async () => {
  setConfig({ kokoroThreads: '2' }); // string, as a hand-edited config might have it
  try {
    const wav = await synthesize('Still works.');
    assert.ok(durationMs(wav) > 300);
    assert.ok(existsSync(LOG), 'log file must exist');
    assert.match(readFileSync(LOG, 'utf8'), /\[ERROR\] \[kokoro-tts\] Invalid kokoroThreads/);
  } finally {
    setConfig({ kokoroThreads: 2 });
  }
});

test('changing kokoroThreads restarts the thread and keeps working', async () => {
  setConfig({ kokoroThreads: 1 });
  try {
    const wav = await synthesize('One thread now.');
    assert.ok(durationMs(wav) > 300);
    assert.match(readFileSync(LOG, 'utf8'), /Kokoro settings changed, restarting synthesis process/);
  } finally {
    setConfig({ kokoroThreads: 2 });
  }
});

test('reset rejects in-flight requests instead of leaving them hanging', async () => {
  const p = synthesize(LONG);
  resetClient();
  await assert.rejects(p, /reset/);
  // and the next request starts a fresh thread
  assert.ok(durationMs(await synthesize('Back again.')) > 300);
});

test('a one-shot CLI-style process exits on its own after synthesizing (idle child is unref\'d)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const scriptFile = join(HOME, 'one-shot.mjs');
  writeFileSync(scriptFile, `
    const { synthesize } = await import(${JSON.stringify(join(here, 'tts-client-kokoro.js'))});
    const wav = await synthesize('Exit test.');
    console.log('bytes', wav.length);
  `);
  const r = spawnSync(process.execPath, [scriptFile], {
    env: { ...process.env, HOME },
    timeout: 60000,
    encoding: 'utf8',
  });
  assert.equal(r.error?.code, undefined, `process did not exit on its own: ${r.error?.message}`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /bytes \d{5,}/, 'must have synthesized before exiting');
});

test('a crashed synthesis process is replaced on the next request', async () => {
  await synthesize('Before crash.');
  const pids = spawnSync('pgrep', ['-f', 'kokoro-synth.js'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  assert.ok(pids.length > 0, 'synthesis child must be running');
  for (const pid of pids) {
    // only kill children of THIS test process
    const ppid = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[1];
    if (Number(ppid) === process.pid) process.kill(Number(pid), 'SIGKILL');
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(durationMs(await synthesize('After crash.')) > 300);
});
