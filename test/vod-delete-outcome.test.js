'use strict';
// DELETE /api/v1/:app/vods/:id says what really happened to each stored copy (plan 16), against a fake S3 spoken to
// by the real AWS SDK:
//   - every copy gone (local primary, its master, B2, R2): state deleted, each copy listed, "VOD deleted";
//   - a remote that refuses the delete: listed as retrying with when, state retrying, and the retry then removes it;
//   - a remote slower than the wait: state in_progress, never a claimed success;
//   - a row with no file: nothing_stored; a held VOD is still refused and keeps its bytes.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-del-outcome-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    const refuse = new Set();   // buckets whose deletes answer 403 (not retried by the SDK)
    let slowMs = 0;
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', async () => {
            if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
            const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            if (req.method === 'DELETE') {
                if (refuse.has(bucket)) { res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>AccessDenied</Code></Error>'); }
                store.delete(key); res.writeHead(204); return res.end();
            }
            if (!store.has(key)) { res.writeHead(404); return res.end(); }
            res.writeHead(200, { 'Content-Length': store.get(key), ETag: '"e"' });
            res.end(req.method === 'GET' ? Buffer.alloc(store.get(key)) : undefined);
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        MEDIA_DATA_DIR: path.join(tmp, 'data'), VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        MEDIA_PUBLIC_URL: 'https://media.test',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    const vodRoutes = require('../server/vod/routes');
    const express = require('express');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-del' });
    const raw = db.getDb();
    const ins = raw.prepare(`INSERT INTO vods (id, app_id, title, file_path, master_file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                             VALUES (?, 'live', 'v', ?, ?, 3, 1, 'public', 60, ?, ?) RETURNING id`);
    const file = (name) => { const p = path.join(process.env.VOD_PATH, name); fs.writeFileSync(p, 'abc'); return p; };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', vodRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const del = async (id) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live/vods/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer live-key-del' } });
        return { status: r.status, body: await r.json() };
    };
    const gone = async (id) => !(await db.get('SELECT id FROM vods WHERE id = ?', [id]));

    // ── Every copy goes: local (primary), its master, B2 and R2 ──
    const v1 = file('vod-live-1-1758000000001.webm');
    const m1 = file('vod-live-1-1758000000001.master.mkv');
    await ins.run(1, v1, m1, 'local', null);
    buckets['b2-bucket'].set('vods/vod-live-1-1758000000001.webm', 3);
    buckets['r2-bucket'].set('vods/vod-live-1-1758000000001.webm', 3);
    let r = await del(1);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.message, 'VOD deleted');
    assert.deepStrictEqual(r.body.deletion, { state: 'deleted', copies: [
        { where: 'local', primary: true, result: 'deleted' },
        { where: 'b2', primary: false, result: 'deleted' },
        { where: 'r2', primary: false, result: 'deleted' },
        { where: 'local', file: 'master', primary: false, result: 'deleted' },
    ] });
    assert.ok(!fs.existsSync(v1) && !fs.existsSync(m1) && !buckets['b2-bucket'].size && !buckets['r2-bucket'].size);
    assert.ok(await gone(1));
    console.log('✅ every stored copy deleted is listed, state deleted');

    // ── A remote that refuses: retrying, then the retry removes it ──
    storage._setDeleteRetryDelays([20, 20, 20]);
    buckets['b2-bucket'].set('vods/vod-live-2-1758000000002.webm', 3);
    buckets['r2-bucket'].set('vods/vod-live-2-1758000000002.webm', 3);
    await ins.run(2, '/old/vod-live-2-1758000000002.webm', null, 'r2', 'vods/vod-live-2-1758000000002.webm');
    refuse.add('r2-bucket');
    r = await del(2);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.deletion, { state: 'retrying', copies: [
        { where: 'local', primary: false, result: 'not_there' },
        { where: 'b2', primary: false, result: 'deleted' },
        { where: 'r2', primary: true, result: 'retrying', retry_in_s: 1 },
    ] });
    assert.strictEqual(r.body.message, 'VOD deleted; 1 stored copy still being deleted (retrying)');
    assert.ok(await gone(2), 'the VOD row is gone even while a copy is retried');
    assert.ok(buckets['r2-bucket'].has('vods/vod-live-2-1758000000002.webm'), 'the refused copy is still there');
    refuse.delete('r2-bucket');
    for (let i = 0; i < 50 && buckets['r2-bucket'].size; i++) await new Promise((res) => setTimeout(res, 20));
    assert.ok(!buckets['r2-bucket'].size, 'the retry removed the R2 copy');
    console.log('✅ a refused remote is reported as retrying, and the retry removes it');

    // ── A remote slower than the wait: in_progress ──
    vodRoutes._setDeleteReportWait(100);
    slowMs = 600;
    await ins.run(3, '/old/vod-live-3-1758000000003.webm', null, 'b2', 'vods/vod-live-3-1758000000003.webm');
    r = await del(3);
    assert.deepStrictEqual([r.status, r.body.deletion, r.body.message], [200, { state: 'in_progress', copies: [] }, 'VOD deleted; its stored copies are still being deleted']);
    assert.ok(await gone(3));
    slowMs = 0;
    await new Promise((res) => setTimeout(res, 1500));
    vodRoutes._setDeleteReportWait(15_000);
    console.log('✅ a slow remote is reported as in progress');

    // ── No file: nothing_stored; a held VOD is refused and keeps its bytes ──
    await ins.run(4, null, null, 'local', null);
    r = await del(4);
    assert.deepStrictEqual([r.status, r.body.message, r.body.deletion], [200, 'VOD deleted', { state: 'nothing_stored', copies: [] }]);
    const v5 = file('vod-live-5-1758000000005.webm');
    await ins.run(5, v5, null, 'local', null);
    await model.sync('vod', 5);
    const obj = (await db.get('SELECT object_id FROM vods WHERE id = 5')).object_id;
    await model.placeHold({ object_id: obj, kind: 'evidence', reason: 'test', created_by: 'test' });
    r = await del(5);
    assert.deepStrictEqual([r.status, r.body.code], [409, 'media.object.held']);
    assert.ok(fs.existsSync(v5) && !(await gone(5)));
    console.log('✅ no file: nothing_stored; a held VOD keeps its bytes');

    console.log('vod delete outcome: all checks passed');
    server.close();
    s3.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
