'use strict';
// A developer project's sandbox tenant (ADR-014) is never public: its recordings and clips answer /v/:id, /c/:id and the
// DVR routes exactly as a missing id does, whatever the row's visibility column or a share row says. Only a signed URL
// for the row reads it (as /f/:key does for sandbox files), and then never into a shared cache or another origin.
// The same project's production tenant is served as before. The twin paths that name or show the same rows (the
// transcript answers, the /t pictures, the live frame, the live transcript timeline and the public gallery) keep a
// sandbox row out the same way.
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
    // Their pictures and their slot, for /t, the live transcript timeline and the gallery's thumbnails tab.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    for (const [kind, id] of [['vod', 1], ['vod', 2], ['clip', 10], ['clip', 11]]) {
        fs.writeFileSync(path.join(process.env.THUMBNAILS_PATH, `${kind}-${id}-1700000000000.jpg`), jpeg);
        await raw.prepare(`UPDATE ${kind === 'vod' ? 'vods' : 'clips'} SET thumbnail_url = ? WHERE id = ?`).run(`/t/${kind}-${id}-1700000000000.jpg`, id);
    }
    await raw.prepare('UPDATE vods SET managed_stream_id = 77 WHERE id IN (1, 2)').run();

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
        await raw.prepare('UPDATE vods SET managed_stream_id = 88 WHERE id IN (3, 4)').run();
    }

    const app = express();
    // A share row that says public (a share sheet that widened it): a sandbox row still stays closed.
    app.locals.sharing = {
        shareOf: async () => ({ audience: 'public' }), canView: async () => false, audienceOf: async () => 'public',
        audiencesOf: async (kind, ids) => new Map(ids.map((id) => [Number(id), 'public'])),
    };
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

        // The transcript answers: a sandbox recording's title and words look missing; production's are served.
        for (const p of ['/transcript.json', '/transcript.txt']) {
            assert.strictEqual((await get(`/v/2${p}`)).status, 200, `production ${p} serves`);
            const [x, y] = [await get(`/v/1${p}`), await get(`/v/999${p}`)];
            assert.deepStrictEqual([x.status, x.text], [y.status, y.text], `sandbox ${p} looks missing`);
            assert.strictEqual(x.status, 404, `sandbox ${p} is a 404`);
        }
        // The live transcript timeline of the slot (?app= names any tenant): only the production recording is listed.
        const sessions = async (appId) => (JSON.parse((await get(`/live/77/transcript.json?app=${encodeURIComponent(appId)}`)).text).sessions || []).map((v) => v.vod_id);
        assert.deepStrictEqual(await sessions(production.app_id), [2], 'production slot lists its recording');
        assert.deepStrictEqual(await sessions(sandbox.app_id), [], 'sandbox slot lists nothing');
        console.log('✅ transcripts: a sandbox recording looks missing');

        // /t pictures: a sandbox item's thumbnail answers a stranger as a private item's does; the URL its own answer carries is signed
        // (private-pictures.pictureUrl) and reads it, never into a shared cache. Production's stays open and unsigned.
        const pictures = require('../server/thumbnails/private-pictures');
        for (const [kind, sb, pr] of [['vod', 1, 2], ['clip', 10, 11]]) {
            assert.strictEqual((await get(`/t/${kind}-${pr}-1700000000000.jpg`)).status, 200, `production ${kind} picture serves`);
            assert.strictEqual(pictures.pictureUrl(kind, { id: pr, app_id: production.app_id, visibility: 'public', is_public: 1 }, `https://media.test/t/${kind}-${pr}-1700000000000.jpg`),
                `https://media.test/t/${kind}-${pr}-1700000000000.jpg`, `production ${kind} picture URL is unsigned`);
            // Exactly a private item's answer to a stranger (the gate's empty 404, kept by nobody).
            const x = await get(`/t/${kind}-${sb}-1700000000000.jpg`);
            assert.deepStrictEqual([x.status, x.text, x.headers.get('cache-control')], [404, '', 'private, no-store'], `sandbox ${kind} picture is closed`);
            const signedPicture = new URL(pictures.pictureUrl(kind, { id: sb, app_id: sandbox.app_id, visibility: 'public', is_public: 1 }, `https://media.test/t/${kind}-${sb}-1700000000000.jpg`));
            assert.ok(signedPicture.searchParams.get('sig'), `sandbox ${kind} picture URL is signed`);
            r = await get(`${signedPicture.pathname}${signedPicture.search}`);
            assert.strictEqual(r.status, 200, `a signed URL reads the sandbox ${kind} picture`);
            assert.match(String(r.headers.get('cache-control')), /no-store|private/, 'never into a shared cache');
        }
        console.log('✅ /t: a sandbox item\'s pictures look missing; its signed picture URL reads them');

        // The public gallery names none of the sandbox rows, in any tab; production's are listed.
        for (const p of ['/', '/browse?tab=videos', '/browse?tab=clips', '/browse?tab=thumbnails']) {
            const html = (await get(p, nav)).text;
            assert.doesNotMatch(html, /Sandbox (recording|clip|live)|\/v\/1["?]|\/c\/10["?]|(vod-1|clip-10)-1700000000000/, `${p} lists no sandbox row`);
        }
        assert.match((await get('/browse?tab=videos', nav)).text, /Production recording/, 'production recording is listed');
        assert.match((await get('/browse?tab=clips', nav)).text, /Production clip/, 'production clip is listed');
        console.log('✅ gallery: no sandbox row is listed');

        if (ffmpeg) {
            // The live frame of the slot (?app= names any tenant): a sandbox recording in progress is an idle slot.
            assert.strictEqual((await get(`/live/88/frame.jpg?app=${encodeURIComponent(production.app_id)}`)).status, 200, 'production live frame serves');
            const [x, y] = [await get(`/live/88/frame.jpg?app=${encodeURIComponent(sandbox.app_id)}&format=json`), await get(`/live/88/frame.jpg?app=${encodeURIComponent('prj_01JNOSUCHPROJECT000000000-sandbox')}&format=json`)];
            assert.deepStrictEqual([x.status, x.text], [y.status, y.text], 'sandbox live frame looks like an idle slot');
            assert.strictEqual(x.status, 404, 'sandbox live frame is a 404');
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
