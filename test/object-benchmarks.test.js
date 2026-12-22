'use strict';
// Pipeline benchmarks (media brain item 165, Media slice): backfill, compute and storage summary
// math only from measured observations, nulls where nothing was measured, failure/skip rules,
// strict numbers (coerced zeros/negatives/overflow rejected, measured zero and unmeasured null
// preserved), unique media hours across stages/artifacts, timestamp validation, bounds, and the
// openvibe-sdk/data-rights scan of the module.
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

// Backfill rejects coerced values, negative measures, zero-wall (infinite/zero-throughput) rows and
// aggregates that would overflow, while a failed row still only counts against availability.
const badBackfill = bm.backfillBenchmark([
    { media_ms: '3600000', wall_ms: 600000 },
    { media_ms: 3600000, wall_ms: '600000' },
    { media_ms: 3600000, wall_ms: 0 },
    { media_ms: 3600000, wall_ms: -1 },
    { media_ms: -1, wall_ms: 600000 },
    { media_ms: Number.NaN, wall_ms: 600000 },
    { media_ms: 3600000, wall_ms: Number.POSITIVE_INFINITY },
    { media_ms: Number.MAX_VALUE, wall_ms: 1 },
    { media_ms: 3600000, wall_ms: 1, ok: 'no' },
]);
assert.strictEqual(badBackfill.succeeded, 0);
assert.strictEqual(badBackfill.failed, 0);
assert.strictEqual(badBackfill.skipped, 9);
assert.strictEqual(badBackfill.media_hours_per_wall_hour, null);
const overflowBackfill = bm.backfillBenchmark([
    { media_ms: Number.MAX_SAFE_INTEGER, wall_ms: 1 },
    { media_ms: 1, wall_ms: 1 },
]);
assert.strictEqual(overflowBackfill.succeeded, 1, 'the row that overflows the aggregate is skipped');
assert.strictEqual(overflowBackfill.skipped, 1);
assert.ok(Number.isFinite(overflowBackfill.media_hours_per_wall_hour));

// A wall total past MAX_SAFE is rejected before the row is committed: distinct objects and
// unkeyed rows sum, while a repeat of one object replaces its wall instead of adding it.
const overflowWall = bm.backfillBenchmark([
    { object_id: 'a', media_ms: 3600000, wall_ms: Number.MAX_SAFE_INTEGER },
    { object_id: 'b', media_ms: 3600000, wall_ms: 1 },
]);
assert.strictEqual(overflowWall.succeeded, 1, 'the second distinct object would overflow the wall total');
assert.strictEqual(overflowWall.skipped, 1);
assert.strictEqual(overflowWall.media_hours, 1, 'the skipped row did not add its media either');
assert.ok(Number.isFinite(overflowWall.wall_ms_per_media_hour));
const overflowUnkeyedWall = bm.backfillBenchmark([
    { media_ms: 3600000, wall_ms: Number.MAX_SAFE_INTEGER },
    { media_ms: 3600000, wall_ms: 1 },
]);
assert.strictEqual(overflowUnkeyedWall.succeeded, 1);
assert.strictEqual(overflowUnkeyedWall.skipped, 1);
assert.strictEqual(overflowUnkeyedWall.media_hours, 1);
const sameObjectWall = bm.backfillBenchmark([
    { object_id: 'a', media_ms: 3600000, wall_ms: Number.MAX_SAFE_INTEGER },
    { object_id: 'a', media_ms: 3600000, wall_ms: 1 },
]);
assert.strictEqual(sameObjectWall.succeeded, 2, 'repeating one object keeps its largest wall, not the sum');
assert.strictEqual(sameObjectWall.skipped, 0);
assert.strictEqual(sameObjectWall.wall_p95_ms, Number.MAX_SAFE_INTEGER);
assert.strictEqual(sameObjectWall.media_hours, 1, 'duplicate successes of one object count its media once');
const unkeyedCollision = bm.backfillBenchmark([
    { object_id: '__row_0', media_ms: 3600000, wall_ms: 100 },
    { media_ms: 3600000, wall_ms: 900 },
]);
assert.strictEqual(unkeyedCollision.wall_p50_ms, 100, 'id-less wall samples do not collide with a real __row_0 object');
const junkFailed = bm.backfillBenchmark([{ ok: false, media_ms: 'bad', wall_ms: -5 }, { ok: false, media_ms: 1000, wall_ms: 10 }]);
assert.strictEqual(junkFailed.failed, 1);
assert.strictEqual(junkFailed.skipped, 1);
assert.strictEqual(junkFailed.availability, 0);
const absurdBackfill = bm.backfillBenchmark([{ media_ms: 1, wall_ms: Number.MAX_SAFE_INTEGER }]);
assert.strictEqual(absurdBackfill.succeeded, 1);
assert.strictEqual(absurdBackfill.wall_ms_per_media_hour, null);
const absurdCompute = bm.computeBenchmark([{ media_ms: 1, cpu_ms: Number.MAX_SAFE_INTEGER, gpu_ms: Number.MAX_SAFE_INTEGER, wall_ms: Number.MAX_SAFE_INTEGER }]);
assert.strictEqual(absurdCompute.cpu_ms_per_media_hour, null);
assert.strictEqual(absurdCompute.gpu_ms_per_media_hour, null);
assert.strictEqual(absurdCompute.wall_ms_per_media_hour, null);
const absurdStorage = bm.storageBenchmark([{ media_ms: 1, bytes: Number.MAX_SAFE_INTEGER }]);
assert.strictEqual(absurdStorage.bytes_per_media_hour, null);

