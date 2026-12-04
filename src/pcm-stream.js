/**
 * Gapless: continuous playback through ONE pacat process.
 *
 * Why: spawning paplay per chunk opens a new PulseAudio stream every time.
 * Under WSLg (Pulse -> RDP -> Windows) each new stream has a variable startup
 * delay (measured +1..2 s), and Kokoro pads every clip with ~260 ms leading and
 * ~400 ms trailing silence. Together that made 2-3 s pauses between chunks.
 *
 * Here: trim the padding, append a deliberate short gap, and write the PCM into
 * a long-lived `pacat` stream. Writes are paced against an estimated playhead so
 * only ~one chunk is buffered ahead: killing pacat (skip / shutup) then drops
 * about one sentence, not the rest of the reply.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { log } from './logger.js';

const COMPONENT = 'stream';

/**
 * Parse a 16-bit PCM WAV buffer.
 * @param {Buffer} buf
 * @returns {{ sampleRate: number, channels: number, pcm: Buffer } | null} null if not 16-bit PCM WAV
 */
export function parseWav(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (body + 16 > buf.length) return null;
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      // size may be 0xFFFFFFFF (streamed WAV) or larger than the buffer: clamp
      data = buf.subarray(body, Math.min(buf.length, body + size));
      break;
    }
    off = body + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt || !data) return null;
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels < 1 || fmt.sampleRate < 1) return null;
  const frameBytes = 2 * fmt.channels;
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    pcm: data.subarray(0, data.length - (data.length % frameBytes)),
  };
}

/**
 * Cut leading/trailing silence, keeping `marginMs` of it on each side so soft
 * onsets and word endings are not clipped.
 * @param {Buffer} pcm 16-bit LE interleaved
 * @param {{ sampleRate: number, channels: number, threshold?: number, marginMs?: number }} opts
 * @returns {Buffer} subarray of pcm; empty if everything is below threshold
 */
export function trimSilence(pcm, { sampleRate, channels, threshold = 300, marginMs = 50 }) {
  const frameBytes = 2 * channels;
  const frames = Math.floor(pcm.length / frameBytes);
  const loud = (f) => {
    for (let c = 0; c < channels; c++) {
      if (Math.abs(pcm.readInt16LE(f * frameBytes + c * 2)) >= threshold) return true;
    }
    return false;
  };
  let first = 0;
  while (first < frames && !loud(first)) first++;
  if (first === frames) return pcm.subarray(0, 0);
  let last = frames - 1;
  while (last > first && !loud(last)) last--;
  const margin = Math.round((marginMs / 1000) * sampleRate);
  const start = Math.max(0, first - margin);
  const end = Math.min(frames, last + 1 + margin);
  return pcm.subarray(start * frameBytes, end * frameBytes);
}

/**
 * Gap after a chunk: short after a clause (, ; :), longer after anything else.
 * @param {string} text
 * @param {{ sentenceGapMs: number, clauseGapMs: number }} gaps
 */
