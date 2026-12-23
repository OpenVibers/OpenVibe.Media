'use strict';
// The media enrichment backfill queue (server/jobs/enrich-backfill.js): seek sprites for ready video objects, in the
// order live (a just-ended stream), new, then older objects, newest first in each; only eligible objects (never
// audio, virtual clips, held, deleted, unready, project tenants, or one that has a sprite); a second run queues
// nothing; at most the batch is queued at a time; and the claim takes an older object's job only after other due
// work of its lane, even work queued later. Off by default.
//   node --import ./test/helpers/pg-preload.mjs test/enrich-backfill.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-enrich-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    delete process.env.MEDIA_ENRICH_BACKFILL_MIN;
    delete process.env.MEDIA_ENRICH_BACKFILL_BATCH;

    const config = require('../server/config');
    assert.strictEqual(config.jobs.enrichBackfillMin, 0, 'off by default: the worker never runs it');
    assert.strictEqual(config.jobs.enrichBackfillBatch, 4);

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    const enrich = require('../server/jobs/enrich-backfill');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const NOW = Date.now();
    const at = (hoursAgo) => new Date(NOW - hoursAgo * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const mk = (name, { hoursAgo, kind = 'vod', mime = 'video/mp4', app = 'live', status = 'ready', metadata = {} }) =>
        model.createObject({ app_id: app, kind, mime_type: mime, lifecycle_status: status, size_bytes: 1000,
            metadata: { title: name, ...metadata }, created_at: at(hoursAgo) });

    const oldA = await mk('old a', { hoursAgo: 24 * 30 });
    const oldB = await mk('old b', { hoursAgo: 24 * 10, kind: 'file' });
    const fresh = await mk('new upload', { hoursAgo: 2, kind: 'file' });
    const live = await mk('stream that just ended', { hoursAgo: 3, metadata: { managed_stream_id: 42 } });
    const liveOld = await mk('stream from last month', { hoursAgo: 24 * 31, metadata: { managed_stream_id: 7 } });
    // Never eligible.
    await mk('audio', { hoursAgo: 1, kind: 'file', mime: 'audio/mp4' });
    await mk('a picture', { hoursAgo: 1, kind: 'file', mime: 'image/png' });
    await mk('virtual clip', { hoursAgo: 1, kind: 'clip', metadata: { virtual: true } });
    await mk('still recording', { hoursAgo: 1, status: 'uploading', metadata: { recording: true } });
    await mk('project video', { hoursAgo: 1, app: 'prj_01JABCDEFGHJKMNPQRSTVWXYZ0' });
    const held = await mk('held', { hoursAgo: 1 });
    await model.placeHold({ object_id: held, kind: 'moderation', reason: 'test', created_by: 'test' });
    const deleted = await mk('deleted', { hoursAgo: 1 });
    await db.run("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [deleted]);
    const hasSprite = await mk('already has a sprite', { hoursAgo: 1 });
    const spriteAsset = await mk('its sprite', { hoursAgo: 1, kind: 'asset', mime: 'image/jpeg' });
    await model.setVariant(hasSprite, 'sprite', spriteAsset);

    // ── Lanes ──
    assert.strictEqual(enrich.laneOf({ created_at: at(3), metadata: '{"managed_stream_id":42}' }, { now: NOW, newHours: 24 }), 'live');
    assert.strictEqual(enrich.laneOf({ created_at: at(2), metadata: '{}' }, { now: NOW, newHours: 24 }), 'new');
    assert.strictEqual(enrich.laneOf({ created_at: at(48), metadata: '{"managed_stream_id":7}' }, { now: NOW, newHours: 24 }), 'backfill');
    assert.strictEqual(enrich.laneOf({ created_at: null, metadata: 'not json' }, { now: NOW }), 'backfill');
    console.log('✅ lanes: a just-ended stream is live, a recent object new, anything older backfill');

    // ── The plan: eligible only, live → new → backfill, newest first in each ──
    const planned = await enrich.plan({ limit: 20, now: NOW });
    assert.deepStrictEqual(planned.map((p) => [p.id, p.lane]), [
        [live, 'live'], [fresh, 'new'], [oldB, 'backfill'], [oldA, 'backfill'], [liveOld, 'backfill'],
    ], 'only eligible objects, live and new before older ones');
    console.log('✅ only eligible objects, live and new before older ones');

    // ── A run fills the room: 3 of a batch of 3, in plan order ──
    const r1 = await enrich.sweep({ now: NOW, batch: 3 });
    assert.deepStrictEqual(r1.queued.map((q) => q.id), [live, fresh, oldB]);
    assert.deepStrictEqual([r1.active, r1.room], [0, 3]);
    const jobs = await db.all("SELECT object_id, job_type, created_by, idempotency_key, params FROM media_jobs WHERE created_by LIKE 'system:enrich-%' ORDER BY id");
    assert.deepStrictEqual(jobs.map((j) => [j.object_id, j.job_type, j.created_by, j.idempotency_key]), [
        [live, 'object.sprite', 'system:enrich-live', `enrich.sprite:${live}`],
        [fresh, 'object.sprite', 'system:enrich-new', `enrich.sprite:${fresh}`],
        [oldB, 'object.sprite', 'system:enrich-backfill', `enrich.sprite:${oldB}`],
    ]);
    assert.deepStrictEqual(JSON.parse(jobs[0].params), { frames: 100, columns: 10, tile_width: 160 }, 'validated params');
    console.log('✅ a run queues sprite jobs up to the batch, each naming its lane');

    // ── Twice does nothing: the batch is full, then every object has its key ──
    const r2 = await enrich.sweep({ now: NOW, batch: 3 });
    assert.deepStrictEqual([r2.queued.length, r2.active, r2.room], [0, 3, 0], 'a full batch queues nothing');
    // The jobs finish (here: fail for good, no file) and room opens: only the two never queued are taken.
    await db.run("UPDATE media_jobs SET status = 'failed', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%'");
    const r3 = await enrich.sweep({ now: NOW, batch: 3 });
    assert.deepStrictEqual(r3.queued.map((q) => q.id), [oldA, liveOld]);
    await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%' AND status = 'queued'");
    const r4 = await enrich.sweep({ now: NOW, batch: 3 });
    assert.deepStrictEqual([r4.queued.length, r4.room], [0, 3], 'a second pass over the same objects queues nothing');
    const [a, b] = await Promise.all([enrich.sweep({ now: NOW, batch: 3 }), enrich.sweep({ now: NOW, batch: 3 })]);
    assert.strictEqual(a.queued.length + b.queued.length, 0, 'two runs at once queue nothing either');
    assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE created_by LIKE 'system:enrich-%'")).n), 5, 'one job per object, ever');
    console.log('✅ run twice, nothing new: one job per object, ever');

    // ── The claim: an older object's job waits for live and new work, even work queued after it ──
    const later = await mk('another old one', { hoursAgo: 24 * 40 });
    const rb = await enrich.sweep({ now: NOW, batch: 1 });
    assert.deepStrictEqual(rb.queued.map((q) => [q.id, q.lane]), [[later, 'backfill']]);
    const newer = await mk('uploaded a minute ago', { hoursAgo: 0.02, kind: 'file' });
    const user = await queue.enqueue({ appId: 'live', type: 'object.sprite', objectId: hasSprite, params: { frames: 100, columns: 10, tile_width: 160 }, createdBy: 'user:5' });
    const rn = await enrich.sweep({ now: NOW, batch: 3 });
    assert.deepStrictEqual(rn.queued.map((q) => [q.id, q.lane]), [[newer, 'new']]);
    const order = [];
    for (let job; (job = await queue.claim(['object.sprite'], { leaseS: 30 }));) order.push(job.object_id);
    assert.deepStrictEqual(order, [hasSprite, newer, later], 'a request and a new object first, then the backfill');
    console.log('✅ the claim takes live and new work before the backfill, even work queued after it');

    // ── While somebody records (main's heavy wait, waitedS): only a job that has waited its hour goes, and among
    // those the backfill is still last; a fresh job is not taken at all, not even ahead of a waited backfill. ──
    const sp = { frames: 100, columns: 10, tile_width: 160 };
    const waitedBackfill = (await queue.enqueue({ appId: 'live', type: 'object.sprite', objectId: oldA, params: sp, createdBy: 'system:enrich-backfill' })).job.id;
    const waitedUser = (await queue.enqueue({ appId: 'live', type: 'object.sprite', objectId: oldB, params: sp, createdBy: 'user:6' })).job.id;
    const freshUser = (await queue.enqueue({ appId: 'live', type: 'object.sprite', objectId: fresh, params: sp, createdBy: 'user:7' })).job.id;
    await db.run(`UPDATE media_jobs SET created_at = datetime('now', '-61 minutes') WHERE id IN (?, ?)`, [waitedBackfill, waitedUser]);
    const held1 = [];
    for (let job; (job = await queue.claim(['object.sprite'], { leaseS: 30, waitedS: 3600 }));) held1.push(job.id);
    assert.deepStrictEqual(held1, [waitedUser, waitedBackfill], 'waited work first, then the waited backfill; the fresh job waits');
    assert.strictEqual((await queue.get(freshUser)).status, 'queued');
    console.log('✅ while recording, the hour wait still holds and the backfill still goes last');

    console.log('All enrichment backfill tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
