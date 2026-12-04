/**
 * Synthesis process: Kokoro runs here, in a forked child process.
 *
 * Why: Kokoro's ONNX inference blocks the JS thread for the whole synthesis
 * (measured 0.9-3.3 s per chunk). In the TTS worker that starved the pacat
 * stream: a Linux pipe holds only ~1.3 s of audio, and the rest of a chunk could
 * not be pushed while the prefetch synthesis blocked -> mid-sentence dropouts.
 *
 * A child PROCESS, not a worker_thread: onnxruntime-node's native addon can be
 * loaded only once per process ("Module did not self-register" in a second
 * thread), so a restarted thread could never synthesize again.
 *
 * Protocol (IPC, advanced serialization): env VOICE_CODE_KOKORO_DTYPE /
 * VOICE_CODE_KOKORO_THREADS. Messages in: { id, text, voice, speed }.
 * Messages out: { id, wav: Uint8Array } or { id, error: string }.
 * Requests are processed one at a time, in order.
 */

import { StyleTextToSpeech2Model, AutoTokenizer } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';
import { log } from './logger.js';

const COMPONENT = 'kokoro-synth';
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const dtype = process.env.VOICE_CODE_KOKORO_DTYPE || 'q8';
const threadsEnv = process.env.VOICE_CODE_KOKORO_THREADS;
const threads = threadsEnv ? Number(threadsEnv) : undefined;

// Parent gone (worker exited or was killed by `voice-code reset`): don't linger.
process.on('disconnect', () => process.exit(0));

// KokoroTTS.from_pretrained() does not pass session options through, so build
// it from its parts to be able to cap ONNX threads (CPU load / fan noise).
async function loadModel() {
  const started = Date.now();
  log.info(COMPONENT, 'Loading Kokoro model...', { dtype, threads: threads ?? 'auto' });
  const session_options = threads ? { intraOpNumThreads: threads, interOpNumThreads: 1 } : {};
  const [model, tokenizer] = await Promise.all([
    StyleTextToSpeech2Model.from_pretrained(MODEL_ID, { dtype, device: 'cpu', session_options }),
    AutoTokenizer.from_pretrained(MODEL_ID),
  ]);
  log.info(COMPONENT, 'Kokoro model loaded', { ms: Date.now() - started });
  return new KokoroTTS(model, tokenizer);
}

const ttsPromise = loadModel();
// A load failure is reported per request below; don't let it crash the thread.
ttsPromise.catch(() => {});

let chain = Promise.resolve();

process.on('message', (msg) => {
  chain = chain.then(() => handle(msg));
});

async function handle({ id, text, voice, speed }) {
  try {
    const tts = await ttsPromise;
    log.info(COMPONENT, 'Synthesizing', { text: text.slice(0, 100), voice, speed });
    const result = await tts.generate(text, { voice, speed });
    // result.audio is a Float32Array, result.sampling_rate is 24000
    const wav = pcmToWav(float32ToInt16(result.audio), result.sampling_rate || 24000);
    process.send({ id, wav });
  } catch (err) {
    log.error(COMPONENT, 'Synthesis failed', { error: err.message, text: text.slice(0, 80) });
    process.send({ id, error: err.message });
  }
}

// Float32 -> Int16 PCM
function float32ToInt16(float32Array) {
  const buffer = Buffer.alloc(float32Array.length * 2);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    buffer.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  return buffer;
}

// Raw PCM -> WAV (mono, 16-bit)
function pcmToWav(pcmData, sampleRate) {
  const buffer = Buffer.alloc(44 + pcmData.length);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + pcmData.length, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(pcmData.length, 40);
  pcmData.copy(buffer, 44);
  return buffer;
}