// Compute: per media hour overall and per stage; missing measures stay null.
const compute = bm.computeBenchmark([
    { stage: 'transcribe', media_ms: 3600000, cpu_ms: 7200000, gpu_ms: 1800000, wall_ms: 900000 },
    { stage: 'frames', media_ms: 3600000, cpu_ms: 900000, gpu_ms: 0 },
    { stage: 'bad', media_ms: 0, cpu_ms: 100 },
    null,
]);
assert.strictEqual(compute.rows, 2);
assert.strictEqual(compute.skipped, 2);
assert.strictEqual(compute.media_hours, 1, 'two stages of the same media do not multiply unique media hours');
assert.strictEqual(compute.cpu_ms_per_media_hour, 8100000);
assert.strictEqual(compute.gpu_ms_per_media_hour, 1800000);
assert.strictEqual(compute.wall_ms_per_media_hour, 900000, 'wall only over the media duration that measured wall');
assert.deepStrictEqual(compute.stages.map((s) => s.stage), ['transcribe', 'frames']);
assert.strictEqual(compute.stages[0].media_hours, 1);
assert.strictEqual(compute.stages[0].cpu_ms_per_media_hour, 7200000);
assert.strictEqual(compute.stages[0].gpu_ms_per_media_hour, 1800000);
assert.strictEqual(compute.stages[0].wall_ms_per_media_hour, 900000);
assert.strictEqual(compute.stages[1].cpu_ms_per_media_hour, 900000);
assert.strictEqual(compute.stages[1].gpu_ms_per_media_hour, 0);
assert.strictEqual(compute.stages[1].wall_ms_per_media_hour, null);
const noCompute = bm.computeBenchmark([{ stage: 'x', media_ms: 1000 }]);
assert.strictEqual(noCompute.cpu_ms_per_media_hour, null, 'no cpu measurement: null');
assert.strictEqual(noCompute.gpu_ms_per_media_hour, null);