export function pickGapMs(text, { sentenceGapMs, clauseGapMs }) {
  // Ignore closing quotes/brackets: `said "yes,"` ends a clause
  const tail = text.trimEnd().replace(/["'”’)\]]+$/u, '');
  return /[,;:]$/.test(tail) ? clauseGapMs : sentenceGapMs;
}

/** @returns {Buffer} zeroed 16-bit PCM of the given length */
export function silence(ms, sampleRate, channels) {
  return Buffer.alloc(Math.round((ms / 1000) * sampleRate) * 2 * channels);
}

/**
 * One long-lived pacat process. play() writes a chunk and resolves shortly
 * before that chunk is estimated to finish, so the next chunk is queued
 * seamlessly while little audio is buffered ahead.
 */
export class PcmStream {
  /**
   * @param {{ tempDir?: string, latencyMs?: number, leadMs?: number,
   *           spawn?: typeof nodeSpawn, now?: () => number,
   *           sleep?: (ms: number) => Promise<void> }} [opts]
   */
  constructor(opts = {}) {
    this.tempDir = opts.tempDir ?? join(tmpdir(), 'voice-code');
    this.latencyMs = opts.latencyMs ?? 150;
    this.leadMs = opts.leadMs ?? 250;
    this.spawn = opts.spawn ?? nodeSpawn;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.child = null;
    this.exited = null; // Promise resolved when the current child exits
    this.formatKey = null;
    this.playheadEnd = 0; // estimated wall time when all written audio has played
  }

  isOpen() {
    return this.child !== null;
  }

  /** ms since the estimated end of the written audio (negative while playing) */
  msSinceEnd() {
    return this.now() - this.playheadEnd;
  }

  #open(sampleRate, channels) {
    // The client name contains "<tempDir>/chunk-" on purpose: `voice-code shutup`
    // and external skip hotkeys kill players with `pkill -f <tempDir>/chunk-`.
    const args = [
      '--raw', '--format=s16le', `--rate=${sampleRate}`, `--channels=${channels}`,
      `--latency-msec=${this.latencyMs}`, `--client-name=${join(this.tempDir, 'chunk-stream')}`,
    ];
    const child = this.spawn('pacat', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (d) => { stderr += d; });
    // Writing after pacat died raises EPIPE on stdin: without a listener that
    // would crash the long-lived worker.
    child.stdin.on('error', (err) => {
      log.warn(COMPONENT, 'pacat stdin error', { error: err.message });
    });
    this.exited = new Promise((resolve) => {
      const done = (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.formatKey = null;
          this.playheadEnd = 0;
        }
        if (code !== 0 && signal !== 'SIGTERM') {
          log.error(COMPONENT, 'pacat exited', { code, signal, stderr: stderr.trim().slice(0, 300) });
        } else {
          log.info(COMPONENT, 'pacat exited', { code, signal });
        }
        resolve();
      };
      child.on('error', (err) => {
        log.error(COMPONENT, 'pacat spawn failed', { error: err.message });
        done(null, null);
      });
      child.on('close', done);
    });
    this.child = child;
    this.formatKey = `${sampleRate}/${channels}`;
    this.playheadEnd = 0;
    log.info(COMPONENT, 'pacat started', { sampleRate, channels, pid: child.pid });
  }

  /**
   * @param {Buffer} pcm 16-bit LE interleaved, already trimmed + gap
   * @param {{ sampleRate: number, channels: number }} format
   * @returns {Promise<{ killed: boolean, started: boolean }>}
   *   killed: the stream died while this chunk was pending.
   *   started: by the estimate, the chunk had begun playing when that happened.
   *   (The estimate runs ahead of what is heard, so !started is reliable.)
   */
  async play(pcm, { sampleRate, channels }) {
    if (this.child && this.formatKey !== `${sampleRate}/${channels}`) {
      log.info(COMPONENT, 'Format changed, reopening stream', { from: this.formatKey, to: `${sampleRate}/${channels}` });
      this.close();
    }
    if (!this.child) this.#open(sampleRate, channels);

    const child = this.child;
    const exited = this.exited;
    const durationMs = (pcm.length / (2 * channels * sampleRate)) * 1000;
    const start = Math.max(this.now(), this.playheadEnd);
    this.playheadEnd = start + durationMs;
    const end = this.playheadEnd;

    child.stdin.write(pcm);

    let dead = false;
    await Promise.race([
      this.sleep(Math.max(0, end - this.leadMs - this.now())),
      exited.then(() => { dead = true; }),
    ]);
    if (dead || child.exitCode !== null || child.signalCode !== null) {
      return { killed: true, started: this.now() >= start };
    }
    return { killed: false, started: true };
  }

  /** Let pacat play what it has, then exit. */
  close() {
    if (!this.child) return;
    this.child.stdin.end();
    this.child = null;
    this.formatKey = null;
    this.playheadEnd = 0;
  }

  /** Stop immediately, dropping buffered audio. */
  kill() {
    if (!this.child) return;
    this.child.kill('SIGTERM');
    this.child = null;
    this.formatKey = null;
    this.playheadEnd = 0;
  }
}
