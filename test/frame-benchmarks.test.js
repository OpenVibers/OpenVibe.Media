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
assert.strictEqual(out.deduped_frames, 360);
assert.strictEqual(out.dedupe_ratio, 0.25); // 360 / (1080 + 360)
assert.deepStrictEqual(out.origins.map((o) => o.origin), ['live', 'video']);
const live = out.origins[0], video = out.origins[1];
assert.strictEqual(live.coverage, 0.8333);
assert.strictEqual(live.frames_per_stream_hour, 600);
assert.strictEqual(live.bytes_per_stream_hour, 12000000);
assert.strictEqual(live.cpu_ms_per_frame, 100);
assert.strictEqual(video.coverage, 0.6667);
assert.strictEqual(video.frames_per_stream_hour, 480);
assert.strictEqual(video.bytes_per_stream_hour, 9600000);
assert.strictEqual(video.cpu_ms_per_frame, 100);

// Missing optional measures stay null; an empty list is all nulls, not zeros.
const noCpu = bm.frameCoverageBenchmark([{ origin: 'cam', media_ms: 1800000, expected_frames: 360, kept_frames: 300, bytes: 5000000 }]);
assert.strictEqual(noCpu.coverage, 0.8333);
assert.strictEqual(noCpu.cpu_ms_per_frame, null);
assert.strictEqual(noCpu.deduped_frames, null);
assert.strictEqual(noCpu.dedupe_ratio, null);
assert.strictEqual(noCpu.media_hours, 0.5);
assert.strictEqual(noCpu.frames_per_stream_hour, 600);
const empty = bm.frameCoverageBenchmark([]);
for (const k of ['media_hours', 'expected_frames', 'kept_frames', 'frames_per_stream_hour', 'coverage', 'coverage_p50', 'bytes', 'bytes_per_stream_hour', 'cpu_ms_per_frame', 'deduped_frames', 'dedupe_ratio']) {
    assert.strictEqual(empty[k], null, `empty ${k} is null`);
}
assert.deepStrictEqual(empty.origins, []);

// recordFrameBenchmarks adds timestamp and sample count.
const rec = bm.recordFrameBenchmarks({ rows: [rows[0]], at: '2026-12-19T15:00:00.000Z' });
assert.strictEqual(rec.recorded_at, '2026-12-19T15:00:00.000Z');
assert.strictEqual(rec.samples, 1);
assert.strictEqual(rec.coverage, 0.8333);
assert.ok(Number.isFinite(Date.parse(bm.recordFrameBenchmarks({}).recorded_at)));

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
