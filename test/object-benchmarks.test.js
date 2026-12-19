'use strict';
// Pipeline benchmarks (media brain item 165, Media slice): backfill, compute and storage summary
// math only from measured observations, nulls where nothing was measured, failure/skip rules,
// bounds, and the openvibe-sdk/data-rights scan of the module.
const assert = require('assert');
const path = require('path');
const rights = require('openvibe-sdk/data-rights');
const bm = require('../server/objects/benchmarks');

// Backfill: successful rows give throughput; the failed row counts against availability only.
const backfill = bm.backfillBenchmark([
    { media_ms: 3600000, wall_ms: 600000 },
    { media_ms: 1800000, wall_ms: 900000 },
    { media_ms: 3600000, wall_ms: 1, ok: false },
    { media_ms: 0, wall_ms: 5 },
    null,
]);
assert.strictEqual(backfill.attempts, 3);
assert.strictEqual(backfill.succeeded, 2);
assert.strictEqual(backfill.failed, 1);
assert.strictEqual(backfill.skipped, 2);
assert.strictEqual(backfill.availability, 0.6667);
assert.strictEqual(backfill.media_hours, 1.5);
assert.strictEqual(backfill.wall_hours, 0.4167);
assert.strictEqual(backfill.media_hours_per_wall_hour, 3.6);
assert.strictEqual(backfill.wall_ms_per_media_hour, 1000000);
assert.strictEqual(backfill.wall_p50_ms, 600000);
assert.strictEqual(backfill.wall_p95_ms, 900000);
const emptyBackfill = bm.backfillBenchmark([]);
assert.strictEqual(emptyBackfill.availability, null);
assert.strictEqual(emptyBackfill.media_hours_per_wall_hour, null, 'nothing measured is null, not zero');

// Compute: per media hour overall and per stage; missing measures stay null.
const compute = bm.computeBenchmark([
    { stage: 'transcribe', media_ms: 3600000, cpu_ms: 7200000, gpu_ms: 1800000, wall_ms: 900000 },
    { stage: 'frames', media_ms: 3600000, cpu_ms: 900000, gpu_ms: 0 },
    { stage: 'bad', media_ms: 0, cpu_ms: 100 },
    null,
]);
assert.strictEqual(compute.rows, 2);
assert.strictEqual(compute.skipped, 2);
assert.strictEqual(compute.media_hours, 2);
assert.strictEqual(compute.cpu_ms_per_media_hour, 4050000);
assert.strictEqual(compute.gpu_ms_per_media_hour, 900000);
assert.strictEqual(compute.wall_ms_per_media_hour, 450000, 'wall only over the row that measured it');
assert.deepStrictEqual(compute.stages.map((s) => s.stage), ['transcribe', 'frames']);
assert.strictEqual(compute.stages[0].cpu_ms_per_media_hour, 7200000);
assert.strictEqual(compute.stages[0].gpu_ms_per_media_hour, 1800000);
assert.strictEqual(compute.stages[0].wall_ms_per_media_hour, 900000);
assert.strictEqual(compute.stages[1].gpu_ms_per_media_hour, 0);
assert.strictEqual(compute.stages[1].wall_ms_per_media_hour, null);
const noCompute = bm.computeBenchmark([{ stage: 'x', media_ms: 1000 }]);
assert.strictEqual(noCompute.cpu_ms_per_media_hour, null, 'no cpu measurement: null');
assert.strictEqual(noCompute.gpu_ms_per_media_hour, null);

// Storage: bytes per media hour overall and by kind.
const storage = bm.storageBenchmark([
    { kind: 'original', media_ms: 3600000, bytes: 1073741824 },
    { kind: 'frames', media_ms: 3600000, bytes: 10485760 },
    { kind: 'frames', media_ms: 3600000, bytes: 2048 },
    { kind: 'bad', media_ms: 1000, bytes: -1 },
    null,
]);
assert.strictEqual(storage.rows, 3);
assert.strictEqual(storage.skipped, 2);
assert.strictEqual(storage.total_bytes, 1084229632);
assert.strictEqual(storage.media_hours, 3);
assert.strictEqual(storage.bytes_per_media_hour, 361409877);
assert.deepStrictEqual(storage.kinds.map((k) => k.kind), ['original', 'frames']);
assert.strictEqual(storage.kinds[0].bytes_per_media_hour, 1073741824);
assert.strictEqual(storage.kinds[1].bytes, 10487808);
assert.strictEqual(storage.kinds[1].bytes_per_media_hour, 5243904);
const noStorage = bm.storageBenchmark([]);
assert.strictEqual(noStorage.total_bytes, null);
assert.strictEqual(noStorage.bytes_per_media_hour, null);

// recordBenchmarks joins the three with a timestamp and sample count.
const rec = bm.recordBenchmarks({ backfill: [{ media_ms: 3600000, wall_ms: 120000 }], compute: [{ media_ms: 3600000, cpu_ms: 1000 }], storage: [{ media_ms: 3600000, bytes: 100 }], at: '2026-12-19T15:00:00.000Z' });
assert.strictEqual(rec.recorded_at, '2026-12-19T15:00:00.000Z');
assert.strictEqual(rec.backfill.media_hours_per_wall_hour, 30);
assert.strictEqual(rec.samples, 3);
assert.ok(Number.isFinite(Date.parse(bm.recordBenchmarks({}).recorded_at)));

// Bounds: non-arrays throw, over 5,000 rows throws, stage/kinds are capped.
assert.throws(() => bm.backfillBenchmark(null), TypeError);
assert.throws(() => bm.computeBenchmark({}), TypeError);
assert.throws(() => bm.storageBenchmark('x'), TypeError);
assert.throws(() => bm.backfillBenchmark(Array.from({ length: 5001 }, () => ({}))), RangeError);
const manyStages = bm.computeBenchmark(Array.from({ length: 60 }, (_, i) => ({ stage: `s${i}`, media_ms: 1000, cpu_ms: 1 })));
assert.strictEqual(manyStages.stages.length, 50);
assert.strictEqual(manyStages.rows, 60, 'totals still count rows past the stage cap');
const manyKinds = bm.storageBenchmark(Array.from({ length: 60 }, (_, i) => ({ kind: `k${i}`, media_ms: 1000, bytes: 1 })));
assert.strictEqual(manyKinds.kinds.length, 50);

// openvibe-sdk/data-rights: the module names no outside host without a terms entry.
assert.deepStrictEqual(rights.scan({ root: path.join(__dirname, '..'), dirs: ['server/objects/benchmarks.js'], ignore: [/openvibe\./] }), []);
console.log('object-benchmarks: backfill throughput/availability, compute per media hour by stage, storage per media hour by kind, null-when-absent, bounds, data-rights scan clean');
