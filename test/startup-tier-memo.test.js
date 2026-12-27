'use strict';
// A master playlist fetch asks the startup tier once per object per 10 minutes, whatever the answer was: a recording
// whose opening segments are already on R2, and one that would move while the hour's cap is reached, are not looked
// up again (no parent lookup, no timeline read, no count of the hour's jobs) by the next fetch.
const assert = require('assert');
const crypto = require('crypto');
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
    // Already where the plan wants it: init and the first three minutes on R2, the rest on B2.
    await timeline.replace(placed.id, 'source', [row(0, 0, 'r2'), row(1, 0, 'r2'), row(2, 200000, 'b2')]);
    // Needs a move: everything is on B2.
    await timeline.replace(capped.id, 'source', [row(0, 0, 'b2'), row(1, 0, 'b2'), row(2, 200000, 'b2')]);
    storage.providerAvailable = storage.providerConfigured = () => true;
    let enqueued = 0;
    queue.enqueue = async (r) => { enqueued++; return { job: r, created: true }; };
    const reads = { parent: 0, timeline: 0, count: 0 };
    const get = db.get, all = db.all;
    db.get = function (sql, ...rest) {
        const s = String(sql);
        if (s.includes('media_recording_parts')) reads.parent++;
        if (s.includes("job_type = 'object.startup-tier'")) reads.count++;
        return get.call(this, sql, ...rest);
    };
    db.all = function (sql, ...rest) {
        if (String(sql).includes('FROM media_timeline WHERE object_id')) reads.timeline++;
        return all.call(this, sql, ...rest);
    };
    const backfill = config.hls.backfillPerHour;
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
        console.log('startup tier memo: nothing-to-move and over-cap answers are remembered for 10 minutes');
    } finally {
        config.hls.backfillPerHour = backfill;
        db.get = get; db.all = all;
        storage.providerAvailable = native.providerAvailable; storage.providerConfigured = native.providerConfigured;
        queue.enqueue = native.enqueue;
        await db.run('DELETE FROM media_timeline WHERE object_id IN (?, ?)', [placed.id, capped.id]);
        await db.close();
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
