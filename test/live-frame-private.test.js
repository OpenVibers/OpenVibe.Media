'use strict';
// /live/:sel/frame.jpg serves a picture of a slot's in-progress recording only while that recording is public. A private
// or unlisted recording answers like an idle slot (404 and the offline card), with real ffmpeg on a real file: on the
// first request, on a cached frame after the recording is made private, when it is made private during the extraction,
// and when the slot's newest recording is private but an older public row is still marked recording. A failed
// visibility check is never read as public.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
        console.log('live frame private: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-live-frame-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_PGLITE_DIR = dir('pglite');   // run alone; under test/run.js the preloaded database is used
    process.env.APP_INTERNAL_URLS = '{}';   // numeric selectors never ask the app; nothing else is resolved here

    // A recording still being written: fragmented MP4, the way the recorder writes it.
    const file = path.join(process.env.VOD_PATH, 'vod-live-rec.mp4');
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=160x90:rate=10',
        '-c:v', 'mpeg4', '-g', '10', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);

    const db = require('../server/db/database');
    await db.initDb();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const addVod = (id, msid, isPublic, visibility) => db.run(
        `INSERT INTO vods (id, app_id, managed_stream_id, user_id, title, file_path, is_public, visibility, is_recording) OVERRIDING SYSTEM VALUE
         VALUES (?, 'live', ?, 5, 'On air', ?, ?, ?, 1)`, [id, msid, file, isPublic, visibility]);
    const setVis = (id, vis) => db.setVodVisibility(id, vis);

    const express = require('express');
    const app = express();
    app.set('trust proxy', false);
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p) => {
        const res = await fetch(base + p);
        return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
    };
    const isJpeg = (b) => b.length > 100 && b[0] === 0xff && b[1] === 0xd8;
    const offline = async (p, why) => {
        const res = await get(p);
        assert.strictEqual(res.status, 404, `${why}: ${res.status}`);
        assert.strictEqual(res.type, 'image/jpeg', `${why}: the offline card`);
        const json = await get(`${p}${p.includes('?') ? '&' : '?'}format=json`);
        assert.strictEqual(json.status, 404, `${why} (json)`);
        assert.match(JSON.parse(json.body.toString()).error, /offline/, `${why}: the same words as an idle slot`);
    };
    const live = async (p, why) => {
        const res = await get(p);
        assert.strictEqual(res.status, 200, `${why}: ${res.status} ${res.body.toString().slice(0, 120)}`);
        assert.strictEqual(res.type, 'image/jpeg');
        assert.ok(isJpeg(res.body), `${why}: a JPEG frame`);
        return res.body;
    };

    // A private recording on slot 12: offline, the same as an idle slot 99.
    await addVod(30, 12, 0, 'private');
    await offline('/live/12/frame.jpg', 'a private recording');
    await offline('/live/99/frame.jpg', 'an idle slot');

    // The same row made public: a frame (another width, so the first answer's cache is not reused).
    await setVis(30, 'public');
    const frame = await live('/live/12/frame.jpg?w=480', 'the same recording made public');
    assert.ok((await live('/live/12/frame.jpg?w=480', 'cached')).equals(frame), 'the second request is the cached frame');

    // Made private again while that frame is cached: the cache does not keep serving it.
    await setVis(30, 'private');
    await offline('/live/12/frame.jpg?w=480', 'a cached frame of a recording made private');

    // Unlisted is not on the public list either.
    await setVis(30, 'unlisted');
    await offline('/live/12/frame.jpg?w=640', 'an unlisted recording');

    // A row from before visibility was stored (no visibility): is_public alone decides.
    await addVod(31, 16, 1, null);
    await db.run('UPDATE vods SET visibility = NULL WHERE id = 31');
    await live('/live/16/frame.jpg', 'an older public row without a visibility');
    await addVod(32, 17, 0, null);
    await db.run('UPDATE vods SET visibility = NULL WHERE id = 32');
    await offline('/live/17/frame.jpg', 'an older private row without a visibility');

    // The slot's newest recording is private, an older public row still says recording: nothing is served.
    await addVod(40, 13, 1, 'public');
    await addVod(41, 13, 0, 'private');
    await offline('/live/13/frame.jpg', 'a newer private recording on the slot');

    // Made private while the frame was being extracted: no frame.
    await addVod(50, 14, 1, 'public');
    const origGet = db.get;
    db.get = async (sql, params) => {
        const row = await origGet(sql, params);
        if (/ORDER BY id DESC/.test(sql) && params[1] === 14) await setVis(50, 'private');
        return row;
    };
    try { await offline('/live/14/frame.jpg', 'a recording made private during the extraction'); } finally { db.get = origGet; }

    // The visibility check of a cached frame fails: no frame, not "public".
    await addVod(60, 15, 1, 'public');
    const frame15 = await live('/live/15/frame.jpg', 'a public recording');
    db.get = async () => { throw new Error('database unavailable'); };
    try {
        const res = await get('/live/15/frame.jpg');
        assert.strictEqual(res.status, 503, `a failed check: ${res.status}`);
        assert.strictEqual(res.type, 'image/jpeg', 'the unavailable card, not the frame');
        assert.ok(!res.body.equals(frame15), 'not the cached frame');
    } finally { db.get = origGet; }
    await live('/live/15/frame.jpg', 'the check answers again');

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('live frame private: private, unlisted, made private (cached and mid-extraction), an older public row and a failed check all answer without a frame; public answers a JPEG');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
