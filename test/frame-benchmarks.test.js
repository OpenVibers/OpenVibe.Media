'use strict';
// Frame sampling benchmarks (plan-frames-1217.md pick): per-stream-hour coverage, CPU and storage
// from measured rows only, null where a measure is absent, malformed rows skipped (never clamped),
// bounds, and the data-rights scan of the module.
const assert = require('assert');
const path = require('path');
const rights = require('openvibe-sdk/data-rights');
const bm = require('../server/frames/benchmarks');

// Two streams (one live, one video) and malformed rows that must be skipped, not clamped.
const rows = [
    { origin: 'live', media_ms: 3600000, expected_frames: 720, kept_frames: 600, bytes: 12000000, cpu_ms: 60000, deduped_frames: 120 },
    { origin: 'video', media_ms: 3600000, expected_frames: 720, kept_frames: 480, bytes: 9600000, cpu_ms: 48000, deduped_frames: 240 },
    null,
    { origin: 'live', media_ms: 0, expected_frames: 10, kept_frames: 5, bytes: 1 },
    { origin: 'live', media_ms: 1000, expected_frames: 10, kept_frames: 11, bytes: 1 }, // kept > expected is invalid
    { origin: 'live', media_ms: 1000, expected_frames: 10, kept_frames: 5, bytes: -1 },
    { origin: 'video', media_ms: 1000, expected_frames: 10, kept_frames: 5, bytes: 10, cpu_ms: 'x' },
];
const out = bm.frameCoverageBenchmark(rows);
assert.strictEqual(out.skipped, 5);
assert.strictEqual(out.streams, 2);
assert.strictEqual(out.media_hours, 2);
assert.strictEqual(out.expected_frames, 1440);
assert.strictEqual(out.kept_frames, 1080);
assert.strictEqual(out.expected_frames_per_stream_hour, 720);
assert.strictEqual(out.frames_per_stream_hour, 540);
assert.strictEqual(out.coverage, 0.75);
assert.strictEqual(out.coverage_p50, 0.666667);
assert.strictEqual(out.coverage_p95, 0.833333);
assert.strictEqual(out.bytes, 21600000);
assert.strictEqual(out.bytes_per_stream_hour, 10800000);
assert.strictEqual(out.cpu_ms_per_frame, 100); // (60000 + 48000) / (600 + 480)
assert.strictEqual(out.cpu_ms_per_stream_hour, 54000); // 108000 CPU ms over 2 measured stream-hours
assert.strictEqual(out.deduped_frames, 360);
assert.strictEqual(out.dedupe_ratio, 0.25); // 360 / (1080 + 360)
assert.deepStrictEqual(out.origins.map((o) => o.origin), ['live', 'video']);
const live = out.origins[0], video = out.origins[1];
assert.strictEqual(live.coverage, 0.8333);
assert.strictEqual(live.frames_per_stream_hour, 600);
assert.strictEqual(live.bytes_per_stream_hour, 12000000);
assert.strictEqual(live.cpu_ms_per_frame, 100);
assert.strictEqual(live.cpu_ms_per_stream_hour, 60000);
assert.strictEqual(video.coverage, 0.6667);
assert.strictEqual(video.frames_per_stream_hour, 480);
assert.strictEqual(video.bytes_per_stream_hour, 9600000);
assert.strictEqual(video.cpu_ms_per_frame, 100);
assert.strictEqual(video.cpu_ms_per_stream_hour, 48000);

// CPU per stream-hour counts only CPU-measured rows: all, some, none, and measured zero, overall and per origin.
const cpuMix = bm.frameCoverageBenchmark([
    { origin: 'a', media_ms: 3600000, expected_frames: 10, kept_frames: 10, bytes: 1, cpu_ms: 3600 },
    { origin: 'a', media_ms: 3600000, expected_frames: 10, kept_frames: 10, bytes: 1 },
    { origin: 'b', media_ms: 7200000, expected_frames: 10, kept_frames: 10, bytes: 1, cpu_ms: 7200 },
    { origin: 'c', media_ms: 3600000, expected_frames: 10, kept_frames: 10, bytes: 1, cpu_ms: 0 },
    { origin: 'd', media_ms: 3600000, expected_frames: 10, kept_frames: 10, bytes: 1 },
]);
assert.strictEqual(cpuMix.media_hours, 6);
assert.strictEqual(cpuMix.cpu_ms_per_stream_hour, 2700); // 10800 ms / the 4 measured hours, not 6
assert.strictEqual(cpuMix.origins[0].cpu_ms_per_stream_hour, 3600); // one of a's two rows measured
assert.strictEqual(cpuMix.origins[1].cpu_ms_per_stream_hour, 3600);
assert.strictEqual(cpuMix.origins[2].cpu_ms_per_stream_hour, 0); // measured zero is 0, not null
assert.strictEqual(cpuMix.origins[3].cpu_ms_per_stream_hour, null); // nothing measured is null

// Fractional duration and CPU are valid measures; counts, arrays and unsafe integers are not.
const subMs = bm.frameCoverageBenchmark([
    { origin: 'tiny', media_ms: 0.75, expected_frames: 1, kept_frames: 1, bytes: 1, cpu_ms: 0.5 },
    { origin: 'tiny', media_ms: '0.75', expected_frames: 1, kept_frames: 1, bytes: 1 },
]);
assert.strictEqual(subMs.streams, 2, 'positive sub-ms duration counts');
assert.strictEqual(subMs.skipped, 0, 'positive sub-ms duration is not skipped');

