'use strict';
// 2026-12-22: somebody streamed nearly all day, so heavy jobs (timelines, frame sheets, packing) stood still for hours and,
// at the per-tenant cap, new requests were refused. While a recording runs a heavy job waits MEDIA_JOBS_HEAVY_MAX_WAIT_MIN
// (60) and then goes, one at a time; a fresh one still waits, the light lane never does, 0 keeps the old rule.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-heavywait-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
Object.assign(process.env, {
    VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
    THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    MEDIA_JOBS_POLL_MS: '50', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_THUMBNAIL_BACKFILL_MIN: '0', MEDIA_PREVIEW_BACKFILL_MIN: '0',
});
delete process.env.MEDIA_HEADROOM_CMD;
delete process.env.MEDIA_JOBS_HEAVY_WHILE_RECORDING;
delete process.env.MEDIA_JOBS_HEAVY_MAX_WAIT_MIN;

process.exitCode = 1;                     // ending before the last line is a failure, not a pass
setInterval(() => {}, 1000);               // the worker's own timers do not hold the process open

(async () => {
    const config = require('../server/config');
    assert.strictEqual(config.jobs.heavyMaxWaitMin, 60, 'an hour by default');
    config.jobs.heavyConcurrency = 2;   // two at once when nobody records: "one at a time" below is the recording's doing

    const recorder = require('../server/vod/recorder');
    let recording = 1;
    recorder.activeCount = () => recording;

    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-heavywait' });
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');

    let atOnce = 0;
    let most = 0;
    const gates = [];
    queue.register('test.hw.heavy', { lane: 'heavy', run: async () => {
        most = Math.max(most, ++atOnce);
        await new Promise((r) => gates.push(r));
        atOnce--;
        return {};
    } });
    queue.register('test.hw.light', { lane: 'light', run: async () => ({ ok: true }) });
    const add = async (type, n) => (await queue.enqueue({ appId: 'live', type, params: { n } })).job.id;
    const age = (id, min) => db.run(`UPDATE media_jobs SET created_at = datetime('now', '-${min} minutes') WHERE id = ?`, [id]);
    const status = async (id) => (await queue.get(id)).status;
    const done = async (id) => assert.strictEqual((await queue.waitFor(id, 5000)).status, 'succeeded');
    // The worker has been round again once light jobs queued now have run: no guessing with a fixed wait.
    let rounds = 0;
    const round = async () => {
        await done(await add('test.hw.light', ++rounds));
        await done(await add('test.hw.light', ++rounds));
    };
    const release = async (id) => { assert.ok(gates.length, 'a heavy job is running'); gates.shift()(); await done(id); };

    // ── 1. Recording: the fresh job waits, the two old ones go one after the other ──
    const fresh = await add('test.hw.heavy', 'fresh');
    const old1 = await add('test.hw.heavy', 'old1');
    const old2 = await add('test.hw.heavy', 'old2');
    await age(fresh, 58);
    await age(old1, 61);
    await age(old2, 200);
    assert.ok(await worker.start());
    await round();
    assert.deepStrictEqual([await status(fresh), await status(old1), await status(old2)], ['queued', 'running', 'queued'],
        'one job past its hour runs, the next waits its turn, and one under the hour waits though it is first in the queue');
    await release(old1);
    await round();
    assert.deepStrictEqual([await status(fresh), await status(old2)], ['queued', 'running']);
    await release(old2);
    await round();
    assert.strictEqual(await status(fresh), 'queued', 'still under its hour');
    assert.strictEqual(most, 1, 'never two at once beside a recording');
    console.log('✅ recording: a heavy job goes after its hour, one at a time; a fresh one waits, thumbnails do not');

    // ── 1b. A proposal (the size validator's split/remux) is queued when it is approved, not when it was proposed ──
    const proposed = (await queue.enqueue({ appId: 'live', type: 'test.hw.heavy', params: { n: 'proposed' }, status: 'proposed' })).job.id;
    await age(proposed, 300);
    assert.ok(await queue.approve(proposed, { by: 'test' }));
    await round();
    assert.strictEqual(await status(proposed), 'queued', 'approved just now beside a recording: it waits its hour, though proposed hours ago');
    await db.run(`UPDATE media_jobs SET decided_at = datetime('now', '-61 minutes') WHERE id = ?`, [proposed]);
    await round();
    assert.strictEqual(await status(proposed), 'running', 'approved an hour ago: it goes');
    await release(proposed);
    assert.strictEqual(most, 1, 'never two at once beside a recording');
    console.log('✅ an approved proposal waits its hour from the approval');

    // ── 2. 0 = the old rule: as long as a recording runs ──
    config.jobs.heavyMaxWaitMin = 0;
    await age(fresh, 600);
    await round();
    assert.strictEqual(await status(fresh), 'queued', '0 waits for the recording to end, however long');

    // ── 3. The recording ends: everything goes, two at once again ──
    const fresh2 = await add('test.hw.heavy', 'fresh2');
    recording = 0;
    await round();
    assert.deepStrictEqual([await status(fresh), await status(fresh2)], ['running', 'running'], 'no recording: the lane is itself again');
    await release(fresh);
    await release(fresh2);
    worker.stop();
    console.log('✅ 0 keeps the old rule; with no recording the lane runs at its own width');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
