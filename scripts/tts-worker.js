#!/usr/bin/env node

/**
 * TTS Worker — processes a shared queue file sequentially.
 *
 * Reads sentences from the queue file, synthesizes each via the configured
 * provider, and plays them in order. Uses a lock file to prevent multiple workers.
 *
 * Keep-warm: instead of exiting as soon as the queue is empty,
 * the worker stays alive and polls the queue, so the TTS model (Kokoro: ~13s
 * load on CPU) stays loaded between replies. It exits after VOICE_CODE_IDLE_MS
 * (default 20 min) without work. A "stop" file next to the queue (written by
 * `voice-code shutup`) aborts the current pass without killing the worker.
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { synthesize } from '../src/tts-client.js';
import { playAudio } from '../src/audio-player.js';
import { log } from '../src/logger.js';
import { loadConfig } from '../src/config.js';
import { PcmStream, parseWav, trimSilence, pickGapMs, silence } from '../src/pcm-stream.js';

const COMPONENT = 'worker';
const queueFile = process.argv[2];
const lockFile = process.argv[3];

if (!queueFile || !lockFile) {
  log.error(COMPONENT, 'Missing arguments: queueFile, lockFile');
  process.exit(1);
}

const STOP_FILE = join(dirname(queueFile), 'stop');
const POLL_MS = 150;
const DEFAULT_IDLE_MS = 20 * 60 * 1000;
const idleEnv = process.env.VOICE_CODE_IDLE_MS;
let IDLE_EXIT_MS = DEFAULT_IDLE_MS;
if (idleEnv !== undefined) {
  const parsed = Number(idleEnv);
  if (Number.isFinite(parsed) && parsed > 0) {
    IDLE_EXIT_MS = parsed;
  } else {
    log.error(COMPONENT, 'Invalid VOICE_CODE_IDLE_MS, using default', { value: idleEnv, defaultMs: DEFAULT_IDLE_MS });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Returns true (and consumes the flag) if `voice-code shutup` asked us to stop. */
function consumeStop() {
  if (!existsSync(STOP_FILE)) return false;
  try { unlinkSync(STOP_FILE); } catch {}
  return true;
}

/**
 * Take all queued sentences and empty the queue. Rename-then-read: a bridge
 * appending at the same moment creates a fresh queue file instead of having
 * its line wiped by a read-then-truncate.
 */
