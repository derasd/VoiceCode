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
import { synthesize } from '../src/tts-client.js';
import { playAudio } from '../src/audio-player.js';
import { log } from '../src/logger.js';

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
        await playAudio(wavBuffer);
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
  try { unlinkSync(lockFile); } catch {}
  log.info(COMPONENT, 'Worker exiting, lock released');
}

process.exit(0);
