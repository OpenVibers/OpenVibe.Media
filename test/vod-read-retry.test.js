'use strict';
// The v1 VOD and clip bytes (/v/:id, /c/:id, server/public/routes.js) of a recording whose cloud copy is stored but
// could not be served just now are a refusal to retry (503 + Retry-After), never the 404 "Media file unavailable" of a
// missing recording (plan new 117). vod-storage.resolvePlayback passes the router's stored-copy count back for this.
// The privacy checks still come first: a private recording read without a valid signature is the same 404 as a
// missing id and no store is asked, and a recording with no stored copy at all is still the 404.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const dir = (n) => { const d = path.join(os.tmpdir(), `ov-media-vrr-${n}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), PASTES_PATH: dir('pastes'),
        THUMBNAILS_PATH: dir('thumbnails'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'http://127.0.0.1:9', RELEASE_COMMIT: 'abcdef1234567',
    });
    for (const k of ['MEDIA_B2_ENDPOINT', 'MEDIA_B2_BUCKET', 'MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'EVENTS_URL']) process.env[k] = '';

    const db = require('../server/db/database');
    db.getDb();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await require('../server/vod/tier-config').init(require('../server/vod/vod-storage').DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/cost-tiers').init({ log: { info() {}, warn() {}, error() {} } });

    // B2 holds the recordings. The store is the stub: `store` decides whether it signs the read or refuses it.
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

    // 71: a private VOD whose only copy is on B2. 72: a private VOD whose object records its B2 copy as gone.
    // 73: a private clip on B2.
    const goneObj = `obj-vrr-gone-${Date.now()}`;
    await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, lifecycle_status, visibility, mime_type, size_bytes, canonical_provider, canonical_key, created_at)
                  VALUES (?, 'live', 'media', 'vod', 'ready', 'private', 'video/mp4', 4096, 'b2', 'vods/vod-live-72.mp4', ov_now())`, [goneObj]);
    await db.run(`INSERT INTO media_locations (object_id, provider, state, key, size_bytes, verified_at) VALUES (?, 'b2', 'missing', 'vods/vod-live-72.mp4', 4096, ov_now())`, [goneObj]);
    await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, is_recording, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                  VALUES (71, 'live', 5, 'Stored', 'vod-live-71.mp4', 0, 'private', 0, 'b2', 'vods/vod-live-71.mp4')`);
    await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, is_recording, storage_provider, storage_key, object_id) OVERRIDING SYSTEM VALUE
                  VALUES (72, 'live', 5, 'Gone', 'vod-live-72.mp4', 0, 'private', 0, 'b2', 'vods/vod-live-72.mp4', ?)`, [goneObj]);
    await db.run(`INSERT INTO clips (id, app_id, user_id, vod_id, title, status, visibility, is_public, file_path, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                  VALUES (73, 'live', 5, 71, 'Clip', 'ready', 'private', 0, 'clip-live-73.mp4', 'b2', 'clips/clip-live-73.mp4')`);

    const express = require('express');
    const app = express();
    app.use('/', require('../server/public/routes'));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p) => new Promise((resolve, reject) => {
        http.get(base + p, { headers: { accept: 'video/*' } }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); }).on('error', reject);
    });
    const signing = require('../server/objects/signing');
    const signedPath = (kind, id) => { const u = new URL(signing.signedMediaUrl(kind, id, 3600).url); return `${u.pathname}${u.search}`; };
    const busy = (r, what) => {
        assert.strictEqual(r.status, 503, `${what}: a stored copy the store refused is a 503, not a missing recording: ${r.status} ${r.body}`);
        assert.strictEqual(r.headers['retry-after'], '30', `${what}: it says when to try again`);
        assert.strictEqual(r.headers['cache-control'], 'no-store', `${what}: the refusal is never cached`);
        const body = JSON.parse(r.body);
        assert.strictEqual(body.code, 'media.storage_unavailable');
        assert.strictEqual(body.retry_after_seconds, 30);
    };

    try {
        // Two ordinary player reads at once, on a cold process, while the store refuses: both are "try again".
        const [a, b] = await Promise.all([get(signedPath('vod', 71)), get(signedPath('vod', 71))]);
        busy(a, 'first /v read');
        busy(b, 'second /v read');
        assert.ok(presigns >= 2, `the store was really asked: ${presigns}`);
        busy(await get(signedPath('clip', 73)), '/c read');

        // Privacy first: no signature, or a wrong one, is the same 404 as a missing id, and the store is not asked.
        presigns = 0;
        for (const p of ['/v/71', `/v/71?exp=9999999999&sig=${'0'.repeat(64)}`, '/c/73', '/v/99999']) {
            const r = await get(p);
            assert.strictEqual(r.status, 404, `${p} stays a 404: ${r.status} ${r.body}`);
            assert.strictEqual(r.headers['retry-after'], undefined, `${p} gives no hint that bytes exist`);
            assert.ok(!/storage_unavailable/.test(r.body), `${p} does not say the bytes are stored`);
        }
        assert.strictEqual(presigns, 0, 'an unsigned read never reaches the store');

        // A recording with no stored copy at all is still not found.
        const gone = await get(signedPath('vod', 72));
        assert.deepStrictEqual([gone.status, JSON.parse(gone.body).error], [404, 'Media file unavailable'], `no stored copy is a 404: ${gone.body}`);
        assert.strictEqual(gone.headers['retry-after'], undefined);

        // The store answers again: the same retry is served.
        store = 'up';
        const again = await get(signedPath('vod', 71));
        assert.strictEqual(again.status, 302, `the retry is served once the store is back: ${again.status} ${again.body}`);
        assert.ok(String(again.headers.location).startsWith('https://b2.test/b2/vods/vod-live-71.mp4'), again.headers.location);

        // restored-local-gone: a tier move verified 71's B2 copy, then the VOD was restored to local disk (the row says
        // 'local', the B2 canonical copy is kept). When the disk copy is gone, the retained B2 copy is still stored:
        // "try again" while the store refuses, a redirect once it answers, never the 404 of a missing recording.
        const model = require('../server/objects/model');
        await model.afterTierMove(71, ['b2']);
        const localFile = vodStorage.localPathForVod(await db.get('SELECT * FROM vods WHERE id = 71'));
        fs.writeFileSync(localFile, Buffer.alloc(4096, 1));
        assert.strictEqual((await vodStorage.moveToHot(71)).ok, true, 'restored to local');
        const restored = await db.get('SELECT * FROM vods WHERE id = 71');
        assert.strictEqual(restored.storage_provider, 'local');
        const b2Loc = async () => (await model.listLocations(restored.object_id)).find((l) => l.provider === 'b2');
        assert.strictEqual((await b2Loc())?.state, 'present', 'the restore keeps the B2 copy');
        assert.strictEqual((await get(signedPath('vod', 71))).status, 200, 'the local copy is served from disk');

        fs.unlinkSync(localFile);
        store = 'down';
        presigns = 0;
        busy(await get(signedPath('vod', 71)), 'restored /v read, disk copy gone, store down');
        assert.ok(presigns >= 1, `the retained B2 copy was really asked for: ${presigns}`);
        store = 'up';
        const back = await get(signedPath('vod', 71));
        assert.strictEqual(back.status, 302, `the retained B2 copy is served: ${back.status} ${back.body}`);
        assert.ok(String(back.headers.location).startsWith('https://b2.test/b2/vods/vod-live-71.mp4'), back.headers.location);
        // Still private first: without a signature it is the 404 of a missing id, and no store is asked.
        presigns = 0;
        assert.strictEqual((await get('/v/71')).status, 404);
        assert.strictEqual(presigns, 0, 'an unsigned read of the restored VOD never reaches the store');

        // The local copy returns: served from disk again.
        fs.writeFileSync(localFile, Buffer.alloc(4096, 1));
        assert.strictEqual((await get(signedPath('vod', 71))).status, 200, 'the returned local copy is served');
        // The last copy missing (disk gone, B2 recorded gone): not found, no hint to retry.
        fs.unlinkSync(localFile);
        await model.setLocationState((await b2Loc()).id, { state: 'missing' });
        const lost = await get(signedPath('vod', 71));
        assert.deepStrictEqual([lost.status, JSON.parse(lost.body).error], [404, 'Media file unavailable'], `no copy left is a 404: ${lost.body}`);
        assert.strictEqual(lost.headers['retry-after'], undefined);

        console.log('vod-read-retry: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
