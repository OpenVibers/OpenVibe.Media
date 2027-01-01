'use strict';
// A developer project's sandbox tenant (ADR-014) is never public: its recordings and clips answer /v/:id, /c/:id and the
// DVR routes exactly as a missing id does, whatever the row's visibility column or a share row says. Only a signed URL
// for the row reads it (as /f/:key does for sandbox files), and then never into a shared cache or another origin.
// The same project's production tenant is served as before. The twin paths that name or show the same rows (the
// transcript answers, the /t pictures, the live frame, the live transcript timeline and the public gallery) keep a
// sandbox row out the same way. The signed sandbox page reads as a private item's page (noindex, no Markdown twin, no
// structured data or summary), and its caption tracks open for the signed holder exactly as its bytes do.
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

    // AI, stubbed in-process: a service token and one stored English track for every object it is asked about.
    const aiAsked = [];
    const ai = http.createServer((req, res) => {
        const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.url === '/oauth/token') return json(200, { access_token: 'svc-token', token_type: 'Bearer', expires_in: 3600 });
        if (req.url !== '/v1/audio/captions' || req.method !== 'POST') return json(404, { error: 'stub' });
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const b = JSON.parse(body || '{}');
            aiAsked.push(b.object_id);
            if (b.kind === 'descriptions') return json(200, { object_id: b.object_id, lang: b.lang, kind: 'descriptions', found: false, cues: [], langs: [] });
            return json(200, { object_id: b.object_id, lang: b.lang, kind: 'captions', found: true, source_lang: 'en',
                segments: [{ from: 0, to: 2, text: 'Sandbox words' }], langs: [{ lang: 'en', source_lang: 'en' }] });
        });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';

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
    // AI clips: a public AI clip's page carries structured data and a summary; a sandbox one's must not.
    await insClip.run(12, sandbox.app_id, 1, 'Sandbox AI moment', file('clip-12.webm', 32));
    await insClip.run(13, production.app_id, 2, 'Production AI moment', file('clip-13.webm', 32));
    await raw.prepare('UPDATE clips SET auto_generated = 1 WHERE id IN (12, 13)').run();
    // Their pictures and their slot, for /t, the live transcript timeline and the gallery's thumbnails tab.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    for (const [kind, id] of [['vod', 1], ['vod', 2], ['clip', 10], ['clip', 11]]) {
        fs.writeFileSync(path.join(process.env.THUMBNAILS_PATH, `${kind}-${id}-1700000000000.jpg`), jpeg);
        await raw.prepare(`UPDATE ${kind === 'vod' ? 'vods' : 'clips'} SET thumbnail_url = ? WHERE id = ?`).run(`/t/${kind}-${id}-1700000000000.jpg`, id);
    }
    await raw.prepare('UPDATE vods SET managed_stream_id = 77 WHERE id IN (1, 2)').run();
    // The sandbox recording and clip are playable objects (ready, a verified copy), so their signed watch pages offer a
    // player and a download link (readiness.js).
    for (const [table, id, kind, oid] of [['vods', 1, 'vod', 'med_01JSANDBOXWATCHVOD0000000'], ['clips', 10, 'clip', 'med_01JSANDBOXWATCHC1P0000000'], ['clips', 12, 'clip', 'med_01JSANDBOXWATCHC1P0000012']]) {
        await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, lifecycle_status, visibility, mime_type, size_bytes, canonical_provider, canonical_key, created_at)
                      VALUES (?, ?, 'media', ?, 'ready', 'private', 'video/webm', 64, 'local', ?, ov_now())`, [oid, sandbox.app_id, kind, `${kind}-${id}.webm`]);
        await db.run(`INSERT INTO media_locations (object_id, provider, state, key, size_bytes, verified_at) VALUES (?, 'local', 'present', ?, 64, ov_now())`, [oid, `${kind}-${id}.webm`]);
        await raw.prepare(`UPDATE ${table} SET object_id = ? WHERE id = ?`).run(oid, id);
    }
    // Production's twins are playable public objects too, so their pages show what a public page carries.
    for (const [table, id, kind, oid] of [['vods', 2, 'vod', 'med_01JPRODUCTIONWATCHVOD00002'], ['clips', 11, 'clip', 'med_01JPRODUCTIONWATCHC1P0011'], ['clips', 13, 'clip', 'med_01JPRODUCTIONWATCHC1P0013']]) {
        await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, lifecycle_status, visibility, mime_type, size_bytes, canonical_provider, canonical_key, created_at)
                      VALUES (?, ?, 'media', ?, 'ready', 'public', 'video/webm', 64, 'local', ?, ov_now())`, [oid, production.app_id, kind, `${kind}-${id}.webm`]);
        await db.run(`INSERT INTO media_locations (object_id, provider, state, key, size_bytes, verified_at) VALUES (?, 'local', 'present', ?, 64, ov_now())`, [oid, `${kind}-${id}.webm`]);
        await raw.prepare(`UPDATE ${table} SET object_id = ? WHERE id = ?`).run(oid, id);
    }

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
        // The signed watch page's Play and Download controls read the same recording while the link is valid: they carry
        // the link's own signature; the page's public metadata (og:video) keeps the bare URL; unsigned bytes stay missing.
        const unescape = (u) => u.replace(/&amp;/g, '&');
        for (const [route, id, link] of [['v', 1, signed], ['c', 10, signedClip]]) {
            const page = await get(`/${route}/${id}${link.search}`, nav);
            assert.strictEqual(page.status, 200, `signed ${route}/${id} page`);
            const src = (page.text.match(/<video data-ov-player[^>]* src="([^"]+)"/) || [])[1];
            const href = (page.text.match(/<a class="btn ghost" href="([^"]+)" download>/) || [])[1];
            assert.ok(src && href, `signed ${route}/${id} page offers Play and Download`);
            for (const u of [src, href]) {
                const target = new URL(unescape(u));
                assert.strictEqual(target.searchParams.get('sig'), link.searchParams.get('sig'), `${route}/${id} control carries the link's signature`);
                const bytes = await get(`${target.pathname}${target.search}`, video);
                assert.strictEqual(bytes.status, 200, `${route}/${id} control ${target.pathname}${target.search} reads the bytes`);
                assert.strictEqual(bytes.headers.get('access-control-allow-origin'), null, 'not readable from another origin');
            }
            const og = (page.text.match(/<meta property="og:video(?::url)?" content="([^"]+)"/) || [])[1];
            assert.ok(og && !/sig=/.test(og), `${route}/${id} og:video names the bare URL`);
            assert.ok(!/"contentUrl":"[^"]*sig=/.test(page.text), `${route}/${id} structured data carries no signature`);
            assert.strictEqual((await get(`/${route}/${id}?raw=1`, video)).status, 404, `unsigned ${route}/${id}?raw=1 stays missing`);
            // A signature for another row is not carried onto this page's controls.
            const other = new URL(signing.signedMediaUrl(route === 'v' ? 'vod' : 'clip', 999).url);
            assert.strictEqual((await get(`/${route}/${id}${other.search}`, nav)).status, 404, `another row's signature does not open ${route}/${id}`);
        }
        console.log('✅ /v /c: sandbox rows look missing; a signed URL reads them');

        // The signed sandbox page is a private item's page: it names no Markdown twin (the twin is rendered signed out, so
        // /v/1.md answers like a missing id), is noindex, and carries no VideoObject or AI summary. Production's public
        // page keeps all of them, so the patterns below are the ones the page frame really writes.
        const mdTwin = /<link[^>]+type="text\/markdown"/;
        const indexable = /<meta name="robots" content="index, follow/;
        const described = (html) => /"@type":"VideoObject"/.test(html) || /<meta name="ai-summary"/.test(html);
        for (const p of ['/v/2', '/c/11', '/c/13']) {
            const html = (await get(p, nav)).text;
            assert.match(html, mdTwin, `production ${p} names its Markdown twin`);
            if (p !== '/c/13') assert.match(html, indexable, `production ${p} is indexable`);
        }
        assert.ok(described((await get('/c/13', nav)).text), 'a public AI clip carries structured data and a summary');
        const signedAiClip = new URL(signing.signedMediaUrl('clip', 12).url);
        for (const [p, link] of [['/v/1', signed], ['/c/10', signedClip], ['/c/12', signedAiClip]]) {
            const page = await get(`${p}${link.search}`, nav);
            assert.strictEqual(page.status, 200, `signed ${p} page`);
            assert.doesNotMatch(page.text, mdTwin, `signed sandbox ${p} names no Markdown twin`);
            assert.doesNotMatch(page.text, indexable, `signed sandbox ${p} is noindex`);
            assert.match(page.text, /<meta name="robots" content="noindex/, `signed sandbox ${p} says noindex`);
            assert.ok(!described(page.text), `signed sandbox ${p} carries no VideoObject or summary`);
            assert.doesNotMatch(page.text, /<link[^>]+rel="alternate"[^>]+\/transcript\./, `signed sandbox ${p} names no transcript alternate`);
        }
        console.log('✅ signed sandbox page: no Markdown twin, noindex, no structured data');

        // Captions: the signed holder of a sandbox row gets its caption tracks, and each track's URL carries the link's own
        // signature and opens; without it (or with another row's) the track answers like a missing id.
        for (const [route, id, link] of [['v', 1, signed], ['c', 10, signedClip]]) {
            const page = await get(`/${route}/${id}${link.search}`, nav);
            const track = (page.text.match(/<track kind="subtitles"[^>]* src="([^"]+)"/) || [])[1];
            assert.ok(track, `signed sandbox ${route}/${id} page offers its caption track`);
            const target = new URL(unescape(track));
            assert.strictEqual(target.searchParams.get('sig'), link.searchParams.get('sig'), `${route}/${id} track carries the link's signature`);
            const vtt = await get(`${target.pathname}${target.search}`);
            assert.strictEqual(vtt.status, 200, `${route}/${id} signed track opens`);
            assert.match(vtt.text, /^WEBVTT[\s\S]*Sandbox words/, `${route}/${id} signed track is the stored track`);
            assert.match(String(vtt.headers.get('cache-control')), /no-store/, 'never kept');
            const other = new URL(signing.signedMediaUrl(route === 'v' ? 'vod' : 'clip', 999).url);
            for (const q of ['?lang=en', `?lang=en&${other.search.slice(1)}`]) {
                const [x, y] = [await get(`/${route}/${id}/captions.vtt${q}`), await get(`/${route}/999/captions.vtt?lang=en`)];
                assert.deepStrictEqual([x.status, x.text], [y.status, y.text], `${route}/${id}/captions.vtt${q} looks missing`);
                assert.strictEqual(x.status, 404, `${route}/${id}/captions.vtt${q} is a 404`);
            }
        }
        // A stranger's page load never asks AI about a sandbox object (the gate answers first).
        aiAsked.length = 0;
        await get('/v/1/captions.vtt?lang=en');
        assert.deepStrictEqual(aiAsked, [], 'no AI read for an unsigned sandbox track');
        console.log('✅ captions: a signed sandbox page offers its tracks and they open; unsigned they look missing');

        // no-dead-transcript: a sandbox recording's transcript answers look missing (below), so its signed watch page
        // offers no transcript action at all; a production recording's page links the JSON and that link opens.
        const transcriptLinks = (html) => [...html.matchAll(/<a class="btn ghost" href="([^"]+\/transcript\.(?:json|txt))"/g)].map((m) => m[1]);
        const sandboxPage = await get(`/v/1${signed.search}`, nav);
        assert.strictEqual(sandboxPage.status, 200, 'signed sandbox VOD page');
        assert.deepStrictEqual(transcriptLinks(sandboxPage.text), [], 'the signed sandbox VOD page offers no transcript link');
        const productionPage = await get('/v/2', nav);
        assert.strictEqual(productionPage.status, 200, 'production VOD page');
        const json = transcriptLinks(productionPage.text).find((u) => u.endsWith('/transcript.json'));
        assert.ok(json, 'the production VOD page links its JSON transcript');
        assert.strictEqual((await get(new URL(unescape(json)).pathname)).status, 200, 'and that link opens');
        console.log('✅ no-dead-transcript: no transcript link on a sandbox page; production\'s opens');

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
        ai.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
