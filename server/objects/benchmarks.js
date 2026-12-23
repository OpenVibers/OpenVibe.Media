'use strict';
/**
 * Pipeline benchmarks for Media objects (media brain item 165): backfill, compute and storage,
 * recorded from measured observations only.
 *
 * Observation rules: every
 * number comes from an observation the caller hands in; a measure with no successful observation
 * is null, never 0; a failed backfill row counts against availability and contributes no
 * throughput; rows without valid finite measures are counted as skipped, never invented. Every
 * loop is bounded (5,000 rows, 50 stages/kinds) and outputs are rounded deterministically.
 *
 * Measurements are strictly numbers (no coercion of strings, arrays or booleans): a numeric 0 is
 * a measured zero and stays 0, while a missing/null optional measure stays null. Invalid values
 * (wrong type, negative, NaN/Infinity, beyond Number.MAX_SAFE_INTEGER or overflowing an
 * aggregate) reject the whole row as skipped. Backfill needs a positive wall time so neither
 * throughput is infinite or zero-wall.
 *
 * Rows that identify a Media object (`object_id`, or `media_id`/`objectId`/`mediaId`) share its
 * media duration: per bucket the duration is counted once per object (its largest recorded
 * duration), so stages of one object and storage artifacts (original, frames, thumbnails, …) do
 * not multiply unique media hours. Compute and storage rows without an id share one default
 * media series; in backfill an id-less row is its own series (media and wall add up).
 *
 *   backfill(rows)  rows { media_ms, wall_ms, ok?, object_id? } -> media hours per wall hour,
 *                   wall ms per media hour, wall p50/p95 per object, availability
 *   compute(rows)   rows { media_ms, cpu_ms?, gpu_ms?, wall_ms?, stage?, object_id? } -> per-media-
 *                   hour CPU/GPU/wall milliseconds overall and per stage; each measure divides by
 *                   the media duration of the rows that actually measured that measure
 *   storage(rows)   rows { media_ms, bytes, kind?, object_id? } -> bytes per media hour overall and
 *                   per kind; artifact rows for one object do not multiply its media hours
 *   record({ backfill, compute, storage, at? }) -> { recorded_at, backfill, compute, storage, samples }
 */
const MAX_ROWS = 5000;
const MAX_STAGES = 50;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const HOUR_MS = 3_600_000;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;

function num(value, { min = 0 } = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (value < min || value > MAX_SAFE) return null;
    return value === 0 ? 0 : value;
}
function optionalNum(row, key, opts = {}) {
    if (!Object.prototype.hasOwnProperty.call(row, key) || row[key] == null) {
        return { seen: false, value: null, invalid: false };
    }
    const value = num(row[key], opts);
    return { seen: true, value, invalid: value == null };
}
function round(n, digits = 6) {
    if (!Number.isFinite(n)) return null;
    const out = Number(n.toFixed(digits));
    return Number.isFinite(out) ? (out === 0 ? 0 : out) : null;
}
function ratio(numerator, denominator, digits) {
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
    const raw = numerator / denominator;
    if (!Number.isFinite(raw) || raw > MAX_SAFE) return null;
    const out = round(raw, digits);
    return out != null && Math.abs(out) <= MAX_SAFE ? out : null;
}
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
const hours = (ms) => ms / HOUR_MS;

function daysInMonth(year, month) {
    if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    return [4, 6, 9, 11].includes(month) ? 30 : 31;
}
function validTimestamp(value) {
    if (typeof value !== 'string') return false;
    const m = RFC3339_RE.exec(value);
    if (!m) return false;
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
        || hour > 23 || minute > 59 || second > 59) return false;
    if (m[9] !== undefined) {
        const offH = Number(m[9]), offM = Number(m[10]);
        if (offH > 23 || offM > 59) return false;
    }
    return Number.isFinite(Date.parse(value));
}

function identityOf(row) {
    const raw = row.object_id ?? row.media_id ?? row.objectId ?? row.mediaId ?? row.media_object_id;
    return typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
}
function planMedia(map, currentMs, key, mediaMs) {
    const prev = map.get(key) || 0;
    const next = Math.max(prev, mediaMs);
    const total = currentMs + (next - prev);
    if (!Number.isFinite(total) || total > MAX_SAFE) return null;
    return { total, next };
}
function commitMedia(map, key, mediaMs, plan) {
    if (mediaMs > (map.get(key) || 0)) map.set(key, mediaMs);
    return plan.total;
}

