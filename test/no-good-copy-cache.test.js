'use strict';
// One per-store background count, bounded refresh and honest unknown/stale values.
const assert = require('assert');
const copyReport = require('../server/objects/copy-report');
const observability = require('../server/observability');
const TTL = 5 * 60_000, HOUR = 60 * 60_000;
const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
const tick = () => new Promise(setImmediate);
const sample = (count, at, stale = false) => ({ count, as_of: at == null ? null : new Date(at).toISOString(), stale });

(async () => {
    let clock = 0, reads = 0;
    const logs = [], calls = [];
    let next = deferred();
    const handle = { prepare(sql) {
        assert.strictEqual(sql, copyReport.NO_GOOD_COPY_GROUPED_SQL);
        return { all: () => { reads++; calls.push(clock); return next.promise; } };
    } };
    const read = copyReport.noGoodCopyReader(handle, { now: () => clock, keepMs: TTL, log: { warn: (l) => logs.push(l) } });
    const throughFacade = copyReport.noGoodCopyReader({ getDb: () => handle });
    const throughStore = observability.noGoodCopyReader({ handle: () => handle });
    assert.strictEqual(throughFacade, read, 'metrics, readiness, status and ops share store identity');
    assert.strictEqual(throughStore, read);
    assert.deepStrictEqual(await Promise.all(Array.from({ length: 100 }, () => read())), Array(100).fill(sample(null, null)), 'the first unfinished count is unknown for every reader (not zero or blocked)');
    assert.strictEqual(reads, 1);
    clock = 60_000;
    assert.deepStrictEqual(await throughFacade('tenant-a'), sample(null, null));
    assert.strictEqual(reads, 1);
    next.resolve([{ app_id: 'tenant-a', n: 2 }, { app_id: 'tenant-b', n: '5' }]);
    await tick();
    assert.deepStrictEqual(await throughStore(), sample(7, 0), 'first successful count has its own time');
    assert.deepStrictEqual(await read('tenant-a'), sample(2, 0));
    assert.deepStrictEqual(await read('tenant-b'), sample(5, 0));
    assert.deepStrictEqual(await read('tenant-that-has-no-row'), sample(0, 0), 'zero after a known complete count is real');
    clock = TTL - 1;
    assert.deepStrictEqual(await read(), sample(7, 0));
    assert.strictEqual(reads, 1);

    next = deferred();
    clock = TTL;
    assert.deepStrictEqual(await Promise.all([read(), throughFacade('tenant-a'), throughStore()]),
        [sample(7, 0, true), sample(2, 0, true), sample(7, 0, true)], 'refresh does not hold readers or drop their previous sample');
    assert.strictEqual(reads, 2);
    next.resolve([{ app_id: 'tenant-a', n: 8 }]);
    await tick();
    assert.deepStrictEqual(await read(), sample(8, TTL));
    assert.deepStrictEqual(await read('tenant-b'), sample(0, TTL));

    next = deferred();
    clock = 2 * TTL;
    assert.deepStrictEqual(await read(), sample(8, TTL, true));
    next.reject(new Error('synthetic count failure'));
    await tick();
    assert.deepStrictEqual(await read(), sample(8, TTL, true));
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /keeping the last count/);
    clock = 2 * TTL + 60_000;
    assert.deepStrictEqual(await read(), sample(8, TTL, true));
    assert.strictEqual(reads, 3, 'a failed count also has a five-minute retry pause');

    clock = 3 * TTL;
    next = deferred();
    await read();
    next.resolve([{ app_id: 'tenant-a', n: null }]); // malformed answer is a failure, not zero
    await tick();
    assert.deepStrictEqual(await read(), sample(8, TTL, true));
    assert.strictEqual(logs.length, 1, 'failures within the hour only log once');

    clock = 2 * TTL + HOUR;
    next = deferred();
    await read();
    next.reject(new Error('still failing'));
    await tick();
    assert.strictEqual(logs.length, 2);
    assert.deepStrictEqual(await read('tenant-a'), sample(8, TTL, true));
    clock += TTL;
    next = deferred();
    await read();
    next.resolve([]); // a complete empty grouped result is a known zero
    await tick();
    assert.deepStrictEqual(await read(), sample(0, clock));

    let coldReads = 0;
    const cold = copyReport.createNoGoodCopyReader(async () => { coldReads++; throw new Error('no answer'); },
        { now: () => 0, keepMs: TTL, log: { warn() {} } });
    assert.deepStrictEqual(await cold(), sample(null, null));
    await tick();
    assert.deepStrictEqual(await cold(), sample(null, null));
    assert.strictEqual(coldReads, 1);
    assert.ok(calls.every((at, i) => i === 0 || at - calls[i - 1] >= TTL));

    // The generic receipt keeper retains its original one-minute cadence.
    let oldClock = 0, n = 0;
    const k = observability.kept(async () => ++n, 60_000, () => oldClock);
    assert.strictEqual(await k(), 1);
    oldClock = 59_999; assert.strictEqual(await k(), 1);
    oldClock = 60_000; assert.strictEqual(await k(), 2);

    // The actual metric collectors for a cold store omit both fields. The
    // fake handle only answers the count, not providers or storage operations.
    const metricAnswer = deferred();
    const coldHandle = { prepare() { return { all: () => metricAnswer.promise }; } };
    copyReport.noGoodCopyReader(coldHandle, { now: () => 123_000, keepMs: TTL, log: { warn() {} } });
    const gauges = new Map();
    observability.domainMetrics({ gauge: (s) => gauges.set(s.name, s.collect), counter: () => ({ inc() {} }), histogram: () => ({ observe() {} }) },
        { db: coldHandle, recorder: { activeCount: () => 0 }, events: { status: () => ({ enabled: false }) } });
    const metric = gauges.get('media_objects_no_good_copy');
    const stamp = gauges.get('media_objects_no_good_copy_as_of_timestamp_seconds');
    assert.strictEqual(await metric(), undefined);
    assert.strictEqual(await stamp(), undefined);
    metricAnswer.resolve([{ app_id: 'tenant-a', n: 3 }]);
    await tick();
    assert.strictEqual(await metric(), 3);
    assert.strictEqual(await stamp(), 123);
    console.log('ok - shared five-minute count, 100 readers, scopes, honest null/stale/time, hourly log and metrics');
})().catch((err) => { console.error(err); process.exit(1); });
