'use strict';
// A thumbnail file that cannot be read for a moment (an I/O error, a permission flip, the folder unreadable) is not a
// missing picture. fs.existsSync answered false for every error, so one failed read:
// - had the regenerate route make a new picture under a new name and delete the old one every page still named;
// - had the backfill sweep count the finished picture as missing and queue a job for it;
// - had the public route answer the 1x1 pixel, a 200 that never fires a page's onerror.
// Now only a file the filesystem says is gone (ENOENT inside a readable folder) counts as missing; an unreadable one
// keeps its stored picture, queues nothing, and /t/ answers a short 503 no cache keeps.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumb-transient-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const db = require('../server/db/database');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    const thumbJobs = require('../server/jobs/thumbnail');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-transientthumbs' });
    const T = thumbs.THUMB_DIR;
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed++; console.log(`  ✗ ${name}\n    ${err.stack}`); }
    };

    // Reads of the named paths fail with the given code, as a flaky disk or mount would; everything else is real.
    const realStat = fs.statSync;
    const failing = new Map();
    fs.statSync = function statSync(p, ...rest) {
        const code = failing.get(path.resolve(String(p)));
        if (code) { const err = new Error(`${code}: simulated read failure, stat '${p}'`); err.code = code; throw err; }
        return realStat.call(this, p, ...rest);
    };
    // fs.existsSync swallows the same error and answers false, which is how the old checks saw a failed read.
    const realExists = fs.existsSync;
    fs.existsSync = function existsSync(p) { return failing.has(path.resolve(String(p))) ? false : realExists.call(this, p); };
    const unreadable = async (file, fn, code = 'EIO') => {
        failing.set(path.resolve(file), code);
        try { return await fn(); } finally { failing.delete(path.resolve(file)); }
    };

    const vod = async (id, thumb) => {
        const media = path.join(process.env.VOD_PATH, `${id}.mp4`);
        fs.writeFileSync(media, Buffer.alloc(100));
        if (thumb) fs.writeFileSync(path.join(T, thumb), `picture of ${id}`);
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, duration_seconds, visibility, is_public, is_recording, storage_provider, thumbnail_url, created_at)
                      OVERRIDING SYSTEM VALUE VALUES (?, 'live', 't', ?, 100, 60, 'public', 1, 0, 'local', ?, '2026-01-01 00:00:00')`,
        [id, media, thumb ? `/t/${thumb}` : null]);
    };

    const pub = http.createServer((req, res) => {
        req.params = { id: decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/^\/t\//, '')) };
        req.query = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (b) => res.end(JSON.stringify(b));
        thumbs.serveThumbnail(req, res);
    });
    await new Promise((r) => pub.listen(0, '127.0.0.1', r));
    const get = async (p) => {
        const r = await fetch(`http://127.0.0.1:${pub.address().port}${p}`, { redirect: 'manual' });
        return { status: r.status, location: r.headers.get('location'), cache: r.headers.get('cache-control'), retry: r.headers.get('retry-after'), body: Buffer.from(await r.arrayBuffer()) };
    };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    const api = app.listen(0, '127.0.0.1');
    await new Promise((r) => (api.listening ? r() : api.once('listening', r)));
    const post = (p) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: api.address().port, path: p, method: 'POST', headers: { Authorization: 'Bearer live-key-transientthumbs', 'Content-Length': 0 } },
            (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); });
        req.on('error', reject);
        req.end();
    });
    const jobs = async () => Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE job_type = 'thumbnail.regenerate'")).n);

    await check('a picture is present, absent (proven gone) or unknown (the read failed)', async () => {
        fs.writeFileSync(path.join(T, 'vod-9-1-a1b2c3.jpg'), 'x');
        assert.strictEqual(thumbs.pictureState('/t/vod-9-1-a1b2c3.jpg'), 'present');
        assert.strictEqual(thumbs.pictureState('/t/vod-9-0-gone00.jpg'), 'absent');
        assert.strictEqual(thumbs.pictureState(null), 'absent');
        await unreadable(path.join(T, 'vod-9-1-a1b2c3.jpg'), async () => {
            assert.strictEqual(thumbs.pictureState('/t/vod-9-1-a1b2c3.jpg'), 'unknown', 'an I/O error is not a missing file');
            assert.strictEqual(thumbs.hasPicture('/t/vod-9-1-a1b2c3.jpg'), false, 'nor a verified picture');
        });
        await unreadable(path.join(T, 'vod-9-1-a1b2c3.jpg'), async () => {
            assert.strictEqual(thumbs.pictureState('/t/vod-9-1-a1b2c3.jpg'), 'unknown', 'a permission flip is not a missing file');
        }, 'EACCES');
        await unreadable(T, async () => {
            assert.strictEqual(thumbs.pictureState('/t/vod-9-0-gone00.jpg'), 'unknown', 'an unreadable folder proves nothing gone');
        });
    });

    await check('asking for a picture while its file cannot be read keeps the stored one: no job, no new name', async () => {
        await vod(51, 'vod-51-2-a1b2c3.jpg');
        const before = await jobs();
        const r = await unreadable(path.join(T, 'vod-51-2-a1b2c3.jpg'), () => post('/api/v1/live/thumbnails/vod/51'));
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.url, r.body.current, r.body.unverified], ['/t/vod-51-2-a1b2c3.jpg', true, true]);
        assert.strictEqual(await jobs(), before, 'no thumbnail.regenerate job');
        assert.strictEqual((await db.get('SELECT thumbnail_url FROM vods WHERE id = 51')).thumbnail_url, '/t/vod-51-2-a1b2c3.jpg');
        assert.ok(fs.existsSync(path.join(T, 'vod-51-2-a1b2c3.jpg')), 'the picture is still there');
        const ok = await post('/api/v1/live/thumbnails/vod/51');
        assert.deepStrictEqual([ok.body.current, ok.body.unverified], [true, undefined], 'a readable picture answers as before');
    });

    await check('a picture whose file is proven gone is still made again', async () => {
        await vod(52, null);
        await db.run("UPDATE vods SET thumbnail_url = '/t/vod-52-1-gone00.jpg' WHERE id = 52");
        const before = await jobs();
        const r = await post('/api/v1/live/thumbnails/vod/52?async=1');
        assert.notStrictEqual(r.body.current, true, JSON.stringify(r.body));
        assert.strictEqual(await jobs(), before + 1, 'a thumbnail.regenerate job');
    });

    await check('the backfill sweep does not count an unreadable picture as missing', async () => {
        await vod(53, 'vod-53-2-a1b2c3.jpg');
        await db.run("DELETE FROM vods WHERE id IN (51, 52)");
        const swept = await unreadable(path.join(T, 'vod-53-2-a1b2c3.jpg'), () => thumbJobs.sweepMissing({ appId: 'live', minAgeMs: 0 }));
        assert.deepStrictEqual(swept, { missing: 0, queued: 0 });
        // The same row with its file proven gone is missing.
        fs.unlinkSync(path.join(T, 'vod-53-2-a1b2c3.jpg'));
        await db.setSetting('thumbnail_backfill.cursor.live', 0, 'number');
        const gone = await thumbJobs.sweepMissing({ appId: 'live', minAgeMs: 0 });
        assert.strictEqual(gone.missing, 1, JSON.stringify(gone));
    });

    await check('/t/ answers a short uncached 503 for an unreadable file, not the blank pixel, and the picture once it reads', async () => {
        fs.writeFileSync(path.join(T, 'vod-54-2-a1b2c3.jpg'), 'picture of 54');
        await db.run(`INSERT INTO vods (id, app_id, title, visibility, is_public, thumbnail_url) OVERRIDING SYSTEM VALUE VALUES (54, 'live', 't', 'public', 1, '/t/vod-54-2-a1b2c3.jpg')`);
        const r = await unreadable(path.join(T, 'vod-54-2-a1b2c3.jpg'), () => get('/t/vod-54-2-a1b2c3.jpg?w=320&fmt=webp'));
        assert.deepStrictEqual([r.status, r.cache, r.retry, r.location], [503, 'no-store', '30', null]);
        const back = await get('/t/vod-54-2-a1b2c3.jpg');
        assert.deepStrictEqual([back.status, back.body.toString()], [200, 'picture of 54']);
        const gone = await get('/t/vod-55-1-gone00.jpg');
        assert.deepStrictEqual([gone.status, gone.cache], [200, 'no-cache'], 'a file proven gone keeps the pixel');
    });

    fs.statSync = realStat;
    fs.existsSync = realExists;
    pub.close(); api.close();
    if (failed) { console.log(`${failed} failed`); process.exit(1); }
    console.log('thumbnail transient reads: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
