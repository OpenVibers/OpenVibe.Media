'use strict';

/**
 * OpenVibe.Media — sound peaks (media.sound-peaks@1, plan audio 1222 §3.4 and §4.2, docs/sound-peaks.md):
 *
 *   GET /v1/sounds/:objectId/peaks?level=0..3&from_ms&to_ms
 *
 * A slice of an object's waveform for drawing. The audio is decoded once to 8 kHz mono 16-bit PCM and kept in memory
 * as four fixed levels of 8-bit [min, max] pairs (20, 80, 320 and 1280 ms per point), keyed by the object and its
 * current source file, so a replaced file is decoded again. Access is the frame routes' access (the same object
 * rules, source policy and sandbox refusal) over frame objects and ready audio objects, checked before the decode and
 * again after it; a failed object lookup is a 503, never "missing". Every answer is checked
 * against the released contract before it is sent.
 */
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const contracts = require('openvibe-contracts');
const derive = require('../jobs/derive');

const SCHEMA = 'media.sound-peaks@1';
const SAMPLE_RATE = 8000;
const LEVELS_MS = [20, 80, 320, 1280];
const BASE = (SAMPLE_RATE * LEVELS_MS[0]) / 1000;   // 160 samples per level-0 point
const MAX_POINTS = 200000;                          // one answer, from the contract
const MAX_SAMPLES = 24 * 3600 * SAMPLE_RATE;        // 24 hours of audio
const DECODE_TIMEOUT_MS = 180000;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;

const peaksError = (status, code, detail) => Object.assign(new Error(detail), { status, code });

/** Folds 16-bit mono PCM chunks into level-0 [min, max] pairs, 8-bit like audiowaveform (value >> 8). */
function createLevelBuilder() {
    let data = new Int8Array(2 * 4096);
    let points = 0, inPoint = 0, min = 0, max = 0, samples = 0, carry = null;
    const flush = () => {
        if (2 * points + 2 > data.length) { const next = new Int8Array(data.length * 2); next.set(data); data = next; }
        data[2 * points] = min >> 8; data[2 * points + 1] = max >> 8;
        points++; inPoint = 0;
    };
    return {
        push(chunk) {
            let buf = carry ? Buffer.concat([carry, chunk]) : chunk;
            carry = buf.length % 2 ? buf.subarray(buf.length - 1) : null;
            if (carry) buf = buf.subarray(0, buf.length - 1);
            for (let i = 0; i < buf.length; i += 2) {
                const v = buf.readInt16LE(i);
                if (inPoint === 0) { min = v; max = v; } else { if (v < min) min = v; if (v > max) max = v; }
                inPoint++; samples++;
                if (inPoint === BASE) flush();
            }
            return samples;
        },
        finish() {
            if (inPoint > 0) flush();
            return { data: data.slice(0, 2 * points), samples };
        },
    };
}

/** The next coarser level: each point is the min of `factor` mins and the max of their maxes. */
function mergeLevel(data, factor) {
    const n = data.length / 2, out = new Int8Array(2 * Math.ceil(n / factor));
    for (let p = 0; p < n; p += factor) {
        let lo = data[2 * p], hi = data[2 * p + 1];
        for (let q = p + 1; q < Math.min(n, p + factor); q++) { if (data[2 * q] < lo) lo = data[2 * q]; if (data[2 * q + 1] > hi) hi = data[2 * q + 1]; }
        out[2 * (p / factor)] = lo; out[2 * (p / factor) + 1] = hi;
    }
    return out;
}

function levelsOf({ data, samples }) {
    const levels = [data];
    for (let i = 1; i < LEVELS_MS.length; i++) levels.push(mergeLevel(levels[i - 1], LEVELS_MS[i] / LEVELS_MS[i - 1]));
    return { levels, durationMs: Math.ceil((samples * 1000) / SAMPLE_RATE), bytes: levels.reduce((n, l) => n + l.length, 0) };
}

/** Decodes the first audio stream of a local source. No audio is a 422; any other failure is a retryable 503. */
function decodeLevels(source, { timeoutMs = DECODE_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const args = ['-nostdin', '-v', 'error', ...derive.inputArgs(source), '-i', source.input,
            '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'];
        let proc;
        try { proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch { return reject(peaksError(503, 'sounds.unavailable', 'The audio could not be decoded')); }
        const builder = createLevelBuilder();
        let stderr = '', failure = null, done = false;
        const stop = (err) => { if (!failure) failure = err; try { proc.kill('SIGKILL'); } catch { /* gone */ } };
        const timer = setTimeout(() => stop(peaksError(503, 'sounds.peaks_timeout', 'The audio took too long to decode')), timeoutMs);
        proc.stdout.on('data', (chunk) => {
            if (failure) return;
            if (builder.push(chunk) > MAX_SAMPLES) stop(peaksError(422, 'sounds.too_long', 'Peaks are made for at most 24 hours of audio'));
        });
        proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        const finish = (code) => {
            if (done) return;
            done = true; clearTimeout(timer);
            if (failure) return reject(failure);
            if (code !== 0) {
                return reject(/matches no streams|does not contain any stream/i.test(stderr)
                    ? peaksError(422, 'sounds.no_audio', 'This object has no sound')
                    : peaksError(503, 'sounds.unavailable', 'The audio could not be decoded'));
            }
            const built = builder.finish();
            // A clean exit with no samples is a source without sound, never an empty waveform.
            if (!built.samples) return reject(peaksError(422, 'sounds.no_audio', 'This object has no sound'));
            resolve(levelsOf(built));
        };
        proc.on('error', () => { if (!failure) failure = peaksError(503, 'sounds.unavailable', 'The audio could not be decoded'); finish(-1); });
        proc.on('close', finish);
    });
}

