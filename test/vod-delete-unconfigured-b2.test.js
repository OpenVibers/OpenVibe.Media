'use strict';
// DELETE /api/v1/:app/vods/:id on a host where R2 is configured and B2 is not. B2 is the canonical copy of every VOD
// that left local: a promoted (R2) VOD keeps it, and so does one restored to local (storage_key set), the same rule the
// object model projects its locations with (objects/model.js tieredLocations). That B2 copy is still there and nothing
// here can remove it (no client, no retry, the daily clean-up lists configured remotes only), so the answer must say
// so, never "VOD deleted" with state deleted. Also: a retention hold that lands between the route's check and the
// byte delete is named, and the admin bulk delete reports each VOD's stored copies the same way.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-del-unconf-b2-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const r2 = new Map();
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
            const key = rest.join('/');
            if (bucket !== 'r2-bucket') { res.writeHead(404); return res.end(); }
            if (req.method === 'DELETE') { r2.delete(key); res.writeHead(204); return res.end(); }
            if (!r2.has(key)) { res.writeHead(404); return res.end(); }
            res.writeHead(200, { 'Content-Length': r2.get(key), ETag: '"e"' });
            res.end(req.method === 'GET' ? Buffer.alloc(r2.get(key)) : undefined);
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    for (const k of ['MEDIA_B2_ENDPOINT', 'MEDIA_B2_BUCKET', 'MEDIA_B2_KEY_ID', 'MEDIA_B2_APP_KEY']) delete process.env[k];
    Object.assign(process.env, {
        MEDIA_DATA_DIR: path.join(tmp, 'data'), VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_R2_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        MEDIA_PUBLIC_URL: 'https://media.test',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    const vodRoutes = require('../server/vod/routes');
    const express = require('express');
    assert.ok(storage.providerConfigured('r2') && !storage.providerConfigured('b2'));
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-unconf-b2' });
    const ins = db.getDb().prepare(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                                    VALUES (?, 'live', 'v', ?, 3, 1, 'public', 60, ?, ?) RETURNING id`);
    const file = (name) => { const p = path.join(process.env.VOD_PATH, name); fs.writeFileSync(p, 'abc'); return p; };
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', vodRoutes);
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const call = async (method, p, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live${p}`, {
            method, headers: { authorization: 'Bearer live-key-unconf-b2', ...(body ? { 'content-type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, body: await r.json() };
    };
    const del = (id) => call('DELETE', `/vods/${id}`);

    // ── Promoted VOD (plays from R2, configured): its B2 canonical copy stays, and the answer says so ──
    r2.set('vods/vod-live-1-1758000000001.webm', 3);
    await ins.run(1, '/old/vod-live-1-1758000000001.webm', 'r2', 'vods/vod-live-1-1758000000001.webm');
    let r = await del(1);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.deletion, { state: 'incomplete', copies: [
        { where: 'local', primary: false, result: 'not_there' },
        { where: 'b2', primary: false, result: 'failed', reason: 'not_configured' },
        { where: 'r2', primary: true, result: 'deleted' },
    ] });
    assert.strictEqual(r.body.message, 'VOD deleted; 1 stored copy not deleted (b2 is not configured here)');
    assert.ok(!r2.size, 'the configured remote is still deleted');
    console.log('✅ a promoted VOD: its B2 copy on an unconfigured B2 is reported as not deleted');

    // ── Restored to local (storage_key kept): the B2 canonical copy stays too ──
    const v2 = file('vod-live-2-1758000000002.webm');
    await ins.run(2, v2, 'local', 'vods/vod-live-2-1758000000002.webm');
    r = await del(2);
    assert.deepStrictEqual([r.status, r.body.deletion], [200, { state: 'incomplete', copies: [
        { where: 'local', primary: true, result: 'deleted' },
        { where: 'b2', primary: false, result: 'failed', reason: 'not_configured' },
        { where: 'r2', primary: false, result: 'deleted' },
    ] }]);
    assert.strictEqual(r.body.message, 'VOD deleted; 1 stored copy not deleted (b2 is not configured here)');
    assert.ok(!fs.existsSync(v2));
    console.log('✅ a restored-local VOD: its B2 copy on an unconfigured B2 is reported as not deleted');

    // ── Never left local (no storage_key): no B2 copy is expected, the unconfigured B2 is not listed ──
    const v3 = file('vod-live-3-1758000000003.webm');
    await ins.run(3, v3, 'local', null);
    r = await del(3);
    assert.deepStrictEqual([r.status, r.body.message, r.body.deletion], [200, 'VOD deleted', { state: 'deleted', copies: [
        { where: 'local', primary: true, result: 'deleted' },
        { where: 'r2', primary: false, result: 'deleted' },
    ] }]);
    console.log('✅ a local-only VOD: the unconfigured B2 that held nothing is not listed');

    // ── A hold that lands after the route's check: the bytes stay, and the answer says so ──
    const v4 = file('vod-live-4-1758000000004.webm');
    await ins.run(4, v4, 'local', null);
    const isHeldRow = model.isHeldRow;
    let asked = 0;
    model.isHeldRow = async () => ++asked > 1;   // the route's check: not held; the byte delete's: held
    try { r = await del(4); } finally { model.isHeldRow = isHeldRow; }
    assert.deepStrictEqual([r.status, r.body.message, r.body.deletion], [200, 'VOD deleted; its stored copies are kept under a retention hold', { state: 'held', copies: [] }]);
    assert.ok(fs.existsSync(v4), 'the held bytes stay');
    console.log('✅ a hold placed during the delete is named, never "VOD deleted"');

    // ── Admin bulk delete: each VOD's stored copies are reported as the single delete reports them ──
    r2.set('vods/vod-live-5-1758000000005.webm', 3);
    await ins.run(5, '/old/vod-live-5-1758000000005.webm', 'r2', 'vods/vod-live-5-1758000000005.webm');
    r = await call('DELETE', '/admin/storage/vods/bulk', { ids: [5] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.results, [{ id: 5, ok: true, deletion: { state: 'incomplete', copies: [
        { where: 'local', primary: false, result: 'not_there' },
        { where: 'b2', primary: false, result: 'failed', reason: 'not_configured' },
        { where: 'r2', primary: true, result: 'deleted' },
    ] } }]);
    assert.ok(!r2.size);
    console.log('✅ the admin bulk delete reports each stored copy');

    console.log('vod delete unconfigured b2: all checks passed');
    server.close();
    s3.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
