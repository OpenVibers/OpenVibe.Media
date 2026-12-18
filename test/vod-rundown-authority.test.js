'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { once } = require('node:events');

async function main() {
    process.env.OV_NETWORK_URL = 'https://network.example.invalid';
    const express = require('express');
    const { serviceAuth } = require('openvibe-contracts');
    const auth = require('../server/auth');
    const db = require('../server/db/database');
    const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
    auth._setNetworkPublicKeyForTests(signing.publicKey.export({ type: 'spki', format: 'pem' }));
    const now = Math.floor(Date.now() / 1000);
    const token = (over = {}) => serviceAuth.signServiceToken({
        iss: process.env.OV_NETWORK_URL, sub: 'svc:live', actor_type: 'service',
        aud: ['openvibe.media'], cap: ['media.object.read'], ns: ['live'],
        iat: now, exp: now + 300, jti: 'tok_rundown_authority_01', ...over,
    }, signing.privateKey);
    const live = token();

    const appKey = ['test', 'live', 'authority-fixture'].join('-');
    await db.upsertApp({ app_id: 'live', api_key: appKey });
    await db.upsertApp({ app_id: 'other', api_key: ['test', 'other', 'authority-fixture'].join('-') });
    async function createVod(appId, visibility) {
        const { lastInsertRowid } = await db.createVod({
            app_id: appId, stream_id: 701, visibility, title: 'Metadata must not appear',
            file_path: '/fixture-only/not-a-real-file.mp4', file_size: 1024,
        });
        return Number(lastInsertRowid);
    }
    const vod = await createVod('live', 'public');
    const foreign = await createVod('other', 'public');
    const hidden = await createVod('live', 'private');
    const ordinary = await createVod('live', 'public');
    await db.run('UPDATE vods SET watch_id = NULL WHERE id = ?', [vod]);

    const app = express();
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/', require('../server/public/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    async function get(path, bearer, extra = {}) {
        const headers = { ...extra, Accept: 'application/json' };
        if (bearer) headers.Authorization = `Bearer ${bearer}`;
        const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
        return { status: r.status, cache: r.headers.get('cache-control'),
            proof: r.headers.get('x-ov-fresh-read'), body: await r.json() };
    }
    const path = (id, stream = 701, tenant = 'live') => `/api/v1/${tenant}/vods/${id}/rundown-authority?stream_id=${stream}`;
    const yes = (visibility) => ({ status: 200, cache: 'no-store', proof: '1', body: { exists: true, visibility } });
    const no = { status: 200, cache: 'no-store', proof: '1', body: { exists: false, visibility: null } };

    const realGet = db.get;
    let reads = 0;
    let unavailable = false;
    db.get = async (sql, args) => {
        if (!sql.includes('WITH recording AS')) return realGet(sql, args);
        reads++;
        if (unavailable) throw new Error('synthetic database outage, not public metadata');
        return realGet(sql, args);
    };
    try {
        for (const [bearer, pathname, extra] of [
            [null, path(vod), {}],
            [appKey, path(vod), {}],
            [token({ sub: 'svc:other' }), path(vod), {}],
            [token({ ns: ['other'] }), path(vod), {}],
            [token({ cap: ['media.object.list'] }), path(vod), {}],
            [token({ aud: ['openvibe.live'] }), path(vod), {}],
            [live, path(foreign, 701, 'other'), {}],
            [live, path(vod), { 'x-ov-user-id': 'bad' }],
            [live, path(vod) + '&stream_id=701', {}],
        ]) {
            const denied = await get(pathname, bearer, extra);
            assert.ok([401, 403, 404].includes(denied.status), JSON.stringify([pathname, denied]));
            assert.equal(denied.cache, 'no-store');
            assert.equal(denied.proof, null);
            assert.equal(denied.body?.exists, undefined);
        }
        assert.equal(reads, 0, 'unauthorized and malformed requests never read recording state');

        assert.deepEqual(await get(path(vod), live), yes('public'));
        assert.equal(reads, 1);
        assert.deepEqual(await get(path(vod, 702), live), no, 'wrong stream never resolves the VOD');
        assert.deepEqual(await get(path(foreign), live), no, 'wrong tenant is indistinguishable from absent');
        assert.deepEqual(await get(path(555555), live), no);
        assert.deepEqual(await get(path(hidden), live), yes('private'));
        const detail = await get(`/api/v1/live/vods/${ordinary}`, appKey);
        assert.equal(detail.status, 200);
        assert.deepEqual([detail.body.id, detail.body.app_id, detail.body.title, detail.body.visibility, detail.body.status],
            [ordinary, 'live', 'Metadata must not appear', 'public', 'ready'], 'ordinary app-key detail still has its existing shape');
        assert.match(detail.body.watch_id, /^[A-Za-z0-9_-]{11}$/);
        assert.equal(detail.body.exists, undefined);
        assert.equal(detail.proof, null);
        assert.deepEqual(await get(`/v/${hidden}`), await get('/v/555555'), 'public playback still hides private and missing identically');
        assert.equal((await get(`/v/${hidden}`)).status, 404);

        await db.run("UPDATE vods SET visibility = 'unlisted', is_public = 0 WHERE id = ?", [vod]);
        assert.deepEqual(await get(path(vod), live), yes('link'), 'legacy change is visible on the next request');
        await db.run("INSERT INTO shares (service,kind,resource_id,owner_subject,audience) VALUES ('media','vod',?,'{}'::jsonb,'people')", [String(vod)]);
        assert.deepEqual(await get(path(vod), live), yes('people'));
        await db.run("UPDATE shares SET audience = 'private' WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(vod)]);
        assert.deepEqual(await get(path(vod), live), yes('private'));
        await db.run("UPDATE shares SET audience = 'public' WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(vod)]);
        assert.deepEqual(await get(path(vod), live), yes('link'), 'a conflicting share cannot widen the legacy row');
        await db.run("UPDATE vods SET is_recording = 1 WHERE id = ?", [vod]);
        assert.deepEqual(await get(path(vod), live), no);
        await db.run("UPDATE vods SET is_recording = 0, clips_only = 1 WHERE id = ?", [vod]);
        assert.deepEqual(await get(path(vod), live), no);
        await db.run("UPDATE vods SET clips_only = 0, file_size = 0 WHERE id = ?", [vod]);
        assert.deepEqual(await get(path(vod), live), no, 'a record without finished bytes is not eligible');
        unavailable = true;
        assert.deepEqual(await get(path(vod), live), { status: 503, cache: 'no-store', proof: null,
            body: { error: 'Recording authority unavailable' } });
        const row = await db.get('SELECT watch_id,duration_seconds,last_accessed_at,view_count FROM vods WHERE id = ?', [vod]);
        assert.equal(row.watch_id, null);
        assert.equal(Number(row.duration_seconds), 0);
        assert.equal(row.last_accessed_at, null);
        assert.equal(Number(row.view_count), 0);
    } finally {
        db.get = realGet;
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('vod rundown authority: exact signed Live scope, direct current store, no metadata or read repair');
}

main().catch((err) => { console.error(err); process.exit(1); });