// Each measurement divides by the media duration of the rows that measured it; object ids keep
// different media apart while stages of one object count its hours once.
const mixedCompute = bm.computeBenchmark([
    { object_id: 'med_a', stage: 'transcribe', media_ms: 3600000, cpu_ms: 3600000 },
    { object_id: 'med_a', stage: 'frames', media_ms: 3600000, gpu_ms: 1800000 },
    { object_id: 'med_b', stage: 'transcribe', media_ms: 1800000, wall_ms: 1800000 },
]);
assert.strictEqual(mixedCompute.rows, 3);
assert.strictEqual(mixedCompute.media_hours, 1.5, 'two objects: 1.0 h + 0.5 h unique media');
assert.strictEqual(mixedCompute.cpu_ms_per_media_hour, 3600000, 'cpu divides by the 1.0 h that measured cpu');
assert.strictEqual(mixedCompute.gpu_ms_per_media_hour, 1800000, 'gpu divides by the 1.0 h that measured gpu');
assert.strictEqual(mixedCompute.wall_ms_per_media_hour, 3600000, 'wall divides by the 0.5 h that measured wall');
const mixedTranscribe = mixedCompute.stages.find((s) => s.stage === 'transcribe');
const mixedFrames = mixedCompute.stages.find((s) => s.stage === 'frames');
assert.strictEqual(mixedTranscribe.media_hours, 1.5);
assert.strictEqual(mixedTranscribe.cpu_ms_per_media_hour, 3600000);
assert.strictEqual(mixedTranscribe.wall_ms_per_media_hour, 3600000);
assert.strictEqual(mixedTranscribe.gpu_ms_per_media_hour, null);
assert.strictEqual(mixedFrames.media_hours, 1);
assert.strictEqual(mixedFrames.gpu_ms_per_media_hour, 1800000);
assert.strictEqual(mixedFrames.cpu_ms_per_media_hour, null);

// Reject coerced zero, negative or overflowing optional measures; preserve numeric measured zero
// and unmeasured null (missing/null fields).
const strictCompute = bm.computeBenchmark([
    { media_ms: 3600000, cpu_ms: '0' },
    { media_ms: 3600000, cpu_ms: null, gpu_ms: 0 },
    { media_ms: 3600000, cpu_ms: 0.5, wall_ms: 5 },
    { media_ms: 3600000, cpu_ms: -1, wall_ms: 100 },
    { media_ms: 3600000, cpu_ms: Number.MAX_VALUE, wall_ms: 100 },
]);
assert.strictEqual(strictCompute.rows, 2);
assert.strictEqual(strictCompute.skipped, 3, 'coerced/negative/overflowing present measures skip the row');
assert.strictEqual(strictCompute.cpu_ms_per_media_hour, 0.5);
assert.strictEqual(strictCompute.gpu_ms_per_media_hour, 0, 'measured zero stays zero');
assert.strictEqual(strictCompute.wall_ms_per_media_hour, 5);
const zeroCompute = bm.computeBenchmark([{ media_ms: 3600000, cpu_ms: 0 }]);
assert.strictEqual(zeroCompute.rows, 1);
assert.strictEqual(zeroCompute.cpu_ms_per_media_hour, 0, 'a measured zero CPU rate is reported as 0, not null');
const nullCompute = bm.computeBenchmark([{ media_ms: 3600000, cpu_ms: null, wall_ms: 0 }]);
assert.strictEqual(nullCompute.cpu_ms_per_media_hour, null, 'an unmeasured null stays null');
assert.strictEqual(nullCompute.wall_ms_per_media_hour, 0);

// Storage: bytes per media hour overall and by kind; artifacts do not multiply unique media hours.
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
assert.strictEqual(storage.media_hours, 1, 'original and frames artifacts count the media duration once');
assert.strictEqual(storage.bytes_per_media_hour, 1084229632);
assert.deepStrictEqual(storage.kinds.map((k) => k.kind), ['original', 'frames']);
assert.strictEqual(storage.kinds[0].media_hours, 1);
assert.strictEqual(storage.kinds[0].bytes_per_media_hour, 1073741824);
assert.strictEqual(storage.kinds[1].bytes, 10487808);
assert.strictEqual(storage.kinds[1].media_hours, 1);
assert.strictEqual(storage.kinds[1].bytes_per_media_hour, 10487808);
const noStorage = bm.storageBenchmark([]);
assert.strictEqual(noStorage.total_bytes, null);
assert.strictEqual(noStorage.bytes_per_media_hour, null);

const multiObjectStorage = bm.storageBenchmark([
    { object_id: 'med_a', kind: 'original', media_ms: 3600000, bytes: 3600000 },
    { object_id: 'med_a', kind: 'frames', media_ms: 3600000, bytes: 3600000 },
    { object_id: 'med_b', kind: 'original', media_ms: 1800000, bytes: 900000 },
]);
assert.strictEqual(multiObjectStorage.media_hours, 1.5);
assert.strictEqual(multiObjectStorage.total_bytes, 8100000);
assert.strictEqual(multiObjectStorage.bytes_per_media_hour, 5400000);
assert.deepStrictEqual(multiObjectStorage.kinds.map((k) => [k.kind, k.media_hours, k.bytes_per_media_hour]), [
    ['original', 1.5, 3000000], ['frames', 1, 3600000],
]);

