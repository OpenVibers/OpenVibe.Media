'use strict';
/**
 * Frame sampling benchmarks (plan-frames-1217.md open item: measure CPU, storage and frame
 * coverage per stream-hour): aggregates measured per-stream rows only, never invents numbers.
 *
 * Rows: { origin?, media_ms, expected_frames, kept_frames, bytes, cpu_ms?, deduped_frames? }
 *   - media_ms must be > 0, expected_frames > 0, kept_frames <= expected_frames, bytes >= 0;
 *   - cpu_ms and deduped_frames are optional per row; a measure no row carries is null;
 *   - malformed rows are counted as skipped (kept_frames > expected_frames is rejected, never clamped).
 *
 * Report (overall and per origin, first-seen order, at most 30 origins):
 *   streams, media_hours, expected_frames, kept_frames, expected_frames_per_stream_hour,
 *   frames_per_stream_hour, coverage (kept / expected, 4 dp), coverage_p50 / coverage_p95,
 *   bytes_per_stream_hour, cpu_ms_per_frame (cpu-measured rows' CPU ms over their kept frames),
 *   deduped_frames, dedupe_ratio (deduped / (kept + deduped)), all rounded deterministically.
 * Bounded at 5,000 rows and 30 origins; non-arrays throw TypeError, over-bound throws RangeError.
 * The same rules as Media's server/objects/benchmarks.js and AI's speech benchmark.
 */
const MAX_ROWS = 5000;
const MAX_ORIGINS = 30;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;

function intNum(v, { min = 0 } = {}) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    if (typeof v === 'string' && !/^-?\d+$/.test(v.trim())) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return null;
    return n;
}
function num(v, { min = 0 } = {}) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? n : null;
}
const round = (n, digits = 4) => Number.isFinite(n) ? Math.round(n * 10 ** digits) / 10 ** digits : null;
const hours = (ms) => ms / 3_600_000;
function percentile(values, p) {
    const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function emptyBucket() {
    return {
        streams: 0, media_ms: 0, expected: 0, kept: 0, bytes: 0,
        cpu_ms: 0, cpu_kept: 0, cpu_rows: 0,
        deduped: 0, dedupe_rows: 0, dedupe_kept: 0,
        coverages: [],
    };
}

function addValid(bucket, row, v) {
    bucket.streams++;
    bucket.media_ms += v.media;
    bucket.expected += v.expected;
    bucket.kept += v.kept;
    bucket.bytes += v.bytes;
    bucket.coverages.push(round(v.kept / v.expected, 6));
    if (v.cpu != null) { bucket.cpu_ms += v.cpu; bucket.cpu_kept += v.kept; bucket.cpu_rows++; }
    if (v.deduped != null) { bucket.deduped += v.deduped; bucket.dedupe_rows++; bucket.dedupe_kept += v.kept; }
}

function view(bucket) {
    const mediaHours = bucket.media_ms > 0 ? hours(bucket.media_ms) : 0;
    const hasKept = bucket.streams > 0;
    const dedupeBase = bucket.dedupe_rows ? bucket.dedupe_kept + bucket.deduped : 0;
    return {
        streams: bucket.streams,
        media_hours: hasKept ? round(mediaHours, 4) : null,
        expected_frames: hasKept ? bucket.expected : null,
        kept_frames: hasKept ? bucket.kept : null,
        expected_frames_per_stream_hour: mediaHours > 0 ? round(bucket.expected / mediaHours, 3) : null,
        frames_per_stream_hour: mediaHours > 0 ? round(bucket.kept / mediaHours, 3) : null,
        coverage: bucket.expected > 0 ? round(bucket.kept / bucket.expected, 4) : null,
        coverage_p50: percentile(bucket.coverages, 50),
        coverage_p95: percentile(bucket.coverages, 95),
        bytes: hasKept ? bucket.bytes : null,
        bytes_per_stream_hour: mediaHours > 0 ? round(bucket.bytes / mediaHours, 0) : null,
        cpu_ms_per_frame: bucket.cpu_rows > 0 && bucket.cpu_kept > 0 ? round(bucket.cpu_ms / bucket.cpu_kept, 3) : null,
        cpu_ms_per_stream_hour: bucket.cpu_rows > 0 && mediaHours > 0 ? round(bucket.cpu_ms / mediaHours, 3) : null,
        deduped_frames: bucket.dedupe_rows > 0 ? bucket.deduped : null,
        dedupe_ratio: bucket.dedupe_rows > 0 && dedupeBase > 0 ? round(bucket.deduped / dedupeBase, 4) : null,
    };
}

function frameCoverageBenchmark(rows) {
    if (!Array.isArray(rows)) throw new TypeError('frame coverage rows must be an array');
    if (rows.length > MAX_ROWS) throw new RangeError(`frame coverage rows are bounded at ${MAX_ROWS}`);
    const total = emptyBucket();
    const origins = new Map();
    let skipped = 0;
    for (const row of rows) {
        if (!row || typeof row !== 'object') { skipped++; continue; }
        const media = num(row.media_ms, { min: 1 });
        const expected = intNum(row.expected_frames, { min: 1 });
        const kept = intNum(row.kept_frames, { min: 0 });
        const bytes = intNum(row.bytes, { min: 0 });
        const cpu = row.cpu_ms == null ? null : intNum(row.cpu_ms, { min: 0 });
        const deduped = row.deduped_frames == null ? null : intNum(row.deduped_frames, { min: 0 });
        if (media == null || expected == null || kept == null || bytes == null
            || (row.cpu_ms != null && cpu == null) || (row.deduped_frames != null && deduped == null)
            || kept > expected) { skipped++; continue; }
        const v = { media, expected, kept, bytes, cpu, deduped };
        addValid(total, row, v);
        const rawOrigin = row.origin;
        if (rawOrigin != null && typeof rawOrigin !== 'string') { skipped++; continue; }
        const origin = String(rawOrigin || 'unknown').trim().slice(0, 40) || 'unknown';
        if (!origins.has(origin)) {
            if (origins.size >= MAX_ORIGINS) continue;
            origins.set(origin, emptyBucket());
        }
        addValid(origins.get(origin), row, v);
    }
    return {
        skipped,
        ...view(total),
        origins: [...origins.entries()].map(([origin, bucket]) => ({ origin, ...view(bucket) })),
    };
}

function recordFrameBenchmarks({ rows = [], at = null } = {}) {
    const when = at != null && ISO_RE.test(String(at)) ? String(at) : new Date().toISOString();
    const report = frameCoverageBenchmark(rows);
    return { recorded_at: when, samples: report.streams, ...report };
}

module.exports = { frameCoverageBenchmark, recordFrameBenchmarks, MAX_ROWS, MAX_ORIGINS };
