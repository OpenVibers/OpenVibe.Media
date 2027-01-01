'use strict';
// A developer project's sandbox tenant (ADR-014) is never public: its recordings and clips answer /v/:id, /c/:id and the
// DVR routes exactly as a missing id does, whatever the row's visibility column or a share row says. Only a signed URL
// for the row reads it (as /f/:key does for sandbox files), and then never into a shared cache or another origin.
// The same project's production tenant is served as before.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-sandbox-watch-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.PASTES_PATH = dir('pastes');
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_SIGNING_SECRET = 'test-signing-secret';

    const db = require('../server/db/database');
    const signing = require('../server/objects/signing');
    const express = require('express');

    const PA = 'prj_01JSANDBOXWATCH0000000000';
    const sandbox = await db.ensureProjectTenant(PA, 'sandbox', 1024 * 1024);
    const production = await db.ensureProjectTenant(PA, 'production', 1024 * 1024);
    assert.strictEqual(await db.isSandboxTenant(sandbox.app_id), true);

    const raw = db.getDb();
    const file = (n, size = 64) => { const p = path.join(process.env.VOD_PATH, n); fs.writeFileSync(p, Buffer.alloc(size, 1)); return p; };
    const insVod = raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds, clips_only, is_recording) OVERRIDING SYSTEM VALUE
                                VALUES (?, ?, 5, ?, ?, 1, 'public', 10, 0, ?) RETURNING id`);
    // Both rows say public: how a sandbox row is created must not decide whether it is served.
    await insVod.run(1, sandbox.app_id, 'Sandbox recording', file('vod-1.webm'), 0);
    await insVod.run(2, production.app_id, 'Production recording', file('vod-2.webm'), 0);
    const insClip = raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status) OVERRIDING SYSTEM VALUE
                                 VALUES (?, ?, ?, 5, ?, ?, 1, 'public', 'ready') RETURNING id`);
    await insClip.run(10, sandbox.app_id, 1, 'Sandbox clip', file('clip-10.webm', 32));
    await insClip.run(11, production.app_id, 2, 'Production clip', file('clip-11.webm', 32));

    // A recording in progress, for the DVR routes (a fragmented MP4 the way the recorder writes it).
    const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
    if (ffmpeg) {
        const live = path.join(process.env.VOD_PATH, 'vod-live-3.mp4');
        const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=64x36:rate=10', '-c:v', 'mpeg4', '-g', '10',
            '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', live], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
        await insVod.run(3, sandbox.app_id, 'Sandbox live', live, 1);
        const twin = path.join(process.env.VOD_PATH, 'vod-live-4.mp4');
        fs.copyFileSync(live, twin);
        await insVod.run(4, production.app_id, 'Production live', twin, 1);
    }

    const app = express();
    // A share row that says public (a share sheet that widened it): a sandbox row still stays closed.
    app.locals.sharing = { shareOf: async () => ({ audience: 'public' }), canView: async () => false };
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, headers = {}) => {
        const res = await fetch(base + p, { headers, redirect: 'manual' });
        return { status: res.status, text: await res.text(), headers: res.headers };
    };
    const same = async (a, b, msg) => {
        const [x, y] = [await get(...a), await get(...b)];
        assert.deepStrictEqual([x.status, x.text], [y.status, y.text], msg);
        assert.strictEqual(x.status, 404, msg);
    };
    const nav = { accept: 'text/html,*/*;q=0.8', 'sec-fetch-dest': 'document' };
    const video = { accept: 'video/webm,*/*;q=0.5', 'sec-fetch-dest': 'video' };

    try {
        await same(['/v/1', video], ['/v/999', video], 'sandbox recording bytes look missing');
        await same(['/v/1', nav], ['/v/999', nav], 'sandbox recording watch page looks missing');
        await same(['/c/10', video], ['/c/999', video], 'sandbox clip bytes look missing');
        await same(['/c/10', nav], ['/c/999', nav], 'sandbox clip watch page looks missing');

        // The production twin is public as before.
        let r = await get('/v/2', video);
        assert.strictEqual(r.status, 200, 'production recording serves');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual((await get('/c/11', video)).status, 200, 'production clip serves');

        // A signed URL for the row reads it, closed: no CORS, no shared cache.
        const signed = new URL(signing.signedMediaUrl('vod', 1).url);
        r = await get(`/v/1${signed.search}`, video);
        assert.strictEqual(r.status, 200, 'a signed URL reads the sandbox recording');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), null, 'not readable from another origin');
        r = await get(`/v/1${signed.search}`, nav);
        assert.strictEqual(r.status, 200, 'and its watch page');
        assert.match(String(r.headers.get('cache-control')), /private/, 'never into a shared cache');
        const signedClip = new URL(signing.signedMediaUrl('clip', 10).url);
        assert.strictEqual((await get(`/c/10${signedClip.search}`, video)).status, 200, 'a signed URL reads the sandbox clip');
        console.log('✅ /v /c: sandbox rows look missing; a signed URL reads them');

        if (ffmpeg) {
            assert.strictEqual((await get('/v/4/dvr.m3u8')).status, 200, 'production DVR playlist serves');
            assert.strictEqual((await get('/v/4/dvr/init.mp4')).status, 200, 'production DVR init serves');
            for (const p of ['/dvr.m3u8', '/dvr/init.mp4']) {
                const [x, y] = [await get(`/v/3${p}`), await get(`/v/999${p}`)];
                assert.deepStrictEqual([x.status, x.text], [y.status, y.text], `sandbox DVR ${p} looks missing`);
            }
            console.log('✅ DVR: a sandbox recording in progress looks missing');
        } else {
            console.log('sandbox watch: DVR part skipped (ffmpeg not found)');
        }
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