const frac = bm.frameCoverageBenchmark([{ origin: 'f', media_ms: 1800000.5, expected_frames: 10, kept_frames: 5, bytes: 10, cpu_ms: 12.5 }]);
assert.strictEqual(frac.streams, 1);
assert.strictEqual(frac.skipped, 0);
assert.strictEqual(frac.cpu_ms_per_frame, 2.5);
assert.strictEqual(frac.cpu_ms_per_stream_hour, 25);
assert.strictEqual(bm.frameCoverageBenchmark([{ origin: 's', media_ms: '1800000.5', expected_frames: '10', kept_frames: '5', bytes: '10', cpu_ms: '12.5' }]).streams, 1);

const badFields = bm.frameCoverageBenchmark([
    { origin: 'x', media_ms: [3600000], expected_frames: 10, kept_frames: 5, bytes: 10 },
    { origin: 'x', media_ms: 3600000, expected_frames: [10], kept_frames: 5, bytes: 10 },
    { origin: 'x', media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 10, cpu_ms: [5] },
    { origin: 'x', media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 9007199254740993 },
    { origin: 'x', media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 10, deduped_frames: '9007199254740993' },
    { origin: 'x', media_ms: 3600000, expected_frames: 10.5, kept_frames: 5, bytes: 10 },
    { origin: 'x', media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 10, cpu_ms: 1e300 },
]);
assert.strictEqual(badFields.skipped, 7);
assert.strictEqual(badFields.streams, 0);
assert.strictEqual(badFields.media_hours, null);

// A rejected origin is skipped before any total is touched.
const badOrigin = bm.frameCoverageBenchmark([
    { origin: 'live', media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 10 },
    { origin: ['live'], media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 10 },
    { origin: 7, media_ms: 3600000, expected_frames: 10, kept_frames: 5, bytes: 10 },
]);
assert.strictEqual(badOrigin.skipped, 2);
assert.strictEqual(badOrigin.streams, 1);
assert.strictEqual(badOrigin.media_hours, 1);
assert.strictEqual(badOrigin.kept_frames, 5);
assert.deepStrictEqual(badOrigin.origins.map((o) => o.origin), ['live']);

// Missing optional measures stay null; an empty list is all nulls, not zeros.
const noCpu = bm.frameCoverageBenchmark([{ origin: 'cam', media_ms: 1800000, expected_frames: 360, kept_frames: 300, bytes: 5000000 }]);
assert.strictEqual(noCpu.coverage, 0.8333);
assert.strictEqual(noCpu.cpu_ms_per_frame, null);
assert.strictEqual(noCpu.cpu_ms_per_stream_hour, null);
assert.strictEqual(noCpu.deduped_frames, null);
assert.strictEqual(noCpu.dedupe_ratio, null);
assert.strictEqual(noCpu.media_hours, 0.5);
assert.strictEqual(noCpu.frames_per_stream_hour, 600);
const empty = bm.frameCoverageBenchmark([]);
for (const k of ['media_hours', 'expected_frames', 'kept_frames', 'frames_per_stream_hour', 'coverage', 'coverage_p50', 'bytes', 'bytes_per_stream_hour', 'cpu_ms_per_frame', 'cpu_ms_per_stream_hour', 'deduped_frames', 'dedupe_ratio']) {
    assert.strictEqual(empty[k], null, `empty ${k} is null`);
}
assert.deepStrictEqual(empty.origins, []);

// recordFrameBenchmarks adds timestamp and sample count.
const rec = bm.recordFrameBenchmarks({ rows: [rows[0]], at: '2026-12-19T15:00:00.000Z' });
assert.strictEqual(rec.recorded_at, '2026-12-19T15:00:00.000Z');
assert.strictEqual(rec.samples, 1);
assert.strictEqual(rec.coverage, 0.8333);
assert.ok(Number.isFinite(Date.parse(bm.recordFrameBenchmarks({}).recorded_at)));
assert.strictEqual(bm.recordFrameBenchmarks({ at: '2028-02-29T12:34:56Z' }).recorded_at, '2028-02-29T12:34:56Z');
// Impossible recording dates are refused, not normalized or echoed.
for (const at of ['2026-02-30T00:00:00.000Z', '2026-02-29T00:00:00.000Z', '2026-13-01T00:00:00Z', '2026-12-19T24:00:00Z',
    '2026-12-19T15:00:00+25:00', '2026-12-19T15:00:00', 'yesterday', 20261219]) {
    assert.throws(() => bm.recordFrameBenchmarks({ at }), TypeError, `impossible date ${String(at)} is refused`);
}

// Bounds: non-array throws TypeError, >5000 rows throws RangeError, origins cap at 30 (totals still count).
assert.throws(() => bm.frameCoverageBenchmark(null), TypeError);
assert.throws(() => bm.frameCoverageBenchmark('x'), TypeError);
assert.throws(() => bm.frameCoverageBenchmark(Array.from({ length: 5001 }, () => ({}))), RangeError);
const many = bm.frameCoverageBenchmark(Array.from({ length: 40 }, (_, i) => ({ origin: `o${i}`, media_ms: 1000, expected_frames: 2, kept_frames: 1, bytes: 1 })));
assert.strictEqual(many.origins.length, 30);
assert.strictEqual(many.streams, 40, 'totals still count rows past the origin cap');

// openvibe-sdk/data-rights: the module names no outside host without a terms entry.
assert.deepStrictEqual(rights.scan({ root: path.join(__dirname, '..'), dirs: ['server/frames/benchmarks.js'], ignore: [/openvibe\./] }), []);
console.log('frame-benchmarks: per-stream-hour coverage/CPU/storage, per-origin breakdown, null-when-absent, malformed skipped not clamped, bounds, data-rights scan clean');