function takeQueue() {
  if (!existsSync(queueFile)) return [];
  const taking = `${queueFile}.taking`;
  try {
    renameSync(queueFile, taking);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const content = readFileSync(taking, 'utf8').trim();
  try { unlinkSync(taking); } catch {}
  return content.split('\n').filter(s => s.trim().length > 2);
}

// Gapless: one pacat stream instead of one paplay per chunk.
const STREAM_IDLE_CLOSE_MS = 1500;
const GAP_DEFAULTS = { sentenceGapMs: 200, clauseGapMs: 80 };

function readGapMs(cfg, key) {
  const raw = cfg[key];
  if (raw === undefined) return GAP_DEFAULTS[key];
  if (typeof raw === 'number' && raw >= 0 && raw <= 2000) return raw;
  log.error(COMPONENT, `Invalid ${key} (expected number 0-2000), using default`, { value: raw, defaultMs: GAP_DEFAULTS[key] });
  return GAP_DEFAULTS[key];
}

let stream = null;
try {
  execFileSync('which', ['pacat'], { stdio: 'ignore' });
  stream = new PcmStream({ tempDir: dirname(queueFile) });
} catch {
  log.error(COMPONENT, 'pacat not found, falling back to one paplay per chunk (slow gaps)');
}

async function playChunk(wavBuffer, text) {
  const wav = stream ? parseWav(wavBuffer) : null;
  if (stream && !wav) {
    log.error(COMPONENT, 'Not a 16-bit PCM WAV, playing via fallback player', { bytes: wavBuffer.length });
  }
  if (!wav) {
    if (stream) stream.close();
    await playAudio(wavBuffer);
    return;
  }
  const { sampleRate, channels } = wav;
  const voiced = trimSilence(wav.pcm, { sampleRate, channels });
  if (voiced.length === 0) {
    log.warn(COMPONENT, 'Chunk is all silence, skipping', { text: text.slice(0, 80) });
    return;
  }
  const cfg = loadConfig();
  const gapMs = pickGapMs(text, { sentenceGapMs: readGapMs(cfg, 'sentenceGapMs'), clauseGapMs: readGapMs(cfg, 'clauseGapMs') });
  const pcm = Buffer.concat([voiced, silence(gapMs, sampleRate, channels)]);

  const res = await stream.play(pcm, { sampleRate, channels });
  if (res.killed && !res.started && !existsSync(STOP_FILE)) {
    // A skip hit the PREVIOUS chunk after this one was already buffered: play it again.
    log.info(COMPONENT, 'Stream killed before chunk started, replaying it');
    await stream.play(pcm, { sampleRate, channels });
  } else if (res.killed) {
    log.info(COMPONENT, 'Stream killed during chunk (skip/stop)');
  }
}

// Lock holds the WORKER pid (the bridge wrote its own short-lived pid).
writeFileSync(lockFile, String(process.pid));
log.info(COMPONENT, 'Worker started', { queueFile, lockFile, idleExitMs: IDLE_EXIT_MS, pid: process.pid });

try {
  let idleSince = Date.now();
  let passes = 0;

  while (true) {
    // A stop request while idle has nothing to stop — drop it.
    consumeStop();

    const sentences = takeQueue();

    if (sentences.length === 0) {
      if (stream?.isOpen() && stream.msSinceEnd() > STREAM_IDLE_CLOSE_MS) {
        stream.close();
      }
      if (Date.now() - idleSince > IDLE_EXIT_MS) {
        log.info(COMPONENT, 'Idle timeout reached');
        break;
      }
      await sleep(POLL_MS);
      continue;
    }

    passes++;
    log.info(COMPONENT, `Pass ${passes}: processing ${sentences.length} sentences`);

    // Pipeline: synthesize next sentence while current one plays.
    let nextAudioPromise = null; // Promise<Buffer> for pre-fetched sentence

    for (let i = 0; i < sentences.length; i++) {
      if (consumeStop()) {
        log.info(COMPONENT, 'Stop requested, dropping rest of pass', { remaining: sentences.length - i });
        stream?.kill();
        nextAudioPromise = null;
        break;
      }

      const sentence = sentences[i].trim();
      if (!sentence) continue;

      try {
        let wavBuffer;

        if (nextAudioPromise) {
          wavBuffer = await nextAudioPromise;
          nextAudioPromise = null;
        } else {
          log.info(COMPONENT, `Synthesizing ${i + 1}/${sentences.length}`, { text: sentence.slice(0, 80) });
          wavBuffer = await synthesize(sentence);
        }

        // Stop may have arrived during synthesis — don't start playing then.
        if (consumeStop()) {
          log.info(COMPONENT, 'Stop requested after synthesis, not playing');
          stream?.kill();
          nextAudioPromise = null;
          break;
        }

        // Sentences that arrived while this pass ran join it now, so the
        // prefetch below covers them (otherwise each new pass starts cold).
        if (i + 1 === sentences.length) {
          const more = takeQueue();
          if (more.length > 0) {
            log.info(COMPONENT, `Appending ${more.length} new sentences to pass ${passes}`);
            sentences.push(...more);
          }
        }

        const nextSentence = sentences[i + 1]?.trim();
        if (nextSentence && nextSentence.length > 2) {
          log.info(COMPONENT, `Pre-fetching ${i + 2}/${sentences.length}`);
          nextAudioPromise = synthesize(nextSentence);
          // Mark as handled: if we drop it after a stop and it later rejects,
          // an unhandled rejection would crash the (now long-lived) worker.
          nextAudioPromise.catch(() => {});
        }

        log.info(COMPONENT, `Playing ${i + 1}/${sentences.length}`);
        await playChunk(wavBuffer, sentence);
        log.info(COMPONENT, 'Done');
      } catch (err) {
        log.error(COMPONENT, 'Error', { error: err.message, text: sentence.slice(0, 80) });
        nextAudioPromise = null;
      }
    }

    idleSince = Date.now();
  }
} catch (err) {
  log.error(COMPONENT, 'Fatal error', { error: err.message });
} finally {
  stream?.close();
  try { unlinkSync(lockFile); } catch {}
  log.info(COMPONENT, 'Worker exiting, lock released');
}

process.exit(0);