/** The answer for one window: points are snapped outward to whole buckets and stop at the end of the sound. */
function sliceOf(objectId, built, level, fromMs, toMs) {
    const bucket = LEVELS_MS[level], points = built.levels[level];
    const durationMs = built.durationMs;
    const from = fromMs == null ? 0 : fromMs;
    if (from >= durationMs) throw peaksError(400, 'sounds.invalid_request', `from_ms must be before the end of the sound (${durationMs} ms)`);
    const to = Math.min(toMs == null ? durationMs : toMs, durationMs);
    if (to <= from) throw peaksError(400, 'sounds.invalid_request', 'to_ms must be greater than from_ms');
    const start = Math.floor(from / bucket), end = Math.min(points.length / 2, Math.ceil(to / bucket));
    if (end - start > MAX_POINTS) throw peaksError(400, 'sounds.invalid_request', 'That window has too many points: ask for a higher level or a shorter window');
    return {
        schema: SCHEMA, object_id: objectId, version: 2, channels: 1, bits: 8, sample_rate: SAMPLE_RATE,
        samples_per_pixel: (SAMPLE_RATE * bucket) / 1000, bucket_ms: bucket, levels_ms: LEVELS_MS.slice(),
        from_ms: start * bucket, to_ms: Math.min(durationMs, end * bucket), length: end - start, duration_ms: durationMs,
        data: Array.from(points.subarray(2 * start, 2 * end)),
    };
}

/**
 * frames: the frame service (authorizeSound, isActiveRecordingId). Two callers of the same object and file share one
 * decode; at most `maxDecodes` run at once and `maxWaiting` wait, the rest are told to retry. A failed decode is
 * never cached.
 */
function createPeaksService({ frames, deriveJobs = derive, decode = decodeLevels, maxDecodes = 1, maxWaiting = 8, maxCacheBytes = MAX_CACHE_BYTES } = {}) {
    if (!frames) throw new Error('createPeaksService needs the frame service');
    const cache = new Map();      // object|file key -> built levels (insertion order = least recently used first)
    const inflight = new Map();   // object|file key -> the decode both callers wait for
    const waiting = [];
    let running = 0, cacheBytes = 0;

    const release = () => { running--; const next = waiting.shift(); if (next) next(); };
    const slot = () => {
        if (running < maxDecodes) { running++; return Promise.resolve(); }
        if (waiting.length >= maxWaiting) return Promise.reject(peaksError(429, 'sounds.busy', 'Peaks are being made for other sounds; retry shortly'));
        return new Promise((resolve) => waiting.push(() => { running++; resolve(); }));
    };
    const remember = (key, built) => {
        if (built.bytes > maxCacheBytes) return;
        cache.set(key, built); cacheBytes += built.bytes;
        for (const [k, v] of cache) { if (cacheBytes <= maxCacheBytes) break; cache.delete(k); cacheBytes -= v.bytes; }
    };

    // The object, its current local file and that file's identity. Unknown state is a 503, never "no sound".
    async function current(objectId, principal) {
        const obj = await frames.authorizeSound(objectId, principal);
        if (await frames.isActiveRecordingId(obj.id)) throw peaksError(409, 'sounds.recording_open', 'The recording is still running; peaks come when it ends');
        let source;
        try { source = await deriveJobs.resolveSource(obj); }
        catch { throw peaksError(503, 'sounds.unavailable', 'The sound source could not be checked'); }
        if (!source) throw peaksError(410, 'sounds.source_gone', 'The sound file is gone');
        if (source.remote) throw peaksError(409, 'sounds.peaks_cold', 'This sound is only in cloud storage; peaks are made for local files for now');
        let stat;
        try { stat = await fs.stat(source.input); } catch { throw peaksError(503, 'sounds.unavailable', 'The sound file could not be read'); }
        const key = crypto.createHash('sha256').update([obj.id, obj.app_id, obj.content_hash || '', source.input, stat.size, Math.round(stat.mtimeMs)].join('|')).digest('hex');
        return { obj, source, key };
    }

    async function build(key, source) {
        const hit = cache.get(key);
        if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
        if (inflight.has(key)) return inflight.get(key);
        const work = slot().then(() => Promise.resolve().then(() => decode(source)).finally(release));
        inflight.set(key, work);
        try {
            const built = await work;
            remember(key, built);
            return built;
        } finally {
            inflight.delete(key);
        }
    }

    // The slice and whether its sound is public: only a public sound's peaks may be kept by a shared cache.
    async function read(objectId, principal, { level = 1, fromMs = null, toMs = null } = {}) {
        if (!Number.isInteger(level) || level < 0 || level >= LEVELS_MS.length) throw peaksError(400, 'sounds.invalid_request', 'level must be 0, 1, 2 or 3');
        const before = await current(objectId, principal);
        const built = await build(before.key, before.source);
        // The object may have been hidden, deleted, made private or replaced while it was decoded: ask again.
        const after = await current(objectId, principal);
        if (after.key !== before.key) throw peaksError(503, 'sounds.source_changed', 'The sound changed while its peaks were made; retry');
        const out = sliceOf(after.obj.id, built, level, fromMs, toMs);
        const check = contracts.validate(SCHEMA, out);
        if (!check.valid) throw peaksError(503, 'sounds.unavailable', 'The peaks did not match their contract');
        return { body: out, public: after.obj.visibility === 'public' };
    }

    return { read, peaks: async (...args) => (await read(...args)).body };
}

module.exports = { createPeaksService, createLevelBuilder, mergeLevel, decodeLevels, sliceOf, peaksError, LEVELS_MS, SAMPLE_RATE };
