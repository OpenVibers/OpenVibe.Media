'use strict';
/**
 * Pipeline benchmarks for Media objects (media brain item 165): backfill, compute and storage,
 * recorded from measured observations only.
 *
 * The same rules as OpenVibe.AI's speech benchmark (server/speech-benchmark.js there): every
 * number comes from an observation the caller hands in; a measure with no successful observation
 * is null, never 0; a failed backfill row counts against availability and contributes no
 * throughput; rows without valid finite measures are counted as skipped, never invented. Every
 * loop is bounded (5,000 rows, 50 stages/kinds) and outputs are rounded deterministically.
 *
 *   backfill(rows)  rows { media_ms, wall_ms, ok? }  -> media hours per wall hour, wall ms per
 *                   media hour, wall p50/p95 per object, availability
 *   compute(rows)   rows { media_ms, cpu_ms?, gpu_ms?, wall_ms?, stage? } -> per-media-hour
 *                   CPU/GPU/wall milliseconds overall and per stage
 *   storage(rows)   rows { media_ms, bytes, kind? } -> bytes per media hour overall and per kind
 *   record({ backfill, compute, storage }) -> { recorded_at, backfill, compute, storage, samples }
 */
const MAX_ROWS = 5000;
const MAX_STAGES = 50;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;

function num(v, { min = 0 } = {}) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? n : null;
}
const round = (n, digits = 6) => Math.round(n * 10 ** digits) / 10 ** digits;
const rowsOf = (rows, what) => {
    if (!Array.isArray(rows)) throw new TypeError(`${what} rows must be an array`);
    if (rows.length > MAX_ROWS) throw new RangeError(`${what} rows are bounded at ${MAX_ROWS}`);
    return rows;
};
function percentile(values, p) {
    const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
const hours = (ms) => ms / 3_600_000;

/** Backfill throughput: successful rows only, failures count against availability. */
function backfillBenchmark(rows) {
    const list = rowsOf(rows, 'backfill');
    let mediaMs = 0, wallMs = 0, succeeded = 0, failed = 0, skipped = 0;
    const wallPerObject = [];
    for (const row of list) {
        if (!row || typeof row !== 'object') { skipped++; continue; }
        if (row.ok === false) { failed++; continue; }
        const m = num(row.media_ms, { min: 1 });
        const w = num(row.wall_ms, { min: 0 });
        if (m == null || w == null) { skipped++; continue; }
        succeeded++;
        mediaMs += m;
        wallMs += w;
        wallPerObject.push(w);
    }
    const attempts = succeeded + failed;
    return {
        attempts, succeeded, failed, skipped,
        availability: attempts ? round(succeeded / attempts, 4) : null,
        media_hours: succeeded && mediaMs ? round(hours(mediaMs), 4) : null,
        wall_hours: succeeded ? round(hours(wallMs), 4) : null,
        media_hours_per_wall_hour: succeeded && wallMs > 0 ? round(hours(mediaMs) / hours(wallMs), 4) : null,
        wall_ms_per_media_hour: succeeded && mediaMs > 0 ? round(wallMs / hours(mediaMs), 3) : null,
        wall_p50_ms: percentile(wallPerObject, 50),
        wall_p95_ms: percentile(wallPerObject, 95),
    };
}

function addStage(map, stage) {
    const key = String(stage || 'unknown').slice(0, 40);
    if (map.has(key)) return map.get(key);
    if (map.size >= MAX_STAGES) return null;
    const entry = { stage: key, rows: 0, media_ms: 0, cpu_ms: 0, gpu_ms: 0, wall_ms: 0, has_cpu: false, has_gpu: false, has_wall: false };
    map.set(key, entry);
    return entry;
}

/** Compute per media hour (CPU, GPU and wall milliseconds) overall and per stage. */
function computeBenchmark(rows, { stage = null } = {}) {
    const list = rowsOf(rows, 'compute');
    const stages = new Map();
    const total = { rows: 0, media_ms: 0, cpu_ms: 0, gpu_ms: 0, wall_ms: 0, has_cpu: false, has_gpu: false, has_wall: false };
    let skipped = 0;
    for (const row of list) {
        if (!row || typeof row !== 'object') { skipped++; continue; }
        const m = num(row.media_ms, { min: 1 });
        if (m == null) { skipped++; continue; }
        const cpu = num(row.cpu_ms), gpu = num(row.gpu_ms), wall = num(row.wall_ms);
        if (cpu == null && gpu == null && wall == null) { skipped++; continue; }
        const name = stage || row.stage || row.kind || 'all';
        total.rows++; total.media_ms += m;
        if (cpu != null) { total.cpu_ms += cpu; total.has_cpu = true; }
        if (gpu != null) { total.gpu_ms += gpu; total.has_gpu = true; }
        if (wall != null) { total.wall_ms += wall; total.has_wall = true; }
        const s = addStage(stages, name);
        if (!s) continue;
        s.rows++; s.media_ms += m;
        if (cpu != null) { s.cpu_ms += cpu; s.has_cpu = true; }
        if (gpu != null) { s.gpu_ms += gpu; s.has_gpu = true; }
        if (wall != null) { s.wall_ms += wall; s.has_wall = true; }
    }
    const view = (x) => ({
        ...(x.stage !== undefined ? { stage: x.stage } : {}),
        rows: x.rows, media_hours: x.media_ms > 0 ? round(hours(x.media_ms), 4) : null,
        cpu_ms_per_media_hour: x.has_cpu && x.media_ms > 0 ? round(x.cpu_ms / hours(x.media_ms), 3) : null,
        gpu_ms_per_media_hour: x.has_gpu && x.media_ms > 0 ? round(x.gpu_ms / hours(x.media_ms), 3) : null,
        wall_ms_per_media_hour: x.has_wall && x.media_ms > 0 ? round(x.wall_ms / hours(x.media_ms), 3) : null,
    });
    return {
        rows: total.rows, skipped,
        ...view(total),
        stages: [...stages.values()].map((x) => view(x)),
    };
}

/** Storage in bytes per media hour, overall and per kind (first-seen order). */
function storageBenchmark(rows) {
    const list = rowsOf(rows, 'storage');
    const kinds = new Map();
    let mediaMs = 0, bytes = 0, measured = 0, skipped = 0;
    for (const row of list) {
        if (!row || typeof row !== 'object') { skipped++; continue; }
        const m = num(row.media_ms, { min: 1 });
        const b = num(row.bytes, { min: 0 });
        if (m == null || b == null) { skipped++; continue; }
        measured++; mediaMs += m; bytes += b;
        const key = String(row.kind || 'unknown').slice(0, 40);
        if (!kinds.has(key)) {
            if (kinds.size >= MAX_STAGES) continue;
            kinds.set(key, { kind: key, rows: 0, media_ms: 0, bytes: 0 });
        }
        const k = kinds.get(key);
        k.rows++; k.media_ms += m; k.bytes += b;
    }
    return {
        rows: measured, skipped, total_bytes: measured ? bytes : null,
        media_hours: measured ? round(hours(mediaMs), 4) : null,
        bytes_per_media_hour: measured && mediaMs > 0 ? round(bytes / hours(mediaMs), 0) : null,
        kinds: [...kinds.values()].map((k) => ({
            kind: k.kind, rows: k.rows, bytes: k.bytes, media_hours: round(hours(k.media_ms), 4),
            bytes_per_media_hour: k.media_ms > 0 ? round(k.bytes / hours(k.media_ms), 0) : null,
        })),
    };
}

function recordBenchmarks({ backfill = [], compute = [], storage = [], at = null } = {}) {
    const when = at != null && ISO_RE.test(String(at)) ? String(at) : new Date().toISOString();
    const out = {
        recorded_at: when,
        backfill: backfillBenchmark(backfill),
        compute: computeBenchmark(compute),
        storage: storageBenchmark(storage),
    };
    out.samples = out.backfill.attempts + out.compute.rows + out.storage.rows;
    return out;
}

module.exports = { backfillBenchmark, computeBenchmark, storageBenchmark, recordBenchmarks, MAX_ROWS, MAX_STAGES };
