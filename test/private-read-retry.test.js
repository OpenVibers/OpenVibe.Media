'use strict';
// A signed read of a private picture whose bytes are stored, but whose store refuses just now, is a refusal to retry
// (503 + Retry-After), never the 404 of a missing picture (plan new 117). A site's proxy that sees 404 draws a broken
// picture and stops; one that sees 503 + Retry-After tries again. The privacy checks still come first: without a valid
// signature the answer is the same 404 as a missing id, and an object with no stored copy at all is still a 404.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const dir = (n) => { const d = path.join(os.tmpdir(), `ov-media-prr-${n}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), PASTES_PATH: dir('pastes'),
        THUMBNAILS_PATH: dir('thumbnails'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'http://127.0.0.1:9', RELEASE_COMMIT: 'abcdef1234567',
    });
    for (const k of ['MEDIA_B2_ENDPOINT', 'MEDIA_B2_BUCKET', 'MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'EVENTS_URL']) process.env[k] = '';

    const db = require('../server/db/database');
    db.getDb();
    await db.upsertApp({ app_id: 'community', api_key: 'community-key' });
    await require('../server/vod/tier-config').init(require('../server/vod/vod-storage').DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/cost-tiers').init({ log: { info() {}, warn() {}, error() {} } });

    // B2 holds the picture. The store is the stub: `store` decides whether it signs the read or refuses it.
    const providers = require('../server/placement/providers');
    providers.isConfigured = (name) => name === 'local' || name === 'b2';
    const vodStorage = require('../server/vod/vod-storage');
    let store = 'down';
    let presigns = 0;
    vodStorage.presignGet = async (provider, key) => {
        presigns++;
        if (store === 'down') throw new Error('SlowDown: please reduce your request rate');
        return `https://b2.test/${provider}/${key}?X-Amz-Signature=abc`;
    };
    require('../server/placement/router').reset();

    const signing = require('../server/objects/signing');
    const objId = `obj-prr-${Date.now()}`;
    const goneId = `${objId}-gone`;
    for (const [id, state] of [[objId, 'present'], [goneId, 'missing']]) {
        await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, lifecycle_status, visibility, mime_type, size_bytes, canonical_provider, canonical_key, created_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ov_now())`, [id, 'community', 'media', 'screenshot', 'ready', 'private', 'image/png', 2048, 'b2', `objects/${id}.png`]);
        await db.run(`INSERT INTO media_locations (object_id, provider, state, key, size_bytes, verified_at) VALUES (?, ?, ?, ?, ?, ov_now())`,
            [id, 'b2', state, `objects/${id}.png`, 2048]);
    }

    const express = require('express');
    const objectsRoutes = require('../server/objects/routes');
    const app = express();
    app.use('/o', objectsRoutes.publicRouter);
    // A timeline segment of the same object goes through the same copy walk (sendSegmentRow).
    const segment = { seq: 1, name: 'seg-00001.m4s', durable_provider: 'b2', durability: 'durable', key: `tl/${objId}/seg-00001.m4s`, byte_offset: 0, byte_length: 512 };
    const lostSegment = { seq: 2, name: 'seg-00002.m4s', durable_provider: null, durability: 'pending', key: null, byte_offset: 0, byte_length: 512 };
    app.get('/seg/:n', async (req, res) => {
        const obj = await require('../server/objects/model').getObject(objId);
        await objectsRoutes.sendSegmentRow(req, res, { obj, closed: true }, req.params.n === '1' ? segment : lostSegment, 'source');
    });
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p) => new Promise((resolve, reject) => {
        http.get(base + p, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); }).on('error', reject);
    });
    const signedPath = (id) => { const u = new URL(signing.signedDownloadUrl(id, 3600).url); return `/o/${id}${u.search}`; };

    try {
        // Two ordinary image requests at once, on a cold process, while the store refuses: both are "try again".
        const [a, b] = await Promise.all([get(signedPath(objId)), get(signedPath(objId))]);
        for (const r of [a, b]) {
            assert.strictEqual(r.status, 503, `a stored picture the store refused is a 503, not a missing picture: ${r.status} ${r.body}`);
            assert.strictEqual(r.headers['retry-after'], '30', 'it says when to try again');
            assert.strictEqual(r.headers['cache-control'], 'no-store', 'the refusal is never cached');
            const body = JSON.parse(r.body);
            assert.strictEqual(body.code, 'media.storage_unavailable');
            assert.strictEqual(body.retry_after_seconds, 30);
        }
        assert.ok(presigns >= 2, `the store was really asked: ${presigns}`);

        // Privacy first: no signature, or a wrong one, is the same 404 as a missing id, and the store is not asked.
        presigns = 0;
        for (const p of [`/o/${objId}`, `/o/${objId}?exp=9999999999&sig=${'0'.repeat(64)}`, '/o/obj-prr-no-such-id']) {
            const r = await get(p);
            assert.deepStrictEqual([r.status, JSON.parse(r.body).error], [404, 'Not found'], `${p} stays a plain 404`);
            assert.strictEqual(r.headers['retry-after'], undefined, `${p} gives no hint that bytes exist`);
        }
        assert.strictEqual(presigns, 0, 'an unsigned read never reaches the store');

        // A picture with no stored copy at all is still not found, signed or not.
        const gone = await get(signedPath(goneId));
        assert.deepStrictEqual([gone.status, JSON.parse(gone.body).error], [404, 'Object bytes unavailable'], 'no stored copy is a 404');
        assert.strictEqual(gone.headers['retry-after'], undefined);

        // The segment walk: a stored segment the store refused is a 503 too; a segment with no copy is a 404.
        const seg = await get('/seg/1');
        assert.deepStrictEqual([seg.status, seg.headers['retry-after']], [503, '30'], `a refused stored segment is a 503: ${seg.status} ${seg.body}`);
        const lost = await get('/seg/2');
        assert.deepStrictEqual([lost.status, JSON.parse(lost.body).error], [404, 'Segment bytes unavailable'], 'a segment with no copy is a 404');

        // The store answers again: the same retry is served.
        store = 'up';
        const again = await get(signedPath(objId));
        assert.strictEqual(again.status, 302, `the retry is served once the store is back: ${again.status} ${again.body}`);
        assert.ok(String(again.headers.location).startsWith('https://b2.test/b2/'), again.headers.location);
        assert.strictEqual(again.headers['cache-control'], 'private, max-age=0');

        console.log('private-read-retry: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