/** Backfill throughput: successful rows only, failures count against availability. */
function backfillBenchmark(rows) {
    const list = rowsOf(rows, 'backfill');
    const mediaMap = new Map();
    const wallMap = new Map();
    const unkeyedWalls = [];
    let succeeded = 0, failed = 0, skipped = 0;
    let mediaMsTotal = 0;
    let wallMsTotal = 0;
    for (const row of list) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) { skipped++; continue; }
        if (row.ok !== undefined && row.ok !== null && typeof row.ok !== 'boolean') { skipped++; continue; }
        if (row.ok === false) {
            let valid = true;
            for (const [key, min] of [['media_ms', 1], ['wall_ms', 1]]) {
                if (Object.prototype.hasOwnProperty.call(row, key) && row[key] != null && num(row[key], { min }) == null) valid = false;
            }
            if (!valid) { skipped++; continue; }
            failed++;
            continue;
        }
        const m = num(row.media_ms, { min: 1 });
        const w = num(row.wall_ms, { min: 1 });
        if (m == null || w == null) { skipped++; continue; }
        const key = identityOf(row);
        if (key === '') {
            // Rows without an id are distinct media series: sum them (no dedup).
            const nextMedia = mediaMsTotal + m;
            const nextWall = wallMsTotal + w;
            if (!Number.isFinite(nextMedia) || nextMedia > MAX_SAFE || !Number.isFinite(nextWall) || nextWall > MAX_SAFE) { skipped++; continue; }
            mediaMsTotal = nextMedia;
            wallMsTotal = nextWall;
            unkeyedWalls.push(w);
            succeeded++;
            continue;
        }
        const plan = planMedia(mediaMap, mediaMsTotal, key, m);
        if (!plan) { skipped++; continue; }
        const prevWall = wallMap.get(key) || 0;
        const nextWallForObject = Math.max(prevWall, w);
        const nextWallTotal = wallMsTotal + (nextWallForObject - prevWall);
        if (!Number.isFinite(nextWallTotal) || nextWallTotal > MAX_SAFE) { skipped++; continue; }
        if (nextWallForObject > prevWall) wallMap.set(key, nextWallForObject);
        mediaMap.set(key, Math.max(mediaMap.get(key) || 0, m));
        mediaMsTotal = plan.total;
        wallMsTotal = nextWallTotal;
        succeeded++;
    }
    const mediaMs = mediaMsTotal;
    const wallMs = wallMsTotal;
    const wallPerObject = [...wallMap.values(), ...unkeyedWalls];
    const attempts = succeeded + failed;
    return {
        attempts, succeeded, failed, skipped,
        availability: attempts ? round(succeeded / attempts, 4) : null,
        media_hours: succeeded && mediaMs > 0 ? round(hours(mediaMs), 4) : null,
        wall_hours: succeeded ? round(hours(wallMs), 4) : null,
        media_hours_per_wall_hour: succeeded && wallMs > 0 ? ratio(mediaMs, wallMs, 4) : null,
        wall_ms_per_media_hour: succeeded && mediaMs > 0 ? ratio(wallMs, hours(mediaMs), 3) : null,
        wall_p50_ms: percentile(wallPerObject, 50),
        wall_p95_ms: percentile(wallPerObject, 95),
    };
}

function emptyMeasure() {
    return { sum: 0, media: new Map(), mediaMs: 0, has: false };
}
function emptyComputeBucket() {
    return {
        rows: 0, media: new Map(), mediaMs: 0,
        cpu: emptyMeasure(), gpu: emptyMeasure(), wall: emptyMeasure(),
    };
}
function planMeasure(measure, key, mediaMs, value) {
    const sum = measure.sum + value;
    if (!Number.isFinite(sum) || sum > MAX_SAFE) return null;
    const media = planMedia(measure.media, measure.mediaMs, key, mediaMs);
    if (!media) return null;
    return { sum, media };
}
function commitMeasure(measure, key, mediaMs, value, plan) {
    measure.sum = plan.sum;
    measure.mediaMs = commitMedia(measure.media, key, mediaMs, plan.media);
    measure.has = true;
}
function planComputeRow(bucket, key, mediaMs, measures) {
    const media = planMedia(bucket.media, bucket.mediaMs, key, mediaMs);
    if (!media) return null;
    const plans = { media };
    for (const name of ['cpu', 'gpu', 'wall']) {
        const m = measures[name];
        if (!m.seen) continue;
        const plan = planMeasure(bucket[name], key, mediaMs, m.value);
        if (!plan) return null;
        plans[name] = plan;
    }
    return plans;
}
function commitComputeRow(bucket, key, mediaMs, measures, plans) {
    bucket.rows++;
    bucket.mediaMs = commitMedia(bucket.media, key, mediaMs, plans.media);
    for (const name of ['cpu', 'gpu', 'wall']) {
        if (measures[name].seen) commitMeasure(bucket[name], key, mediaMs, measures[name].value, plans[name]);
    }
}
/** Compute per media hour (CPU, GPU and wall milliseconds) overall and per stage. */
function computeBenchmark(rows, { stage = null } = {}) {
    const list = rowsOf(rows, 'compute');
    const stages = new Map();
    const total = emptyComputeBucket();
    let skipped = 0;
    for (const row of list) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) { skipped++; continue; }
        const m = num(row.media_ms, { min: 1 });
        if (m == null) { skipped++; continue; }
        const measures = {
            cpu: optionalNum(row, 'cpu_ms'),
            gpu: optionalNum(row, 'gpu_ms'),
            wall: optionalNum(row, 'wall_ms'),
        };
        if (measures.cpu.invalid || measures.gpu.invalid || measures.wall.invalid) { skipped++; continue; }
        if (!measures.cpu.seen && !measures.gpu.seen && !measures.wall.seen) { skipped++; continue; }
        const key = identityOf(row);
        const name = String(stage || row.stage || row.kind || 'all').slice(0, 40) || 'unknown';
        const existingStage = stages.get(name) || null;
        const stageEntry = existingStage || (stages.size < MAX_STAGES ? { stage: name, ...emptyComputeBucket() } : null);
        const totalPlan = planComputeRow(total, key, m, measures);
        if (!totalPlan) { skipped++; continue; }
        const stagePlan = stageEntry ? planComputeRow(stageEntry, key, m, measures) : null;
        if (stageEntry && !stagePlan) { skipped++; continue; }
        commitComputeRow(total, key, m, measures, totalPlan);
        if (stageEntry) {
            if (!existingStage) stages.set(name, stageEntry);
            commitComputeRow(stageEntry, key, m, measures, stagePlan);
        }
    }
    const view = (x) => ({
        ...(x.stage !== undefined ? { stage: x.stage } : {}),
        rows: x.rows, media_hours: x.rows ? round(hours(x.mediaMs), 4) : null,
        cpu_ms_per_media_hour: x.cpu.has && x.cpu.mediaMs > 0 ? ratio(x.cpu.sum, hours(x.cpu.mediaMs), 3) : null,
        gpu_ms_per_media_hour: x.gpu.has && x.gpu.mediaMs > 0 ? ratio(x.gpu.sum, hours(x.gpu.mediaMs), 3) : null,
        wall_ms_per_media_hour: x.wall.has && x.wall.mediaMs > 0 ? ratio(x.wall.sum, hours(x.wall.mediaMs), 3) : null,
    });
    return {
        rows: total.rows, skipped,
        ...view(total),
        stages: [...stages.values()].map((x) => view(x)),
    };
}

