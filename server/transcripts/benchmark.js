'use strict';
/**
 * Transcript benchmark (plan-media-brain item 161, Media side): measures what Media's transcript
 * pipeline serves for a set of authorised objects — read latency, availability of the owning app's
 * transcript source, and the size of each representation (JSON, WebVTT, SubRip) and how much of the
 * audio is speech — without inventing a number when a read fails or a track is missing.
 *
 * The speech engines themselves belong to the owning app / OpenVibe.AI and are benchmarked there
 * (OpenVibe.AI docs/speech-benchmark.md). This module records Media's half of a production run:
 * the normalized documents and formats that come back from GET /v1/transcripts/:objectId.
 */

const MAX_OBJECTS = 20;
const MAX_BYTES = 32 * 1024 * 1024;
const round = (n, digits = 3) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

function percentile(values, p) {
    const list = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!list.length) return null;
    const pct = Math.min(100, Math.max(0, Number(p) || 0));
    return list[Math.min(list.length - 1, Math.max(0, Math.ceil((pct / 100) * list.length) - 1))];
}

function countWords(text) {
    const m = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu);
    return m ? m.length : 0;
}

/**
 * Measure one transcript document and its serialized formats.
 * doc is the normalized transcript (segments, sound_events, duration_ms, text, language);
 * formats is { vtt?, srt? } produced by the transcript routes for the same document.
 */
function transcriptMetrics(doc, { formats = {}, readMs = null } = {}) {
    const segments = Array.isArray(doc && doc.segments) ? doc.segments : [];
    const sounds = Array.isArray(doc && doc.sound_events) ? doc.sound_events : [];
    const speechMs = segments.reduce((sum, s) => {
        const start = Number(s.start_ms), end = Number(s.end_ms);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return sum;
        return sum + (end - start);
    }, 0);
    const durationMs = Number(doc && doc.duration_ms);
    const jsonBytes = doc ? Buffer.byteLength(JSON.stringify(doc)) : null;
    const vttBytes = typeof formats.vtt === 'string' ? Buffer.byteLength(formats.vtt) : null;
    const srtBytes = typeof formats.srt === 'string' ? Buffer.byteLength(formats.srt) : null;
    const all = [jsonBytes, vttBytes, srtBytes].filter((n) => n != null);
    if (all.some((n) => n > MAX_BYTES)) throw new RangeError('transcript representation is larger than the benchmark cap');
    const words = countWords(doc && (doc.text || segments.map((s) => s.text).join(' ')));
    const covered = durationMs > 0 && speechMs > 0 ? Math.min(1, speechMs / durationMs) : null;
    return {
        object_id: doc && doc.object_id ? String(doc.object_id) : null,
        kind: doc && doc.kind ? String(doc.kind) : null,
        language: doc && doc.language ? String(doc.language) : null,
        duration_ms: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null,
        segments: segments.length,
        sound_events: sounds.length,
        words,
        speech_share: covered == null ? null : round(covered, 4),
        bytes: { json: jsonBytes || null, vtt: vttBytes, srt: srtBytes },
        read_ms: readMs != null && Number.isFinite(Number(readMs)) && Number(readMs) >= 0 ? round(Number(readMs), 3) : null,
    };
}

/**
 * Measure a batch of objects. read(objectId) returns { doc, formats?, readMs? } or throws (404,
 * 503, …). Failures are counted, never replaced with an empty transcript; aggregate latency and
 * availability are null without observations.
 */
async function runTranscriptBenchmark({ objectIds, read, now = Date.now, maxObjects = MAX_OBJECTS } = {}) {
    if (!Array.isArray(objectIds) || !objectIds.length) throw new TypeError('objectIds must be a non-empty array');
    if (objectIds.length > maxObjects) throw new RangeError(`at most ${maxObjects} objects`);
    if (typeof read !== 'function') throw new TypeError('read must be a function');
    const results = [];
    for (const objectId of [...new Set(objectIds.map(String))]) {
        const started = Number(now());
        try {
            const got = await read(objectId);
            const elapsed = Math.max(0, Number(now()) - started);
            const doc = got && got.doc ? got.doc : got;
            if (!doc || typeof doc !== 'object') throw new Error('no transcript document');
            const metrics = transcriptMetrics(doc, { formats: (got && got.formats) || {}, readMs: elapsed });
            results.push({ object_id: objectId, ok: true, ...metrics });
        } catch (err) {
            const status = err && err.status ? Number(err.status) : null;
            results.push({ object_id: objectId, ok: false, status, error: String((err && err.message) || err).slice(0, 200) });
        }
    }
    const ok = results.filter((r) => r.ok);
    const latencies = ok.map((r) => (r.read_ms == null ? null : r.read_ms)).filter((n) => n !== null);
    const totals = ok.reduce((acc, r) => ({
        words: acc.words + (r.words || 0),
        pauses: acc.pauses,
        json: acc.json + ((r.bytes && r.bytes.json) || 0),
        vtt: acc.vtt + ((r.bytes && r.bytes.vtt) || 0),
        srt: acc.srt + ((r.bytes && r.bytes.srt) || 0),
    }), { words: 0, pauses: 0, json: 0, vtt: 0, srt: 0 });
    return {
        generated_at: new Date(Number(now())).toISOString(),
        objects: results.length,
        succeeded: ok.length,
        failed: results.length - ok.length,
        availability: results.length ? round(ok.length / results.length, 4) : null,
        latency: { samples: latencies.length, p50_ms: latencies.length ? round(percentile(latencies, 50), 3) : null, p95_ms: latencies.length ? round(percentile(latencies, 95), 3) : null },
        totals,
        results,
    };
}

module.exports = { MAX_OBJECTS, transcriptMetrics, runTranscriptBenchmark, percentile, countWords };
