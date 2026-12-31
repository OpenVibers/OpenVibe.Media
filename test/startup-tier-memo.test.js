'use strict';
// A master playlist fetch asks the startup tier once per object per 10 minutes, whatever the answer was: a recording
// whose opening segments are already on R2, and one that would move while the hour's cap is reached, are not looked
// up again (no parent lookup, no timeline read, no count of the hour's jobs) by the next fetch. A decision that threw
// (the database failed) is not remembered, and a cut that has just written the timeline decides again. While the
// tenant's heavy lane is full (server/jobs/work-machine.js) a fetch queues nothing, so no refusal is logged per fetch.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.MEDIA_HLS_ENABLED = '1';
process.env.MEDIA_HLS_STARTUP_SECONDS = '180';
(async () => {
    const db = require('../server/db/database');
    const timeline = require('../server/objects/timeline');
    const storage = require('../server/vod/vod-storage');
    const startup = require('../server/jobs/startup-tier');
    const config = require('../server/config');
    const queue = require('../server/jobs/queue');
    const native = { providerAvailable: storage.providerAvailable, providerConfigured: storage.providerConfigured, enqueue: queue.enqueue };
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const row = (seq, start, provider) => {
        const bytes = Buffer.from(`memo-${seq}`);
        return { seq, name: seq ? `${seq}.m4s` : 'init.mp4', start_ms: start, end_ms: seq ? start + 4000 : 0, keyframe_ms: seq ? start : null,
            key: `memo/${seq}.m4s`, local_path: null, durable_provider: provider, packed_object_id: null, byte_offset: null,
            byte_length: bytes.length, sha256: sha(bytes), durability: 'durable', init_name: null };
    };
    const placed = { id: 'memo-placed', app_id: 'live', kind: 'vod', lifecycle_status: 'ready' };
    const capped = { id: 'memo-capped', app_id: 'live', kind: 'vod', lifecycle_status: 'ready' };
    const flaky = { id: 'memo-flaky', app_id: 'live', kind: 'vod', lifecycle_status: 'ready' };
    const cut = { id: 'memo-cut', app_id: 'live', kind: 'vod', lifecycle_status: 'ready' };
    // Already where the plan wants it: init and the first three minutes on R2, the rest on B2.
    await timeline.replace(placed.id, 'source', [row(0, 0, 'r2'), row(1, 0, 'r2'), row(2, 200000, 'b2')]);
    // Needs a move: everything is on B2.
    await timeline.replace(capped.id, 'source', [row(0, 0, 'b2'), row(1, 0, 'b2'), row(2, 200000, 'b2')]);
    await timeline.replace(flaky.id, 'source', [row(0, 0, 'b2'), row(1, 0, 'b2'), row(2, 200000, 'b2')]);
    storage.providerAvailable = storage.providerConfigured = () => true;
    let enqueued = 0;
    queue.enqueue = async (r) => { enqueued++; return { job: r, created: true }; };
    const reads = { parent: 0, timeline: 0, count: 0 };
    const get = db.get, all = db.all;
    let countFails = false;
    db.get = function (sql, ...rest) {
        const s = String(sql);
        if (s.includes('media_recording_parts')) reads.parent++;
        if (s.includes("job_type = 'object.startup-tier'")) {
            reads.count++;
            if (countFails) return Promise.reject(new Error('the database is restarting'));
        }
        return get.call(this, sql, ...rest);
    };
    db.all = function (sql, ...rest) {
        if (String(sql).includes('FROM media_timeline WHERE object_id')) reads.timeline++;
        return all.call(this, sql, ...rest);
    };
    const backfill = config.hls.backfillPerHour;
    const minFree = config.hls.localMinFreeBytes;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-startup-memo-'));
    try {
        assert.strictEqual(await startup.queueOnce(placed), null, 'nothing to move');
        assert.strictEqual(await startup.queueOnce(placed), null);
        assert.deepStrictEqual(reads, { parent: 1, timeline: 1, count: 0 }, 'the second fetch of a recording already in place looks nothing up again');

        config.hls.backfillPerHour = 0;
        reads.parent = reads.timeline = reads.count = 0;
        assert.strictEqual(await startup.queueOnce(capped), null, 'over the hour\'s cap');
        assert.strictEqual(await startup.queueOnce(capped), null);
        assert.strictEqual(reads.count, 1, 'the hour\'s jobs are counted once, not on every fetch');
        assert.strictEqual(reads.timeline, 1, 'the timeline is read once');
        assert.strictEqual(enqueued, 0, 'nothing is queued over the cap');

        // The hour's jobs cannot be counted (a database blip): that is no answer, and the next fetch asks again.
        config.hls.backfillPerHour = backfill;
        reads.parent = reads.timeline = reads.count = 0;
        countFails = true;
        await assert.rejects(startup.queueOnce(flaky), /restarting/);
        countFails = false;
        assert.ok(await startup.queueOnce(flaky), 'the next fetch decides again and queues the move');
        assert.strictEqual(reads.count, 2, 'the failed count is not remembered as an answer');
        assert.strictEqual(enqueued, 1);

        // Its tenant's heavy lane is full (work-machine.js said so once): a playlist fetch queues nothing and counts nothing.
        const full = { id: 'memo-full', app_id: 'live', kind: 'vod', lifecycle_status: 'ready' };
        await timeline.replace(full.id, 'source', [row(0, 0, 'b2'), row(1, 0, 'b2'), row(2, 200000, 'b2')]);
        const machine = require('../server/jobs/work-machine');
        machine._reset({ read: async () => ({ full: ['live'], dueSinceMs: null, taken: true }) });
        machine.noteFull('live');
        reads.count = 0;
        assert.strictEqual(await startup.queueOnce(full), null, 'a full lane: nothing queued');
        assert.deepStrictEqual([enqueued, reads.count], [1, 0], 'no enqueue to refuse, no count of the hour');
        machine._reset();

        // Asked before its first segment was cut: nothing to move yet, remembered. The cut that writes the timeline
        // (the real publishRendition) then decides again, and queues the move of what it wrote.
        assert.strictEqual(await startup.queueOnce(cut), null, 'no segments yet');
        const out = path.join(tmp, 'cut');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'init.mp4'), 'init');
        fs.writeFileSync(path.join(out, '000001.m4s'), 'media');
        const timelineQueue = require('../server/objects/timeline-queue');
        const real = { durableProvider: timeline.durableProvider, uploadFile: storage.uploadFile, sha256Object: storage.sha256Object, queuePack: timelineQueue.queuePack };
        const blobs = new Map();
        timeline.durableProvider = async () => 'b2';
        storage.uploadFile = async (_provider, key, file) => { blobs.set(key, fs.readFileSync(file)); };
        storage.sha256Object = async (_provider, key) => (blobs.has(key) ? { size: blobs.get(key).length, sha256: sha(blobs.get(key)) } : null);
        timelineQueue.queuePack = async () => null;
        config.hls.localMinFreeBytes = Number.MAX_SAFE_INTEGER;
        try {
            await require('../server/jobs/segments').publishRendition({ job: { id: 'memo-cut-job', app_id: 'live' },
                ctx: { signal: new AbortController().signal }, src: cut, rendition: 'source', out, list: [{ name: '000001.m4s', seconds: 4 }] });
        } finally {
            timeline.durableProvider = real.durableProvider; storage.uploadFile = real.uploadFile; storage.sha256Object = real.sha256Object; timelineQueue.queuePack = real.queuePack;
        }
        assert.strictEqual(enqueued, 2, 'the cut queues the move although "nothing yet" was remembered before it');
        console.log('startup tier memo: answers are remembered for 10 minutes, a failed decision and a new cut are not held to them');
    } finally {
        config.hls.backfillPerHour = backfill;
        config.hls.localMinFreeBytes = minFree;
        fs.rmSync(tmp, { recursive: true, force: true });
        db.get = get; db.all = all;
        storage.providerAvailable = native.providerAvailable; storage.providerConfigured = native.providerConfigured;
        queue.enqueue = native.enqueue;
        await db.run('DELETE FROM media_timeline WHERE object_id IN (?, ?, ?, ?, ?)', [placed.id, capped.id, flaky.id, cut.id, 'memo-full']);
        await db.close();
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