function emptyStorageBucket() {
    return { rows: 0, media: new Map(), mediaMs: 0, bytes: 0 };
}
function planStorageRow(bucket, key, mediaMs, bytes) {
    const media = planMedia(bucket.media, bucket.mediaMs, key, mediaMs);
    if (!media) return null;
    const totalBytes = bucket.bytes + bytes;
    if (!Number.isFinite(totalBytes) || totalBytes > MAX_SAFE) return null;
    return { media, bytes: totalBytes };
}
function commitStorageRow(bucket, key, mediaMs, bytes, plan) {
    bucket.rows++;
    bucket.mediaMs = commitMedia(bucket.media, key, mediaMs, plan.media);
    bucket.bytes = plan.bytes;
}

/** Storage in bytes per media hour, overall and per kind (first-seen order). */
function storageBenchmark(rows) {
    const list = rowsOf(rows, 'storage');
    const kinds = new Map();
    const total = emptyStorageBucket();
    let skipped = 0;
    for (const row of list) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) { skipped++; continue; }
        const m = num(row.media_ms, { min: 1 });
        const b = num(row.bytes, { min: 0 });
        if (m == null || b == null) { skipped++; continue; }
        const key = identityOf(row);
        const kindName = String(row.kind || 'unknown').slice(0, 40);
        const existingKind = kinds.get(kindName) || null;
        const kindEntry = existingKind || (kinds.size < MAX_STAGES ? { kind: kindName, ...emptyStorageBucket() } : null);
        const totalPlan = planStorageRow(total, key, m, b);
        if (!totalPlan) { skipped++; continue; }
        const kindPlan = kindEntry ? planStorageRow(kindEntry, key, m, b) : null;
        if (kindEntry && !kindPlan) { skipped++; continue; }
        commitStorageRow(total, key, m, b, totalPlan);
        if (kindEntry) {
            if (!existingKind) kinds.set(kindName, kindEntry);
            commitStorageRow(kindEntry, key, m, b, kindPlan);
        }
    }
    const view = (x) => ({
        rows: x.rows, bytes: x.rows ? x.bytes : null,
        media_hours: x.rows ? round(hours(x.mediaMs), 4) : null,
        bytes_per_media_hour: x.rows && x.mediaMs > 0 ? ratio(x.bytes, hours(x.mediaMs), 0) : null,
    });
    const overall = view(total);
    return {
        rows: total.rows, skipped, total_bytes: overall.bytes,
        media_hours: overall.media_hours,
        bytes_per_media_hour: overall.bytes_per_media_hour,
        kinds: [...kinds.values()].map((k) => ({ kind: k.kind, ...view(k) })),
    };
}

function recordBenchmarks({ backfill = [], compute = [], storage = [], at = null } = {}) {
    if (at != null && !validTimestamp(at)) {
        throw new TypeError('recordBenchmarks: at must be a valid RFC 3339 timestamp');
    }
    const when = at == null ? new Date().toISOString() : at;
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
