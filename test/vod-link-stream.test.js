'use strict';
// PUT /vods/:id { stream_id } (12-05): the owning app files a VOD under its own stream once. OpenRestream records a
// robot's or a WHIP encoder's session into Media before Live has a stream row for it, so the VOD had no stream_id and
// Live's stream read "Not recorded" though the recording was there (47 of 90 Live VODs in a week). Live now links them.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-link-stream-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        MEDIA_PUBLIC_URL: 'https://media.test',
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
    });
    delete process.env.MEDIA_DRILL;

    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = db.getDb();
    const ins = raw.prepare(`INSERT INTO vods (id, app_id, stream_id, title, file_path, is_public, visibility, is_recording, health_status, created_at, duration_seconds) OVERRIDING SYSTEM VALUE
        VALUES (?, 'games', ?, ?, '/x/v.mp4', 1, 'public', 0, 'ok', '2026-12-04 02:01:00', 60) RETURNING id`);
    await ins.run(1, null, 'Robot session');
    await ins.run(2, 77, 'Already filed');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const put = async (id, body) => {
        const res = await fetch(`${base}/api/v1/games/vods/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer games-key' }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    const streamOf = async (id) => (await db.get('SELECT stream_id FROM vods WHERE id = ?', [id])).stream_id;
    try {
        assert.strictEqual((await put(1, { stream_id: 'x' })).status, 400, 'a stream id that is not a positive integer is refused');
        assert.strictEqual(await streamOf(1), null);

        assert.strictEqual((await put(1, { stream_id: 3222 })).status, 200, 'the app files an unfiled VOD under its stream');
        assert.strictEqual(Number(await streamOf(1)), 3222);
        assert.strictEqual((await put(1, { stream_id: 3222 })).status, 200, 'linking the same stream again is fine (a retried event)');

        const moved = await put(1, { stream_id: 3223 });
        assert.strictEqual(moved.status, 409, 'a VOD filed under a stream is never moved to another');
        assert.strictEqual(moved.body.code, 'media.vod.stream_linked');
        assert.strictEqual(Number(await streamOf(1)), 3222);
        assert.strictEqual((await put(2, { stream_id: 99 })).status, 409, 'nor is one the recorder filed itself');
        assert.strictEqual(Number(await streamOf(2)), 77);

        assert.strictEqual((await put(1, { title: 'Renamed' })).status, 200, 'other updates leave the stream alone');
        assert.strictEqual(Number(await streamOf(1)), 3222);
    } finally { server.close(); }

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('vod link stream: the app files a VOD under its stream once; never moved, never by bad input');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
