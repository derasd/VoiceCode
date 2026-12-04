import { fork } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { loadConfig } from './config.js';
import { log } from './logger.js';

const COMPONENT = 'kokoro-tts';

// Synthesis process: the model runs in ./kokoro-synth.js (child
// process) so synthesis never blocks the caller's event loop (see that file).
// Threads: kokoroThreads in ~/.voice-code/config.json caps ONNX
// CPU threads. Measured on an i5-14600 (realtime factor, lower = faster):
// 1 -> 0.60, 2 -> 0.48, 4/auto -> 0.44. 2 threads costs ~10% speed and saves
// ~35% CPU, so it is the default.
const DEFAULT_THREADS = 2;

/** @type {{ child: import('node:child_process').ChildProcess, key: string, pending: Map<number, { resolve: (b: Buffer) => void, reject: (e: Error) => void }> } | null} */
let thread = null;
let nextId = 1;

function readThreads(config) {
  const raw = config.kokoroThreads;
  if (raw === undefined) return DEFAULT_THREADS;
  if (raw === 'auto') return undefined; // let onnxruntime decide
  const max = availableParallelism();
  if (Number.isInteger(raw) && raw >= 1 && raw <= max) return raw;
  log.error(COMPONENT, `Invalid kokoroThreads (expected integer 1-${max} or "auto"), using ${DEFAULT_THREADS}`, { value: raw });
  return DEFAULT_THREADS;
}

function readSpeed(config, options) {
  // configurable speed (kokoroSpeed in ~/.voice-code/config.json).
  const raw = options.kokoroSpeed ?? config.kokoroSpeed;
  if (raw === undefined) return 1;
  if (typeof raw === 'number' && raw >= 0.5 && raw <= 2) return raw;
  log.error(COMPONENT, 'Invalid kokoroSpeed (expected number 0.5-2), using 1', { value: raw });
  return 1;
}

function failAll(t, err) {
  for (const { reject } of t.pending.values()) reject(err);
  t.pending.clear();
}

function setRef(t, on) {
  const m = on ? 'ref' : 'unref';
  t.child[m]();
  t.child.channel?.[m]();
  t.child.stderr?.[m]?.();
}

function getThread(dtype, threads) {
  const key = `${dtype}/${threads ?? 'auto'}`;
  if (thread && thread.key !== key) {
    log.info(COMPONENT, 'Kokoro settings changed, restarting synthesis process', { from: thread.key, to: key });
    resetClient();
  }
  if (thread) return thread;

  const child = fork(new URL('./kokoro-synth.js', import.meta.url), [], {
    serialization: 'advanced', // Uint8Array survives IPC
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      ...process.env,
      VOICE_CODE_KOKORO_DTYPE: dtype,
      VOICE_CODE_KOKORO_THREADS: threads === undefined ? '' : String(threads),
    },
  });
  const t = { child, key, pending: new Map() };
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
  child.stderr.unref?.();
  child.on('message', ({ id, wav, error }) => {
    const req = t.pending.get(id);
    if (!req) {
      log.error(COMPONENT, 'Reply for unknown request', { id });
      return;
    }
    t.pending.delete(id);
    if (error !== undefined) req.reject(new Error(error));
    else req.resolve(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength));
    // Idle child must not keep a CLI process alive (e.g. `voice-code test`).
    if (t.pending.size === 0) setRef(t, false);
  });
  child.on('error', (err) => {
    log.error(COMPONENT, 'Synthesis process error', { error: err.message });
    failAll(t, err);
  });
  child.on('exit', (code, signal) => {
    if (thread === t) thread = null;
    if (t.pending.size > 0) {
      log.error(COMPONENT, 'Synthesis process exited with requests pending', { code, signal, pending: t.pending.size, stderr: stderr.trim().slice(-500) });
      failAll(t, new Error(`Kokoro synthesis process exited (code ${code}, signal ${signal})`));
    }
  });
  setRef(t, false);
  thread = t;
  return t;
}

/**
 * Synthesize text to audio using Kokoro TTS (in a worker thread).
 * Returns Buffer of WAV audio (PCM, mono, 24kHz, 16-bit).
 */
export async function synthesize(text, options = {}) {
  const config = loadConfig();
  const dtype = options.kokoroDtype || config.kokoroDtype || 'q8';
  const voice = options.voice || config.kokoroVoice || 'af_heart';
  const speed = readSpeed(config, options);
  const t = getThread(dtype, readThreads(config));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    t.pending.set(id, { resolve, reject });
    setRef(t, true); // keep this process alive until the reply arrives
    t.child.send({ id, text, voice, speed });
  });
}

