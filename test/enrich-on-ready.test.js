'use strict';
// A video's enrichment is queued the moment it is ready (server/jobs/enrich-backfill.js queueReady), not on the timed
// run: an upload that completes queues its seek sprite before it answers. On by default since 12-28 (MEDIA_ENRICH_ON_READY=0
// turns it off); a video known to be shorter than 20 s is not queued. The
// same eligibility, key and lanes as the backfill, read again at queue time; under review, held, deleted, audio, a
// picture, a project tenant or an older object queue nothing; twice (or twice at once) is one job; a full room or a
// failed queueing leaves it to the worker's catch-up (sweepReady), which queues it once room opens; a failed read is an
// error, not "nothing to do"; and the upload answers either way.
//   node --import ./test/helpers/pg-preload.mjs test/enrich-on-ready.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-enrich-ready-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), OBJECTS_PATH: dir('objects'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'test-signing-secret',
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    delete process.env.MEDIA_ENRICH_ON_READY;
    delete process.env.VISION_URL;

    // Run alone (`node test/enrich-on-ready.test.js`) it opens its migrated database the way test/run.js does.
    if (!globalThis.__ovMediaTestDb) await import('./helpers/pg-preload.mjs');
    const config = require('../server/config');
    assert.strictEqual(config.jobs.enrichOnReady, true, 'on by default: every new recording and clip gets its hover pictures');
    config.jobs.enrichOnReady = false;   // MEDIA_ENRICH_ON_READY=0

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const enrich = require('../server/jobs/enrich-backfill');
    const objectRoutes = require('../server/objects/routes');
    const express = require('express');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const app = express();
    app.put('/api/v2/:app/objects/:id/content', ...objectRoutes.contentHandlers);
    app.use(express.json());
    app.use('/api/v2/:app/objects', objectRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const O = '/api/v2/live/objects';
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const call = async (method, p, { body, raw, headers = {} } = {}) => {
        const h = { authorization: 'Bearer live-key', ...headers };
        let payload;
        if (raw !== undefined) payload = raw;
        else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
        const res = await fetch(base + p, { method, headers: h, body: payload });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, body: json, text };
    };
    // An MP4 head (ftyp isom) is all the upload's type check reads.
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom\0\0\x02\0isomiso2', 'latin1'), Buffer.alloc(512)]);
    const png = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#335' } }).png().toBuffer();
    async function upload({ mime = 'video/mp4', bytes = mp4 } = {}) {
        let r = await call('POST', O, { body: { kind: 'file', visibility: 'private', mime_type: mime, size_bytes: bytes.length, content_hash: sha(bytes) } });
        assert.strictEqual(r.status, 201, r.text);
        const id = r.body.id;
        r = await call('PUT', `${O}/${id}/content`, { raw: bytes, headers: { 'content-type': mime } });
        assert.strictEqual(r.status, 200, r.text);
        r = await call('POST', `${O}/${id}/complete`);
        assert.strictEqual(r.status, 200, r.text);
        return id;
    }
    const jobsOf = async (id) => await db.all("SELECT job_type, status, created_by, idempotency_key FROM media_jobs WHERE object_id = ? AND job_type = 'object.sprite' ORDER BY id", [id]);
    const NOW = Date.now();
    const at = (hoursAgo) => new Date(NOW - hoursAgo * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const mk = (name, { hoursAgo = 0.1, kind = 'vod', mime = 'video/mp4', appId = 'live', metadata = {} } = {}) =>
        model.createObject({ app_id: appId, kind, mime_type: mime, lifecycle_status: 'ready', size_bytes: 1000,
            metadata: { title: name, ...metadata }, created_at: at(hoursAgo) });

    // ── Off: a completed upload queues nothing (the timed run, when it is on, takes it in its turn) ──
    const offId = await upload();
    assert.deepStrictEqual(await jobsOf(offId), [], 'off: nothing queued at upload');
    assert.strictEqual(await enrich.queueReady(offId), null);
    console.log('✅ on by default; turned off, an upload queues nothing');

    config.jobs.enrichOnReady = true;

    // ── On: the upload's own answer comes after its sprite is queued, in the new lane, under the backfill's key ──
    const vid = await upload();
    assert.deepStrictEqual(await jobsOf(vid), [{ job_type: 'object.sprite', status: 'queued', created_by: 'system:enrich-new', idempotency_key: `enrich.sprite:${vid}` }]);
    const img = await upload({ mime: 'image/png', bytes: png });
    assert.deepStrictEqual(await jobsOf(img), [], 'a picture has no sprite');
    console.log('✅ a completed video upload is queued straight away (new lane, the backfill\'s key)');

    // ── Twice, or twice at once: one job; the timed run does not pick it again ──
    assert.strictEqual((await call('POST', `${O}/${vid}/complete`)).status, 200);
    const both = await Promise.all([enrich.queueReady(vid), enrich.queueReady(vid)]);
    assert.deepStrictEqual(both, [null, null]);
    assert.strictEqual((await jobsOf(vid)).length, 1, 'one job per object');
    assert.ok(!(await enrich.plan({ limit: 50, now: NOW })).some((p) => p.id === vid), 'the sweep leaves it alone');
    const twin = await mk('two at once');
    const pair = await Promise.all([enrich.queueReady(twin), enrich.queueReady(twin)]);
    assert.strictEqual(pair.filter(Boolean).length, 1, 'two calls at once: one queues');
    assert.strictEqual((await jobsOf(twin)).length, 1);
    console.log('✅ twice, or twice at once, is one job; the timed run skips it');

    // ── Lanes: a stream that just ended is live; an older object is the backfill's, not queued now ──
    const stream = await mk('stream that just ended', { hoursAgo: 2, metadata: { managed_stream_id: 9, duration_seconds: 3600 } });
    assert.strictEqual((await enrich.queueReady(stream)).lane, 'live');
    assert.strictEqual((await jobsOf(stream))[0].created_by, 'system:enrich-live');
    const old = await mk('last month', { hoursAgo: 24 * 30 });
    assert.strictEqual(await enrich.queueReady(old), null);
    assert.deepStrictEqual(await jobsOf(old), []);
    console.log('✅ live first, new next; an older object waits for the backfill');

    // ── Under 20 s: no hover pictures (fewer than 4 at 5 s apart); 20 s is enough ──
    const short = await mk('a 19 s clip', { kind: 'clip', metadata: { duration_seconds: 19 } });
    assert.strictEqual(await enrich.queueReady(short), null);
    assert.deepStrictEqual(await jobsOf(short), []);
    const enough = await mk('a 20 s clip', { kind: 'clip', metadata: { duration_seconds: 20 } });
    assert.strictEqual((await enrich.queueReady(enough)).lane, 'new');
    await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE object_id = ?", [enough]);   // its room is the next step's
    console.log('✅ a recording or clip under 20 s is not queued; one of 20 s is');

    // ── Not eligible: under review, held, deleted, audio, a project tenant, already has a sprite ──
    const none = [];
    for (const status of ['pending', 'hidden', 'quarantined']) {
        const id = await mk(`review ${status}`, { kind: 'file' });
        await db.run('UPDATE media_objects SET review_status = ? WHERE id = ?', [status, id]);
        none.push(id);
    }
    const held = await mk('held');
    await model.placeHold({ object_id: held, kind: 'moderation', reason: 'test', created_by: 'test' });
    const deleted = await mk('deleted');
    await db.run("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [deleted]);
    const audio = await mk('audio', { kind: 'file', mime: 'audio/mp4' });
    const project = await mk('project', { appId: 'prj_01JABCDEFGHJKMNPQRSTVWXYZ0' });
    const has = await mk('has a sprite');
    await model.setVariant(has, 'sprite', await mk('its sprite', { kind: 'asset', mime: 'image/jpeg' }));
    none.push(held, deleted, audio, project, has);
    for (const id of none) {
        assert.strictEqual(await enrich.queueReady(id), null, id);
        assert.deepStrictEqual(await jobsOf(id), [], id);
    }
    const reviewed = await mk('cleared review', { kind: 'file' });
    await db.run("UPDATE media_objects SET review_status = 'clear' WHERE id = ?", [reviewed]);
    assert.ok(await enrich.queueReady(reviewed), 'a cleared review is eligible');
    console.log('✅ under review, held, deleted, audio, a project tenant or one with a sprite: nothing queued');

    // ── Changed while it waited: put under review after queueing, the run skips it ──
    // The four jobs so far filled the default room of 4; they finish, so room opens.
    await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%'");
    const later = await mk('reviewed after queueing', { kind: 'file' });
    assert.ok(await enrich.queueReady(later));
    const job = await db.get("SELECT * FROM media_jobs WHERE object_id = ? AND job_type = 'object.sprite'", [later]);
    assert.strictEqual(await enrich.skipReason(job, await model.getObject(later)), null);
    await db.run("UPDATE media_objects SET review_status = 'quarantined' WHERE id = ?", [later]);
    assert.strictEqual(await enrich.skipReason(job, await model.getObject(later)), 'under_review');
    console.log('✅ an object put under review after it was queued is skipped at run time');

    // ── A full room: the ready path leaves it, and the worker's catch-up (sweepReady) queues it once room opens, with
    //    the timed backfill off (MEDIA_ENRICH_BACKFILL_MIN=0): it does not stay "pending" for good ──
    assert.strictEqual(config.jobs.enrichBackfillMin, 0, 'the timed backfill is off');
    const active = Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE created_by IN ('system:enrich-live', 'system:enrich-new') AND status IN ('queued', 'running')")).n);
    assert.ok(active > 0);
    const full = await mk('room is full');
    assert.strictEqual(await enrich.queueReady(full, { batch: active }), null);
    assert.deepStrictEqual(await jobsOf(full), [], 'past the batch the ready path queues nothing');
    assert.deepStrictEqual(await enrich.sweepReady({ batch: active, now: NOW }), { queued: [], room: 0 }, 'still full: the catch-up waits too');
    await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%' AND status IN ('queued', 'running')");
    // Room opens: it is queued in its lane under the ready path's key; so is the upload made while the ready path was
    // off. The older object stays the backfill's and the 19 s clip gets none, as on the ready path.
    const caught = await enrich.sweepReady({ batch: 20, now: NOW });
    assert.deepStrictEqual(caught.queued.map((q) => q.id).sort(), [full, offId].sort(), JSON.stringify(caught));
    assert.deepStrictEqual(await jobsOf(full), [{ job_type: 'object.sprite', status: 'queued', created_by: 'system:enrich-new', idempotency_key: `enrich.sprite:${full}` }]);
    assert.deepStrictEqual(await jobsOf(old), []);
    assert.deepStrictEqual(await jobsOf(short), []);
    // Twice, or twice at once, beside the ready path: nothing more.
    const again = await Promise.all([enrich.sweepReady({ batch: 20, now: NOW }), enrich.sweepReady({ batch: 20, now: NOW }), enrich.queueReady(full)]);
    assert.deepStrictEqual([again[0].queued, again[1].queued, again[2]], [[], [], null]);
    assert.strictEqual((await jobsOf(full)).length, 1);
    // The catch-up fills only the room the live and new jobs leave.
    const two = [await mk('room for one a'), await mk('room for one b')];
    const one = await enrich.sweepReady({ batch: 3, now: NOW });   // full and offId hold 2 of 3
    assert.strictEqual(one.queued.length, 1, JSON.stringify(one));
    assert.strictEqual((await jobsOf(two[0])).length + (await jobsOf(two[1])).length, 1);
    // Off (MEDIA_ENRICH_ON_READY=0): the catch-up queues nothing either.
    config.jobs.enrichOnReady = false;
    assert.deepStrictEqual(await enrich.sweepReady({ batch: 20, now: NOW }), { queued: [], room: 0 });
    config.jobs.enrichOnReady = true;
    await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%' AND status IN ('queued', 'running')");
    await enrich.sweepReady({ batch: 20, now: NOW });   // the other of the two
    console.log('✅ past the batch an object is left, then queued by the catch-up once room opens (once, in its lane)');

    // ── An error is not "nothing to do": a failed read throws; the upload still answers; the catch-up queues it ──
    const realGet = db.get;
    db.get = async () => { throw new Error('database unavailable'); };
    await assert.rejects(enrich.queueReady(full), /database unavailable/);
    await assert.rejects(enrich.sweepReady({ now: NOW }), /database unavailable/, 'the catch-up\'s own failed read is an error too');
    db.get = realGet;
    const realReady = enrich.queueReady;
    enrich.queueReady = async () => { throw new Error('queue down'); };
    const still = await upload();
    enrich.queueReady = realReady;
    assert.deepStrictEqual(await jobsOf(still), []);
    await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%' AND status IN ('queued', 'running')");
    // The worker runs the catch-up from its first tick, then every READY_SWEEP_MS (a clock moved on), while it is on.
    const worker = require('../server/jobs/worker');
    await worker.enrichSweeps(NOW);
    assert.strictEqual((await jobsOf(still)).length, 1, 'the worker\'s catch-up queued the upload whose queueing failed');
    enrich.queueReady = async () => { throw new Error('queue down'); };
    const next = await upload();
    enrich.queueReady = realReady;
    await worker.enrichSweeps(NOW + 1000);
    assert.deepStrictEqual(await jobsOf(next), [], 'not again within the interval');
    config.jobs.enrichOnReady = false;
    await worker.enrichSweeps(NOW + enrich.READY_SWEEP_MS + 1000);
    assert.deepStrictEqual(await jobsOf(next), [], 'off: the worker runs no catch-up');
    config.jobs.enrichOnReady = true;
    await worker.enrichSweeps(NOW + 2 * enrich.READY_SWEEP_MS + 1000);
    assert.strictEqual((await jobsOf(next)).length, 1, 'the clock moved on: the catch-up runs again');
    console.log('✅ a failed read throws, the upload answers 200, and the worker\'s catch-up queues the object later');

    // ── Many at once: the room is read and filled one at a time, so uploads completing together (in two tenants), or
    //    one beside the timed run, never queue past the batch ──
    await db.upsertApp({ app_id: 'community', api_key: 'community-key' });
    const settle = () => db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE created_by LIKE 'system:enrich-%' AND status IN ('queued', 'running')");
    const enrichActive = async () => Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE created_by LIKE 'system:enrich-%' AND status IN ('queued', 'running')")).n);
    await settle();
    const burst = [];
    for (let i = 0; i < 6; i++) burst.push(await mk(`burst ${i}`, { appId: i % 2 ? 'live' : 'community' }));
    const got = await Promise.all(burst.map((id) => enrich.queueReady(id, { batch: 2 })));
    assert.strictEqual(got.filter(Boolean).length, 2, 'six at once with a batch of 2: two queued');
    assert.strictEqual(await enrichActive(), 2, 'two jobs, not six');
    await settle();
    const beside = [];
    for (let i = 0; i < 4; i++) beside.push(await mk(`beside the sweep ${i}`));
    await Promise.all([enrich.sweep({ batch: 2, now: NOW }), ...beside.map((id) => enrich.queueReady(id, { batch: 2 }))]);
    assert.strictEqual(await enrichActive(), 2, 'the sweep and the ready path together: at most the batch');
    console.log('✅ six at once, or beside the timed run: never past the batch');

    server.close();
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
