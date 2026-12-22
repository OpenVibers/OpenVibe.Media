'use strict';
/**
 * Removed objects keep no cached frames (plan-frames-1217: "stop work or serving after removal"): the frame service's
 * sweepRemoved() erases OBJECTS_PATH/.frames/<app>/<object>/ for a deleted object, an object with no row and a
 * folder under the wrong tenant, while a ready object keeps its frames, and a failed lookup removes nothing. A restored
 * object rebuilds its frame on demand.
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
        assert.deepStrictEqual(swept, { checked: 4, removed: 3 }, JSON.stringify(swept));
        assert.ok(!fs.existsSync(folder('live', removed)), 'the deleted object has no cached frames left');
        assert.ok(!fs.existsSync(folder('live', stray)), 'an object with no row has no cached frames left');
        assert.ok(!fs.existsSync(folder('other', kept)), 'a folder under the wrong tenant is removed');
        assert.ok(fs.existsSync(folder('live', kept)), 'a ready object keeps its cached frames');
        assert.ok(fs.existsSync(path.join(framesRoot, '.work')), 'the work folder is left alone');
        const keptAsset = await request(keptUrl);
        assert.strictEqual(keptAsset.status, 200, 'the ready object still serves its cached frame');

        assert.deepStrictEqual(await service.sweepRemoved(), { checked: 1, removed: 0 }, 'a second sweep has nothing to do');

        // Restored, the object rebuilds its frame on demand from its source.
        await model.restore(await model.getObject(removed));
        const rebuilt = await request(`/v1/frames/${removed}?at_ms=0`);
        assert.strictEqual(rebuilt.status, 200, rebuilt.text.slice(0, 300));
        assert.strictEqual((await request(rebuilt.body.frame.url)).status, 200, 'the rebuilt frame is served');
        assert.ok(fs.existsSync(folder('live', removed)), 'the rebuilt frame is cached again');

        console.log('frame removal sweep: deleted, missing and wrong-tenant frame folders erased; ready and restored objects keep serving');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