/**
 * List available Kokoro voices.
 */
export function listVoices() {
  return AVAILABLE_VOICES;
}

/**
 * Stop the synthesis process; the next synthesize() starts a fresh one.
 */
export function resetClient() {
  if (!thread) return;
  const t = thread;
  thread = null;
  failAll(t, new Error('Kokoro client reset'));
  t.child.kill('SIGTERM');
}

export const AVAILABLE_VOICES = [
  { id: 'af_heart',   name: 'Heart',    gender: 'Female', locale: 'en-US', grade: 'A',   traits: 'Warm, natural' },
  { id: 'af_bella',   name: 'Bella',    gender: 'Female', locale: 'en-US', grade: 'A-',  traits: 'Energetic' },
  { id: 'af_nicole',  name: 'Nicole',   gender: 'Female', locale: 'en-US', grade: 'B-',  traits: 'Calm' },
  { id: 'af_kore',    name: 'Kore',     gender: 'Female', locale: 'en-US', grade: 'C+',  traits: 'Firm' },
  { id: 'af_aoede',   name: 'Aoede',    gender: 'Female', locale: 'en-US', grade: 'C+',  traits: 'Breezy' },
  { id: 'af_sarah',   name: 'Sarah',    gender: 'Female', locale: 'en-US', grade: 'C+',  traits: 'Clear' },
  { id: 'af_sky',     name: 'Sky',      gender: 'Female', locale: 'en-US', grade: 'C-',  traits: 'Neutral' },
  { id: 'af_nova',    name: 'Nova',     gender: 'Female', locale: 'en-US', grade: 'C',   traits: 'Modern' },
  { id: 'af_alloy',   name: 'Alloy',    gender: 'Female', locale: 'en-US', grade: 'C',   traits: 'Balanced' },
  { id: 'af_jessica', name: 'Jessica',  gender: 'Female', locale: 'en-US', grade: 'D',   traits: 'Soft' },
  { id: 'af_river',   name: 'River',    gender: 'Female', locale: 'en-US', grade: 'D',   traits: 'Gentle' },
  { id: 'am_fenrir',  name: 'Fenrir',   gender: 'Male',   locale: 'en-US', grade: 'C+',  traits: 'Strong' },
  { id: 'am_puck',    name: 'Puck',     gender: 'Male',   locale: 'en-US', grade: 'C+',  traits: 'Playful' },
  { id: 'am_michael', name: 'Michael',  gender: 'Male',   locale: 'en-US', grade: 'C+',  traits: 'Professional' },
  { id: 'am_echo',    name: 'Echo',     gender: 'Male',   locale: 'en-US', grade: 'D',   traits: 'Resonant' },
  { id: 'am_eric',    name: 'Eric',     gender: 'Male',   locale: 'en-US', grade: 'D',   traits: 'Neutral' },
  { id: 'am_liam',    name: 'Liam',     gender: 'Male',   locale: 'en-US', grade: 'D',   traits: 'Casual' },
  { id: 'am_onyx',    name: 'Onyx',     gender: 'Male',   locale: 'en-US', grade: 'D',   traits: 'Deep' },
  { id: 'am_adam',    name: 'Adam',     gender: 'Male',   locale: 'en-US', grade: 'F+',  traits: 'Basic' },
  { id: 'am_santa',   name: 'Santa',    gender: 'Male',   locale: 'en-US', grade: 'D-',  traits: 'Jolly' },
  { id: 'bf_emma',    name: 'Emma',     gender: 'Female', locale: 'en-GB', grade: 'B-',  traits: 'Refined' },
  { id: 'bf_isabella', name: 'Isabella', gender: 'Female', locale: 'en-GB', grade: 'C',  traits: 'Elegant' },
  { id: 'bf_alice',   name: 'Alice',    gender: 'Female', locale: 'en-GB', grade: 'D',   traits: 'Classic' },
  { id: 'bf_lily',    name: 'Lily',     gender: 'Female', locale: 'en-GB', grade: 'D',   traits: 'Soft' },
  { id: 'bm_george',  name: 'George',   gender: 'Male',   locale: 'en-GB', grade: 'C',   traits: 'Distinguished' },
  { id: 'bm_fable',   name: 'Fable',    gender: 'Male',   locale: 'en-GB', grade: 'C',   traits: 'Storyteller' },
  { id: 'bm_daniel',  name: 'Daniel',   gender: 'Male',   locale: 'en-GB', grade: 'D',   traits: 'Formal' },
  { id: 'bm_lewis',   name: 'Lewis',    gender: 'Male',   locale: 'en-GB', grade: 'D+',  traits: 'Warm' },
];
