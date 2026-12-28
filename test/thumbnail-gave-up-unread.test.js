'use strict';
// A saved give-up (thumbnail_gave_up) is a verdict on bytes, so only draws that read them count toward it. Real ffmpeg
// and ffprobe against a stub store:
//  - the store answers 503 to three draws (a B2 outage): the fourth ask answers 404 for the week as before, nothing is
//    saved, and once those failures age out the healthy file is drawn (a VOD, and a clip of one);
//  - three asks meet another draw of the item still running (the drawer is busy): nothing is saved;
//  - ffmpeg cannot start (not on PATH during a deploy): nothing is saved for a local file either;
//  - the store hands over bytes that hold no frame: ffmpeg read them, and the give-up is saved, as the change meant.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const express = require('express');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
        console.log('thumbnail-gave-up-unread: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumbunread-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const db = require('../server/db/database');
    const storage = require('../server/vod/vod-storage');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    await db.upsertApp({ app_id: 'gu', api_key: 'gu-key-unread' });
    const V = process.env.VOD_PATH;

    const video = path.join(tmp, 'real.webm');
    const mk = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x90:rate=10', '-c:v', 'libvpx', video]);
    assert.strictEqual(mk.status, 0, String(mk.stderr));
    const real = fs.readFileSync(video);
    const junk = Buffer.alloc(8192, 0x5a);

    // The store: per key, `down` (503), `stall` (held until released), `junk` (bytes with no frame) or `ok`.
    const mode = new Map();
    const stalled = [];
    let stallSeen = null;
    const store = http.createServer((req, res) => {
        const key = decodeURIComponent(req.url.slice(1).split('?')[0]);
        const m = mode.get(key) || 'ok';
        if (m === 'down') { res.writeHead(503); return res.end('unavailable'); }
        if (m === 'stall') { stalled.push(res); if (stallSeen) stallSeen(); return undefined; }
        const body = m === 'junk' ? junk : real;
        res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': body.length });
        return res.end(body);
    });
    await new Promise((r) => store.listen(0, '127.0.0.1', r));
    storage.headObject = async (provider, key) => ({ size: mode.get(key) === 'junk' ? junk.length : real.length, etag: `"${key}"` });
    storage.resolveMediaSource = async (v) => {
        if (v.file_path && fs.existsSync(v.file_path)) return { kind: 'file', value: v.file_path };
        return { kind: 'url', value: `http://127.0.0.1:${store.address().port}/${encodeURIComponent(v.storage_key)}?sig=1`, provider: 'b2', key: v.storage_key };
    };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const post = (p) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/v1/gu/thumbnails/${p}`, method: 'POST',
            headers: { Authorization: 'Bearer gu-key-unread', 'Content-Length': 0 } },
        (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); });
        req.on('error', reject);
        req.end();
    });
    const remoteVod = async (key) => Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, storage_provider, storage_key)
        VALUES ('gu', 't', ?, ?, 1, 'public', 'ok', 'b2', ?) RETURNING id`, [path.join(V, `${key}-offloaded.webm`), real.length, `vods/${key}.webm`])).lastInsertRowid);
    const gaveUp = async (id) => (await db.get('SELECT thumbnail_gave_up FROM vods WHERE id = ?', [id])).thumbnail_gave_up;
    const weekOn = async (id) => db.run(`UPDATE media_jobs SET created_at = '2026-01-01 00:00:00' WHERE app_id = 'gu' AND params = ?`, [JSON.stringify({ kind: 'vod', id })]);

    try {
        // 1. A B2 outage: three draws the store answered 503.
        const outage = await remoteVod('outage');
        mode.set('vods/outage.webm', 'down');
        for (let i = 0; i < 3; i++) assert.strictEqual((await post(`vod/${outage}`)).status, 500, 'a failed draw, as before');
        mode.set('vods/outage.webm', 'ok');
        const fourth = await post(`vod/${outage}`);
        assert.strictEqual(fourth.status, 404, 'still given up for the week, as before');
        assert.strictEqual(await gaveUp(outage), null, 'a store that did not answer is no verdict on the bytes');
        await weekOn(outage);
        const later = await post(`vod/${outage}`);
        assert.strictEqual(later.status, 200, `the healthy file is drawn once the failures age out: ${JSON.stringify(later.body)}`);
        assert.ok(later.body.url, 'a picture');

        // The same for a clip (its picture comes from its recording's stored copy, through generateClipThumbnail).
        const clipVod = await remoteVod('clip-outage');
        const clip = Number((await db.run(`INSERT INTO clips (app_id, vod_id, title, file_path, start_time, end_time, duration_seconds, is_public, visibility, status)
            VALUES ('gu', ?, 'c', NULL, 0.5, 3, 2.5, 1, 'public', 'ready') RETURNING id`, [clipVod])).lastInsertRowid);
        mode.set('vods/clip-outage.webm', 'down');
        for (let i = 0; i < 3; i++) assert.strictEqual((await post(`clip/${clip}`)).status, 500);
        mode.set('vods/clip-outage.webm', 'ok');
        assert.strictEqual((await post(`clip/${clip}`)).status, 404);
        assert.strictEqual((await db.get('SELECT thumbnail_gave_up FROM clips WHERE id = ?', [clip])).thumbnail_gave_up, null, 'nor for a clip');
        await db.run(`UPDATE media_jobs SET created_at = '2026-01-01 00:00:00' WHERE app_id = 'gu' AND params = ?`, [JSON.stringify({ kind: 'clip', id: clip })]);
        assert.strictEqual((await post(`clip/${clip}`)).status, 200, 'the clip is drawn once the failures age out');

        // 2. Another draw of the item is still running (finalize, a cut): the drawer answers busy.
        const busy = await remoteVod('busy');
        mode.set('vods/busy.webm', 'stall');
        const seen = new Promise((r) => { stallSeen = r; });
        const first = thumbs.generateVodThumbnail(busy, `http://127.0.0.1:${store.address().port}/${encodeURIComponent('vods/busy.webm')}?sig=1`);
        await seen;
        for (let i = 0; i < 3; i++) assert.strictEqual((await post(`vod/${busy}`)).status, 500);
        mode.set('vods/busy.webm', 'down');
        for (const res of stalled.splice(0)) { res.writeHead(503); res.end(); }
        assert.strictEqual(await first, null);
        assert.strictEqual((await post(`vod/${busy}`)).status, 404);
        assert.strictEqual(await gaveUp(busy), null, 'a busy drawer read nothing');

        // 3. ffmpeg cannot start (gone from PATH for a moment): a local file, nothing read.
        const localFile = path.join(V, 'local-real.webm');
        fs.copyFileSync(video, localFile);
        const local = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
            VALUES ('gu', 't', ?, ?, 1, 'public', 'ok') RETURNING id`, [localFile, real.length])).lastInsertRowid);
        const PATH = process.env.PATH;
        process.env.PATH = path.join(tmp, 'no-bin');
        try {
            for (let i = 0; i < 3; i++) assert.strictEqual((await post(`vod/${local}`)).status, 500);
        } finally { process.env.PATH = PATH; }
        assert.strictEqual((await post(`vod/${local}`)).status, 404);
        assert.strictEqual(await gaveUp(local), null, 'ffmpeg that never ran read nothing');

        // 4. Bytes the store hands over that hold no frame: read three times, no frame: saved, as the change meant.
        const bad = await remoteVod('junk');
        mode.set('vods/junk.webm', 'junk');
        for (let i = 0; i < 3; i++) assert.strictEqual((await post(`vod/${bad}`)).status, 500);
        assert.strictEqual((await post(`vod/${bad}`)).status, 404);
        assert.match(String(await gaveUp(bad)), /:vods\/junk\.webm:"vods\/junk\.webm":8192$/, 'bytes read with no frame are given up on');
        await weekOn(bad);
        const kept = await post(`vod/${bad}`);
        assert.strictEqual(kept.status, 404, 'and that outlives the week');
        assert.match(kept.body.reason, /tries on the same file/);

        console.log('✅ thumbnails: only draws that read the bytes are kept as a give-up');
    } finally {
        server.close();
        store.close();
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
