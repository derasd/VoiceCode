#!/usr/bin/env node

/**
 * Voice Code TTS Bridge
 *
 * Receives streaming text from Claude Code's MessageDisplay hook via stdin.
 * Each stdin line is a JSON object with a "delta" field.
 *
 * Multiple bridge invocations share a single queue file and lock file.
 * Only one worker runs at a time. If a worker is already running,
 * new sentences are appended to the queue and the existing worker
 * will pick them up.
 */

import { cleanForSpeech, splitChunks, hasUnclosedCodeFence } from '../src/text-cleaner.js';
import { loadConfig } from '../src/config.js';
import { log } from '../src/logger.js';
import { exec } from 'node:child_process';
import { writeFileSync, appendFileSync, unlinkSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';

const COMPONENT = 'bridge';

// Bridge tracing: log start/end of every invocation, so a reply
// that never gets spoken shows whether the hook fired, got data, or was killed
// (a 'Bridge started' without 'Bridge stdin end' = killed, e.g. hook timeout).
const BRIDGE_STARTED = Date.now();
const stats = { deltas: 0, chars: 0, queued: 0 };
log.info(COMPONENT, 'Bridge started', { pid: process.pid });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    log.error(COMPONENT, `Bridge killed by ${sig} before stdin ended`, { ...stats, ms: Date.now() - BRIDGE_STARTED });
    process.exit(1);
  });
}

let config;
try {
  config = loadConfig();
} catch (err) {
  log.error(COMPONENT, 'Config load failed, bridge exiting', { error: err.message });
  process.exit(0);
}

if (!config.enabled) {
  log.info(COMPONENT, 'Voice disabled, bridge exiting');
  process.exit(0);
}

const TEMP_DIR = join(tmpdir(), 'voice-code');
if (!existsSync(TEMP_DIR)) mkdirSync(TEMP_DIR, { recursive: true });

// Shared queue and lock files (same across all bridge invocations)
const QUEUE_FILE = join(TEMP_DIR, 'queue.txt');
const LOCK_FILE = join(TEMP_DIR, 'worker.lock');

let buffer = '';

process.stdin.setEncoding('utf8');

process.stdin.on('data', (chunk) => {
  const trimmed = chunk.trim();
  if (!trimmed) return;

  let delta;
  try {
    const parsed = JSON.parse(trimmed);
    delta = parsed.delta;
  } catch {
    // not silent — two deltas in one read or a split delta would
    // land here and be read out as raw JSON text.
    log.warn(COMPONENT, 'stdin chunk is not one JSON object, using it as raw text', { chars: trimmed.length, head: trimmed.slice(0, 120) });
    delta = trimmed;
  }

  if (!delta) return;

  stats.deltas++;
  stats.chars += delta.length;
  buffer += delta;
  extractAndQueue();
});

process.stdin.on('end', () => {
  log.info(COMPONENT, 'Bridge stdin end', { ...stats, leftoverChars: buffer.trim().length, ms: Date.now() - BRIDGE_STARTED });
  // Flush remaining text (skip if still inside a code block)
  if (buffer.trim() && !hasUnclosedCodeFence(buffer)) {
    const cleaned = cleanForSpeech(buffer);
    if (cleaned && cleaned.length > 3) {
      appendFileSync(QUEUE_FILE, cleaned + '\n');
    }
    buffer = '';
  }

  // Try to spawn worker (lock prevents duplicates)
  spawnWorker();
});

process.stdin.on('error', (err) => {
  log.error(COMPONENT, 'stdin error', { error: err.message });
});

// Target chunk size in characters — balances natural speech flow vs API round-trips
// configurable via chunkChars in ~/.voice-code/config.json.
// Small values (~60) give roughly one sentence per chunk: "skip" then jumps one
// sentence, and the first audio starts sooner (less to synthesize up front).
const DEFAULT_TARGET_CHARS = 300;
const TARGET_CHARS = (() => {
  const raw = loadConfig().chunkChars;
  if (raw === undefined) return DEFAULT_TARGET_CHARS;
  if (typeof raw === 'number' && raw >= 20 && raw <= 1000) return raw;
  log.error(COMPONENT, 'Invalid chunkChars (expected number 20-1000), using default', { value: raw, defaultChars: DEFAULT_TARGET_CHARS });
  return DEFAULT_TARGET_CHARS;
})();

function extractAndQueue() {
  // Don't process while inside an incomplete code fence — wait for closing ```
  if (hasUnclosedCodeFence(buffer)) return;

  // Find the last sentence boundary in the raw buffer.
  // Only process text up to that boundary; the rest may be incomplete.
  const lastBoundary = findLastSentenceBoundary(buffer);
  if (lastBoundary < 0) return;

  const rawComplete = buffer.slice(0, lastBoundary + 1);
  buffer = buffer.slice(lastBoundary + 1);

  const cleaned = cleanForSpeech(rawComplete);
  if (!cleaned || cleaned.length < 3) return;

  const chunks = splitChunks(cleaned, TARGET_CHARS);
  for (const chunk of chunks) {
    if (chunk.length > 5) {
      log.info(COMPONENT, 'Queued', { chars: chunk.length, text: chunk.slice(0, 100) });
      stats.queued++;
      appendFileSync(QUEUE_FILE, chunk + '\n');
    }
  }
}

/**
 * Find the index of the last sentence boundary in raw text.
 * A boundary is ., !, or ? followed by whitespace, newline, or end-of-string.
 * Returns -1 if no boundary found.
 */
function findLastSentenceBoundary(text) {
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    if (/[.!?]/.test(text[i])) {
      const next = text[i + 1];
      if (!next || /[\s\n]/.test(next)) {
        last = i;
      }
    }
  }
  return last;
}

function spawnWorker() {
  // If lock exists, a worker is already running — it will process new sentences
  if (existsSync(LOCK_FILE)) {
    log.info(COMPONENT, 'Worker already running, sentences queued');
    return;
  }

  // Create lock file
  writeFileSync(LOCK_FILE, String(process.pid));

  const workerPath = join(import.meta.dirname, 'tts-worker.js');
  const logFile = join(homedir(), '.voice-code', 'voice-code.log');
  const cmd = `nohup node "${workerPath}" "${QUEUE_FILE}" "${LOCK_FILE}" >> "${logFile}" 2>&1 &`;

  exec(cmd, (err) => {
    if (err) {
      log.error(COMPONENT, 'Worker spawn failed', { error: err.message });
      try { unlinkSync(LOCK_FILE); } catch {}
    }
  });
}
