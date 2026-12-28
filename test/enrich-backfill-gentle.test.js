'use strict';
// The hover pictures of the older recordings (server/jobs/enrich-backfill.js backfillGate, previews.js): those on this
// disk first, then by views per day since made; one job at a time, at most MEDIA_ENRICH_BACKFILL_PER_HOUR in an hour
// (0 pauses), none while somebody records; past the background share of today's B2 reads only those on this disk,
// the rest the next UTC day; their ffmpeg at nice 15 on one thread, and every sprite result says what it read and
// how long it took.
//   node --import ./test/helpers/pg-preload.mjs test/enrich-backfill-gentle.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-enrich-gentle-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    delete process.env.MEDIA_ENRICH_BACKFILL_PER_HOUR;
    delete process.env.MEDIA_HLS_ENABLED;

    const config = require('../server/config');
    assert.strictEqual(config.jobs.enrichBackfillPerHour, 30, '30 an hour by default');
    assert.strictEqual(config.jobs.enrichBackfillMin, 0, 'and the backfill itself stays off by default');

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const enrich = require('../server/jobs/enrich-backfill');
    const reads = require('../server/placement/b2-reads');
    const recorder = require('../server/vod/recorder');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const NOW = Date.now();
    const DAY = 86400 * 1000;
    const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString().replace('T', ' ').slice(0, 19);
    const mk = async (name, daysAgo, { views = 0, local = false } = {}) => {
        const id = await model.createObject({ app_id: 'live', kind: 'vod', mime_type: 'video/mp4', lifecycle_status: 'ready', size_bytes: 1000,
            metadata: { title: name }, created_at: at(daysAgo) });
        const vod = await db.createVod({ app_id: 'live', title: name, file_path: `/x/${name}.mp4` });
        await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [id, vod.lastInsertRowid]);
        if (views) await db.run("INSERT INTO content_view_counts (service, kind, item_id, views) VALUES ('media', 'vod', ?, ?)", [String(vod.lastInsertRowid), views]);
        if (local) await model.upsertLocation(id, { provider: 'local', key: path.join(tmp, `${name}.mp4`), state: 'present', size_bytes: 1000, verified: true });
        return id;
    };
    const quiet = await mk('quiet', 30);
    const popular = await mk('popular', 60, { views: 600 });
    const newer = await mk('newer', 5);
    const onDisk = await mk('on disk', 90, { local: true });
    const onDisk2 = await mk('on disk too', 120, { local: true });
    const finish = () => db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%' AND status IN ('queued', 'running')");

    // ── The order: on this disk first, then views per day since made (600 views in 60 days before 0 in 5 days) ──
    assert.deepStrictEqual((await enrich.plan({ limit: 10, now: NOW })).map((p) => [p.id, p.lane]),
        [[onDisk, 'backfill'], [onDisk2, 'backfill'], [popular, 'backfill'], [newer, 'backfill'], [quiet, 'backfill']]);
    assert.deepStrictEqual((await enrich.plan({ limit: 10, now: NOW, localOnly: true })).map((p) => p.id), [onDisk, onDisk2], 'local only: those on this disk');
    assert.deepStrictEqual((await enrich.plan({ limit: 10, now: NOW, backfill: 0 })).length, 0, 'a closed gate plans none of them');
    console.log('✅ older objects: on this disk first, then the newer and the more watched');

    // ── One at a time, even with room for four ──
    const r1 = await enrich.sweep({ now: NOW, batch: 4 });
    assert.deepStrictEqual([r1.queued.map((q) => q.id), r1.backfill], [[onDisk], null]);
    const r2 = await enrich.sweep({ now: NOW, batch: 4 });
    assert.deepStrictEqual([r2.queued.length, r2.backfill], [0, 'one_at_a_time']);
    console.log('✅ one older object at a time');

    // ── The pace, counted from the jobs table (a restart keeps it), and 0 pauses ──
    await finish();
    assert.deepStrictEqual(await enrich.sweep({ now: NOW, batch: 4, perHour: 1 }).then((r) => [r.queued.length, r.backfill]), [0, 'paced'], 'one in the last hour at 1 an hour');
    assert.deepStrictEqual(await enrich.sweep({ now: NOW, batch: 4, perHour: 0 }).then((r) => [r.queued.length, r.backfill]), [0, 'paused']);
    console.log('✅ paced per hour from the jobs table; 0 pauses');

    // ── None while somebody records (the heavy lane's own rule) ──
    const activeCount = recorder.activeCount;
    recorder.activeCount = () => 1;
    try {
        assert.deepStrictEqual(await enrich.sweep({ now: NOW, batch: 4 }).then((r) => [r.queued.length, r.backfill]), [0, 'recording']);
    } finally { recorder.activeCount = activeCount; }
    console.log('✅ held back while a stream records');

    // ── Past the background share of today's B2 reads: only those on this disk, the rest the next UTC day ──
    reads.add('b2', 'preview', 81e9, { now: NOW });   // the default cap is 200 GB, its background share 0.4
    assert.strictEqual(await reads.room('preview', { now: NOW }), false);
    const r3 = await enrich.sweep({ now: NOW, batch: 4 });
    assert.deepStrictEqual([r3.queued.map((q) => q.id), r3.backfill], [[onDisk2], 'b2_background_share_used']);
    await finish();
    const r4 = await enrich.sweep({ now: NOW, batch: 4 });
    assert.deepStrictEqual([r4.queued.length, r4.backfill], [0, 'b2_background_share_used'], 'nothing on this disk left: the rest waits');
    const tomorrow = Date.parse(new Date(NOW).toISOString().slice(0, 10) + 'T00:00:00Z') + DAY + 60 * 1000;
    const r5 = await enrich.sweep({ now: tomorrow, batch: 4 });
    assert.deepStrictEqual([r5.queued.map((q) => q.id), r5.backfill], [[popular], null], 'the next UTC day it goes on');
    reads._reset();
    await finish();
    console.log('✅ within the background share of B2 reads, going on the next day');

    // ── Gentle ffmpeg, and what a sprite job read and how long it took ──
    if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('gentle ffmpeg: skipped (ffmpeg not found)'); process.exit(0); }
    const file = path.join(process.env.VOD_PATH, 'small.mp4');
    const g = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=12:size=160x90:rate=5', '-c:v', 'mpeg4', '-g', '5', file]);
    assert.strictEqual(g.status, 0, String(g.stderr));
    const src = async () => {
        const id = await model.createObject({ app_id: 'live', owner_user_id: 5, lifecycle_status: 'ready', kind: 'file', mime_type: 'video/mp4',
            size_bytes: fs.statSync(file).size, metadata: { duration_seconds: 12 } });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: fs.statSync(file).size, verified: true });
        return id;
    };
    const derive = require('../server/jobs/derive');
    const previews = require('../server/jobs/previews');
    const real = derive.ffmpeg;
    const calls = [];
    derive.ffmpeg = (args, opts) => { calls.push({ args, niceness: opts.niceness || 0 }); return real(args, opts); };
    const run = async (createdBy) => {
        const objectId = await src();
        const params = previews.sprite.validate({ obj: await model.getObject(objectId), params: {} });
        calls.length = 0;
        const result = await previews.sprite.run({ id: `mjob_g${Math.random().toString(36).slice(2)}`, app_id: 'live', object_id: objectId, type: 'object.sprite', params, created_by: createdBy },
            { checkpoint: null, signal: new AbortController().signal, saveCheckpoint: async (cp, alsoInTx) => { if (alsoInTx) await alsoInTx(); } });
        return { result, calls: [...calls] };
    };
    try {
        const old = await run(enrich.BACKFILL_CREATOR);
        assert.ok(old.result.object_id, 'the sheet is made');
        assert.ok(old.calls.length >= 3);
        for (const c of old.calls) {
            assert.strictEqual(c.niceness, 15, 'nice');
            assert.deepStrictEqual(c.args.slice(0, 4), ['-filter_threads', '1', '-threads', '1'], 'one decoder and filter thread');
            assert.deepStrictEqual(c.args.slice(-3, -1), ['-threads', '1'], 'one encoder thread');
        }
        assert.strictEqual(old.result.read.store_bytes, 0, 'a file on this disk reads nothing from the store');
        assert.ok(old.result.read.seconds >= 0 && !('uncounted' in old.result.read));
        const own = await run('user:5');
        assert.ok(own.calls.every((c) => c.niceness === 0 && !c.args.includes('-threads')), "a tenant's own request keeps full speed");
        assert.strictEqual(own.result.read.store_bytes, 0);
    } finally { derive.ffmpeg = real; }
    console.log('✅ an older object\'s ffmpeg runs at nice 15 on one thread; the result says what it read and how long it took');

    console.log('All gentle enrichment backfill tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
