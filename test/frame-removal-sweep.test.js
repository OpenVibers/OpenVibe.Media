'use strict';
/**
 * Removed objects keep no cached frames (plan-frames-1217: "stop work or serving after removal"): the frame service's
 * sweepRemoved() erases OBJECTS_PATH/.frames/<app>/<object>/ for a deleted object, an object with no row and a
 * folder under the wrong tenant, while a ready object keeps its frames, and a failed lookup removes nothing. A restored
 * object rebuilds its frame on demand.
 *
 * restore-before-erase: a restore that lands between the sweep's lookup and its erase wins; the restored object keeps
 * its last usable (retained) frame even though its source is gone.
 * writer-removal-both-orders-and-fair-retry: a writer that finished before the removal is erased with it; a writer
 * still pending at the removal is fenced and recreates nothing; work after a restore builds again; one object whose
 * removal fails does not stop a healthy sibling and is retried by the next sweep.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
        console.log('frame removal sweep: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frame-sweep-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const derive = require('../server/jobs/derive');
    const sharp = require('sharp');
    const { createRoutes } = require('../server/frames/routes');
    const { createFrameService } = require('../server/frames/service');

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const PNG = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#2f6fed' } }).png().toBuffer();
    const mkImage = async (name) => {
        const file = path.join(tmp, `${name}.img`);
        fs.writeFileSync(file, PNG);
        const id = await model.createObject({ app_id: 'live', kind: 'screenshot', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'image/png', metadata: {} });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: PNG.length });
        return id;
    };
    const kept = await mkImage('kept');
    const removed = await mkImage('removed');

    const service = createFrameService();
    const app = require('express')();
    app.use(createRoutes({ service }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = async (p) => {
        const res = await fetch(base + p);
        const buf = Buffer.from(await res.arrayBuffer());
        let body = null; try { body = JSON.parse(buf.toString('utf8')); } catch { /* bytes */ }
        return { status: res.status, body, text: buf.toString('utf8') };
    };
    const framesRoot = path.join(process.env.OBJECTS_PATH, '.frames');
    const folder = (appId, id) => path.join(framesRoot, appId, id);
    try {
        for (const id of [kept, removed]) {
            for (const format of ['webp', 'jpeg']) {
                const r = await request(`/v1/frames/${id}?at_ms=0&format=${format}`);
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            }
            assert.ok(fs.readdirSync(folder('live', id)).length >= 2, 'both format variants are cached on disk');
        }
        const keptUrl = (await request(`/v1/frames/${kept}?at_ms=0`)).body.frame.url;
        const removedUrl = (await request(`/v1/frames/${removed}?at_ms=0`)).body.frame.url;

        // A folder whose object has no row, and a kept object's id under a tenant it does not belong to.
        const stray = 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        fs.mkdirSync(folder('live', stray), { recursive: true });
        fs.writeFileSync(path.join(folder('live', stray), 'f000000000000-00000000000000000000000000000000.webp'), 'x');
        fs.mkdirSync(folder('other', kept), { recursive: true });
        fs.writeFileSync(path.join(folder('other', kept), 'f000000000000-00000000000000000000000000000000.webp'), 'x');
        fs.mkdirSync(path.join(framesRoot, '.work'), { recursive: true });

        await model.softDelete(await model.getObject(removed));
        assert.strictEqual((await request(removedUrl)).status, 404, 'a deleted object is not served');
        assert.ok(fs.existsSync(folder('live', removed)), 'before the sweep the deleted object still has cached files');

        // A failed lookup is not proof of removal: nothing is erased.
        const failing = createFrameService({ database: { all: async () => { throw new Error('db down'); } } });
        await assert.rejects(failing.sweepRemoved(), /db down/);
        assert.ok(fs.existsSync(folder('live', removed)) && fs.existsSync(folder('live', stray)), 'a failed lookup removes nothing');

        const swept = await service.sweepRemoved();
        assert.deepStrictEqual(swept, { checked: 4, removed: 3, failed: 0 }, JSON.stringify(swept));
        assert.ok(!fs.existsSync(folder('live', removed)), 'the deleted object has no cached frames left');
        assert.ok(!fs.existsSync(folder('live', stray)), 'an object with no row has no cached frames left');
        assert.ok(!fs.existsSync(folder('other', kept)), 'a folder under the wrong tenant is removed');
        assert.ok(fs.existsSync(folder('live', kept)), 'a ready object keeps its cached frames');
        assert.ok(fs.existsSync(path.join(framesRoot, '.work')), 'the work folder is left alone');
        const keptAsset = await request(keptUrl);
        assert.strictEqual(keptAsset.status, 200, 'the ready object still serves its cached frame');

        assert.deepStrictEqual(await service.sweepRemoved(), { checked: 1, removed: 0, failed: 0 }, 'a second sweep has nothing to do');

        // Restored, the object rebuilds its frame on demand from its source.
        await model.restore(await model.getObject(removed));
        const rebuilt = await request(`/v1/frames/${removed}?at_ms=0`);
        assert.strictEqual(rebuilt.status, 200, rebuilt.text.slice(0, 300));
        assert.strictEqual((await request(rebuilt.body.frame.url)).status, 200, 'the rebuilt frame is served');
        assert.ok(fs.existsSync(folder('live', removed)), 'the rebuilt frame is cached again');

        // ── restore-before-erase ──
        // The object's source goes away, so its retained frame is the last usable one. It is deleted; the sweep reads
        // its row as deleted, and the object is restored before the sweep erases anything. The current row wins.
        const lastFile = path.join(tmp, 'last.img');
        const last = await mkImage('last');
        const lastFrame = await request(`/v1/frames/${last}?at_ms=0`);
        assert.strictEqual(lastFrame.status, 200, lastFrame.text.slice(0, 300));
        fs.unlinkSync(lastFile);
        await model.softDelete(await model.getObject(last));
        let restoredDuringSweep = false;
        const racingDb = Object.create(db);
        racingDb.all = async (sql, params) => {
            const rows = await db.all(sql, params);
            if (!restoredDuringSweep && /FROM media_objects WHERE id IN/.test(sql)) {
                restoredDuringSweep = true;
                assert.ok(await model.restore(await model.getObject(last)), 'the restore commits after the lookup');
            }
            return rows;
        };
        const racing = await createFrameService({ database: racingDb }).sweepRemoved();
        assert.ok(restoredDuringSweep, 'the restore landed between the lookup and the erase');
        assert.strictEqual(racing.failed, 0, JSON.stringify(racing));
        assert.ok(fs.existsSync(folder('live', last)), 'restore-before-erase: the restored object keeps its frame folder');
        const lastAgain = await request(`/v1/frames/${last}?at_ms=0`);
        assert.strictEqual(lastAgain.status, 200, 'restore-before-erase: the last usable frame still answers: ' + lastAgain.text.slice(0, 300));
        assert.strictEqual(lastAgain.body.frame.url, lastFrame.body.frame.url, 'it is the retained frame (the source is gone)');
        assert.strictEqual((await request(lastAgain.body.frame.url)).status, 200, 'restore-before-erase: its bytes are served');

        // ── writer-removal-both-orders-and-fair-retry ──
        // Order 1: the writer finished before the removal, so the removal erases what it wrote.
        const before = await mkImage('writer-before');
        assert.strictEqual((await request(`/v1/frames/${before}?at_ms=0`)).status, 200);
        assert.ok(fs.existsSync(folder('live', before)));
        await model.softDelete(await model.getObject(before));
        await service.sweepRemoved();
        assert.ok(!fs.existsSync(folder('live', before)), 'a writer that finished before the removal is erased');

        // Order 2: the removal lands while the writer is still extracting; it has no folder yet.
        let enter, release;
        const entered = new Promise((r) => { enter = r; });
        let gate = new Promise((r) => { release = r; });
        const gatedDerive = Object.create(derive);
        gatedDerive.ffmpeg = async (...args) => { enter(); await gate; return derive.ffmpeg(...args); };
        const gated = createFrameService({ deriveJobs: gatedDerive });
        const pending = await mkImage('writer-pending');
        const writing = gated.frameAt(pending, 0, null).then((r) => ({ ok: r }), (err) => ({ err }));
        await entered;
        assert.ok(!fs.existsSync(folder('live', pending)), 'the pending writer has written nothing yet');
        await model.softDelete(await model.getObject(pending));
        const fenced = await gated.sweepRemoved();
        assert.strictEqual(fenced.failed, 0, JSON.stringify(fenced));
        release();
        const outcome = await writing;
        assert.ok(outcome.err && outcome.err.status === 404, 'the retired writer answers as missing: ' + JSON.stringify(outcome.ok || outcome.err.message));
        assert.ok(!fs.existsSync(folder('live', pending)), 'a writer pending at the removal recreates no cache');
        await gated.sweepRemoved();
        assert.ok(!fs.existsSync(folder('live', pending)), 'still nothing after the next sweep');
        // Restored, new work for it is not fenced.
        gate = Promise.resolve();
        await model.restore(await model.getObject(pending));
        const after = await gated.frameAt(pending, 0, null);
        assert.ok(after && after.frame && fs.existsSync(folder('live', pending)), 'work after a restore builds and caches again');

        // Fair retry: the first object's removal fails; its healthy sibling is still removed, and the next sweep retries it.
        const first = await mkImage('fail-first');
        const second = await mkImage('healthy-second');
        assert.ok(first < second, 'the failing object sorts before its sibling');
        for (const id of [first, second]) {
            assert.strictEqual((await request(`/v1/frames/${id}?at_ms=0`)).status, 200);
            await model.softDelete(await model.getObject(id));
        }
        let failOnce = true;
        const flaky = createFrameService({ removeTree: async (d) => {
            if (failOnce && d === folder('live', first)) { failOnce = false; throw new Error('EBUSY: resource busy'); }
            await fs.promises.rm(d, { recursive: true, force: true });
        } });
        const warn = console.warn; console.warn = () => {};
        let one;
        try { one = await flaky.sweepRemoved(); } finally { console.warn = warn; }
        assert.strictEqual(one.failed, 1, JSON.stringify(one));
        assert.ok(fs.existsSync(folder('live', first)), 'the failed removal keeps its folder for a retry');
        assert.ok(!fs.existsSync(folder('live', second)), 'the healthy sibling is removed despite the earlier failure');
        const two = await flaky.sweepRemoved();
        assert.strictEqual(two.failed, 0, JSON.stringify(two));
        assert.ok(!fs.existsSync(folder('live', first)), 'the next sweep retries and removes it');
        assert.ok(fs.existsSync(folder('live', kept)) && fs.existsSync(folder('live', last)), 'ready objects are never touched');

        console.log('frame removal sweep: deleted, missing and wrong-tenant frame folders erased; ready and restored objects keep serving; restore wins a pending sweep; pending writers are fenced; one failed removal does not stop the others');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