// Storage rejects coerced zero/negative/overflowing bytes but preserves a measured zero.
const strictStorage = bm.storageBenchmark([
    { media_ms: 3600000, bytes: '0' },
    { media_ms: 3600000, bytes: [] },
    { media_ms: 3600000, bytes: Number.MAX_VALUE },
    { media_ms: 3600000, bytes: 0 },
]);
assert.strictEqual(strictStorage.rows, 1);
assert.strictEqual(strictStorage.skipped, 3);
assert.strictEqual(strictStorage.total_bytes, 0, 'measured zero bytes is 0, not null');
assert.strictEqual(strictStorage.bytes_per_media_hour, 0);
const overflowStorage = bm.storageBenchmark([
    { media_ms: 3600000, bytes: Number.MAX_SAFE_INTEGER },
    { media_ms: 3600000, bytes: 1 },
]);
assert.strictEqual(overflowStorage.rows, 1);
assert.strictEqual(overflowStorage.skipped, 1);
assert.ok(Number.isFinite(overflowStorage.bytes_per_media_hour));

// recordBenchmarks joins the three with a validated timestamp and sample count.
const rec = bm.recordBenchmarks({ backfill: [{ media_ms: 3600000, wall_ms: 120000 }], compute: [{ media_ms: 3600000, cpu_ms: 1000 }], storage: [{ media_ms: 3600000, bytes: 100 }], at: '2026-12-19T15:00:00.000Z' });
assert.strictEqual(rec.recorded_at, '2026-12-19T15:00:00.000Z');
assert.strictEqual(rec.backfill.media_hours_per_wall_hour, 30);
assert.strictEqual(rec.samples, 3);
assert.ok(Number.isFinite(Date.parse(bm.recordBenchmarks({}).recorded_at)));
assert.strictEqual(bm.recordBenchmarks({ at: '2026-12-19T15:00:00+00:00' }).recorded_at, '2026-12-19T15:00:00+00:00');
for (const at of ['not-a-date', '2026-12-19', '2026-02-30T00:00:00.000Z', '2026-12-19T24:00:00.000Z', '2026-12-19T15:00:00', 1766166000000]) {
    assert.throws(() => bm.recordBenchmarks({ at }), TypeError, `invalid at ${String(at)} must be rejected`);
}

// Bounds: non-arrays throw, over 5,000 rows throws, stage/kinds are capped.
assert.throws(() => bm.backfillBenchmark(null), TypeError);
assert.throws(() => bm.computeBenchmark({}), TypeError);
assert.throws(() => bm.storageBenchmark('x'), TypeError);
assert.throws(() => bm.backfillBenchmark(Array.from({ length: 5001 }, () => ({}))), RangeError);
const manyStages = bm.computeBenchmark(Array.from({ length: 60 }, (_, i) => ({ stage: `s${i}`, media_ms: 1000, cpu_ms: 1 })));
assert.strictEqual(manyStages.stages.length, 50);
assert.strictEqual(manyStages.rows, 60, 'totals still count rows past the stage cap');
assert.strictEqual(manyStages.media_hours, 0.0003, 'all 60 stage rows share one default media duration');
const manyKinds = bm.storageBenchmark(Array.from({ length: 60 }, (_, i) => ({ kind: `k${i}`, media_ms: 1000, bytes: 1 })));
assert.strictEqual(manyKinds.kinds.length, 50);
assert.strictEqual(manyKinds.media_hours, 0.0003);

// openvibe-sdk/data-rights: the module names no outside host without a terms entry.
assert.deepStrictEqual(rights.scan({ root: path.join(__dirname, '..'), dirs: ['server/objects/benchmarks.js'], ignore: [/openvibe\./] }), []);
console.log('object-benchmarks: backfill throughput/availability, compute per media hour by stage and measured denominator, storage per media hour by kind, unique media hours, strict zero/negative/overflow/null/timestamp rules, bounds, data-rights scan clean');
