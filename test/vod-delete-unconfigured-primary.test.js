'use strict';
// DELETE /api/v1/:app/vods/:id on a host where the remote playback came from (storage_provider) is not configured:
// that copy is still there and nothing here can remove it (no client, no retry, the daily clean-up lists configured
// remotes only). The answer must say so, never "VOD deleted" with state deleted. B2 is configured, R2 is not.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-del-unconf-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const b2 = new Map();
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
            const key = rest.join('/');
            if (bucket !== 'b2-bucket') { res.writeHead(404); return res.end(); }
            if (req.method === 'DELETE') { b2.delete(key); res.writeHead(204); return res.end(); }
            if (!b2.has(key)) { res.writeHead(404); return res.end(); }
            res.writeHead(200, { 'Content-Length': b2.get(key), ETag: '"e"' });
            res.end(req.method === 'GET' ? Buffer.alloc(b2.get(key)) : undefined);
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    for (const k of ['MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'MEDIA_R2_ACCESS_KEY_ID', 'MEDIA_R2_SECRET_ACCESS_KEY']) delete process.env[k];
    Object.assign(process.env, {
        MEDIA_DATA_DIR: path.join(tmp, 'data'), VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_B2_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's',
        MEDIA_B2_REGION: 'us-west-004', AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        MEDIA_PUBLIC_URL: 'https://media.test',
    });
    const db = require('../server/db/database');
    const storage = require('../server/vod/vod-storage');
    const vodRoutes = require('../server/vod/routes');
    const express = require('express');
    assert.ok(storage.providerConfigured('b2') && !storage.providerConfigured('r2'));
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-unconf' });
    const ins = db.getDb().prepare(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                                    VALUES (?, 'live', 'v', ?, 3, 1, 'public', 60, ?, ?) RETURNING id`);
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', vodRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const del = async (id) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live/vods/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer live-key-unconf' } });
        return { status: r.status, body: await r.json() };
    };

    // ── Playback came from R2, R2 is not configured here: that copy stays, and the answer says so ──
    b2.set('vods/vod-live-1-1758000000001.webm', 3);
    await ins.run(1, '/old/vod-live-1-1758000000001.webm', 'r2', 'vods/vod-live-1-1758000000001.webm');
    let r = await del(1);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.deletion, { state: 'incomplete', copies: [
        { where: 'local', primary: false, result: 'not_there' },
        { where: 'b2', primary: false, result: 'deleted' },
        { where: 'r2', primary: true, result: 'failed', reason: 'not_configured' },
    ] });
    assert.strictEqual(r.body.message, 'VOD deleted; 1 stored copy not deleted (r2 is not configured here)');
    assert.ok(!b2.size, 'the configured remote is still deleted');
    console.log('✅ a primary copy on an unconfigured remote is reported as not deleted');

    // ── Playback came from B2 (configured): the unconfigured R2 is not listed and the delete is complete ──
    b2.set('vods/vod-live-2-1758000000002.webm', 3);
    await ins.run(2, '/old/vod-live-2-1758000000002.webm', 'b2', 'vods/vod-live-2-1758000000002.webm');
    r = await del(2);
    assert.deepStrictEqual([r.status, r.body.message, r.body.deletion], [200, 'VOD deleted', { state: 'deleted', copies: [
        { where: 'local', primary: false, result: 'not_there' },
        { where: 'b2', primary: true, result: 'deleted' },
    ] }]);
    console.log('✅ an unconfigured remote that held nothing is not listed');

    console.log('vod delete unconfigured primary: all checks passed');
    server.close();
    s3.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
