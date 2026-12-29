'use strict';
// Privacy: anyone who may not see a private item gets exactly the answer a missing id gets.
// A 403 ("This media is private"), a 410, or a redirect that happens only for real items all
// confirm that the item exists. Covers the public serving routes (/v /c /o /p/:slug,
// /v/:id/transcript.json) and the v1 detail routes when an app acts for one of its users (X-OV-User-Id).
// The predecessor-shaped routes (/v/<file name>, /api/thumbnails/<name>, /f/screenshots/<name>) are
// retired (C-75): they answer the missing-id 404 even for public rows.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    // Live's transcript answer, a local stub: every asked id has fixture words.
    const upstream = http.createServer((req, res) => {
        const m = /^\/api\/chat-ai\/vod-transcripts\?ids=([\d,]+)$/.exec(req.url);
        if (!m) { res.statusCode = 404; return res.end(); }
        const transcripts = {};
        for (const id of m[1].split(',')) transcripts[id] = { transcript: `fixture words spoken in ${id}` };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ transcripts }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    process.env.LIVE_APP_INTERNAL_URL = `http://127.0.0.1:${upstream.address().port}`;
    delete process.env.APP_INTERNAL_URLS;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-private404-'));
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
    delete process.env.PASTES_MOVED_TO;

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const signing = require('../server/objects/signing');
    const express = require('express');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = db.getDb();
    const vodFile = (n) => { const p = path.join(process.env.VOD_PATH, n); fs.writeFileSync(p, Buffer.alloc(64, 1)); return p; };
    const clipFile = (n) => { const p = path.join(process.env.CLIPS_PATH, n); fs.writeFileSync(p, Buffer.alloc(32, 2)); return p; };

    const insVod = raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds, clips_only, thumbnail_url) OVERRIDING SYSTEM VALUE
                                VALUES (?, 'live', ?, ?, ?, ?, ?, 10, ?, ?) RETURNING id`);
    await insVod.run(1, 5, 'Public', vodFile('vod-1.webm'), 1, 'public', 0, '/t/vod-1-111.jpg');
    await insVod.run(2, 5, 'Secret title', vodFile('vod-2-secret.webm'), 0, 'private', 0, '/t/vod-2-222.jpg');
    await insVod.run(3, 5, 'Legacy hidden', vodFile('vod-3.webm'), 0, null, 0, null);
    await insVod.run(4, 5, 'Clips only', vodFile('vod-4.webm'), 0, 'unlisted', 1, null);
    await insVod.run(6, 5, 'Unlisted', vodFile('vod-6.webm'), 0, 'unlisted', 0, null);
    // Public while their transcript answer is kept: 7 is made private, 8 shared with Specific people, 9's share store fails.
    await insVod.run(7, 5, 'Revoked fixture title', vodFile('vod-7.webm'), 1, 'public', 0, null);
    await insVod.run(8, 5, 'Restricted fixture title', vodFile('vod-8.webm'), 1, 'public', 0, null);
    await insVod.run(9, 5, 'Unreadable fixture title', vodFile('vod-9.webm'), 1, 'public', 0, null);
    // Public until a revoke lands while their answer is being prepared: 12 during the AI-training owner lookup, 13 while the share store answers.
    await insVod.run(12, 5, 'Prepared fixture title', vodFile('vod-12.webm'), 1, 'public', 0, null);
    await insVod.run(13, 5, 'Shared fixture title', vodFile('vod-13.webm'), 1, 'public', 0, null);
    for (const [id, slot] of [[7, 70], [8, 80], [12, 120], [13, 130]]) await raw.prepare('UPDATE vods SET managed_stream_id = ? WHERE id = ?').run(slot, id);
    const insClip = raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status) OVERRIDING SYSTEM VALUE
                                 VALUES (?, 'live', 1, ?, ?, ?, ?, ?, 'ready') RETURNING id`);
    await insClip.run(10, 5, 'Public clip', clipFile('clip-10.webm'), 1, 'public');
    await insClip.run(11, 5, 'Private clip', clipFile('clip-11-secret.webm'), 0, 'private');
    const mkObj = async (visibility, lifecycle_status) => await model.createObject({
        app_id: 'live', namespace: 'live', kind: 'file', owner_subject: null, owner_app: 'live', owner_user_id: 5,
        visibility, lifecycle_status, mime_type: 'text/plain', size_bytes: 5, metadata: {},
    });
    const privDeleted = await mkObj('private', 'deleted');
    const privUploading = await mkObj('private', 'uploading');
    const pubDeleted = await mkObj('public', 'deleted');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/o', require('../server/objects/routes').publicRouter);
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);

    (async () => {
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const get = async (p, headers = {}, method = 'GET', body) => {
            const h = { ...headers };
            let payload;
            if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
            const res = await fetch(base + p, { method, headers: h, body: payload, redirect: 'manual' });
            const text = await res.text();
            return { status: res.status, text, location: res.headers.get('location') };
        };
        const same = async (a, b, msg) => {
            const [x, y] = [await get(...a), await get(...b)];
            assert.deepStrictEqual([x.status, x.text, x.location], [y.status, y.text, y.location], msg);
            return x;
        };
        const nav = { accept: 'text/html,*/*;q=0.8', 'sec-fetch-dest': 'document' };
        const video = { accept: 'video/webm,*/*;q=0.5', 'sec-fetch-dest': 'video' };
        const asUser = (id) => ({ authorization: 'Bearer live-key', 'x-ov-user-id': String(id) });

        // ── /v and /c: private = missing, for bytes and for the watch page ──
        let r = await same(['/v/2', video], ['/v/999', video], 'private VOD bytes look missing');
        assert.strictEqual(r.status, 404);
        assert.ok(!r.text.includes('private'), 'the answer never says "private"');
        await same(['/v/2', nav], ['/v/999', nav], 'private VOD watch page looks missing');
        await same(['/v/3', video], ['/v/999', video], 'legacy row (no visibility, is_public 0) is private');
        await same(['/v/4', video], ['/v/999', video], 'clips-only source recordings are not served');
        await same(['/v/vod-2-secret.webm', video], ['/v/no-such-file.webm', video], 'a file name is not a route: private file names are not confirmed');
        await same(['/v/vod-1.webm', video], ['/v/no-such-file.webm', video], 'nor a public row\'s file name (C-75)');
        await same(['/c/11', video], ['/c/999', video], 'private clip looks missing');
        await same(['/c/11', nav], ['/c/999', nav], 'private clip watch page looks missing');
        await same(['/v/2', { ...video, ...asUser(77) }], ['/v/999', { ...video, ...asUser(77) }], 'another user of the app is nobody special');

        assert.strictEqual((await get('/v/1', video)).status, 200, 'public VOD serves');
        assert.strictEqual((await get('/v/6', video)).status, 200, 'unlisted VOD serves by direct link');
        assert.strictEqual((await get('/c/10', video)).status, 200, 'public clip serves');
        assert.strictEqual((await get('/v/2', { ...video, ...asUser(5) })).status, 200, 'the owner gets their private VOD');
        assert.strictEqual((await get('/v/2', { ...video, authorization: 'Bearer live-key' })).status, 200, 'the owning app gets it');
        assert.strictEqual((await get('/c/11', { ...video, ...asUser(5) })).status, 200, 'the owner gets their private clip');
        console.log('✅ /v /c: private looks missing');
        // A user id is a number in its own app's user space: user 5 of another app is someone else.
        const asGamesUser = (id) => ({ authorization: 'Bearer games-key', 'x-ov-user-id': String(id) });
        await same(['/v/2', { ...video, ...asGamesUser(5) }], ['/v/999', { ...video, ...asGamesUser(5) }], 'user 5 of another app does not own the private VOD');
        await same(['/c/11', { ...video, ...asGamesUser(5) }], ['/c/999', { ...video, ...asGamesUser(5) }], 'user 5 of another app does not own the private clip');
        await same(['/c/11', { ...nav, ...asGamesUser(5) }], ['/c/999', { ...nav, ...asGamesUser(5) }], 'nor its watch page');
        await same(['/v/2', { ...video, authorization: 'Bearer games-key' }], ['/v/999', { ...video, authorization: 'Bearer games-key' }], 'another app\'s own key is nobody special');
        const { canAccessPrivate } = require('../server/public/owner-access');
        const row = { id: 11, app_id: 'live', user_id: 5 };
        assert.strictEqual(canAccessPrivate(row, { authType: 'user', appId: 'live', userId: 5, query: {} }, 'clip'), true, 'the owner, through their own app');
        assert.strictEqual(canAccessPrivate(row, { authType: 'app', appId: 'live', query: {} }, 'clip'), true, 'the owning app');
        assert.strictEqual(canAccessPrivate(row, { authType: 'user', appId: 'games', userId: 5, query: {} }, 'clip'), false, 'the same number in another app');
        assert.strictEqual(canAccessPrivate(row, { authType: 'user', appId: null, userId: 5, query: {} }, 'clip'), false, 'a user id with no app');
        console.log('✅ /v /c: an owner is the owner within their own app');

        // ── Signed playback URLs (a reader with no key, e.g. OpenVibe.AI transcribing): only the owning app signs ──
        const signedVia = async (p, headers) => { const x = await get(p, headers); return x.status === 200 ? JSON.parse(x.text) : { status: x.status }; };
        const sv = await signedVia('/api/v1/live/vods/2/signed-url?ttl=600', { authorization: 'Bearer live-key' });
        assert.ok(/^https:\/\/media\.test\/v\/2\?exp=\d+&sig=/.test(sv.url), sv.url);
        assert.strictEqual((await get(sv.url.replace('https://media.test', ''), video)).status, 200, 'a signed URL reads the private VOD');
        const sc = await signedVia('/api/v1/live/clips/11/signed-url', { authorization: 'Bearer live-key' });
        assert.strictEqual((await get(sc.url.replace('https://media.test', ''), video)).status, 200, 'a signed URL reads the private clip');
        await same([sv.url.replace('https://media.test', '').replace('/v/2?', '/v/3?'), video], ['/v/999', video], 'a VOD signature is not valid for another VOD');
        await same([sc.url.replace('https://media.test', '').replace('/c/11?', '/v/11?'), video], ['/v/999', video], 'a clip signature is not a VOD signature');
        await same([sv.url.replace('https://media.test', '').replace(/sig=[^&]+/, 'sig=AAAA'), video], ['/v/999', video], 'a forged signature is nobody');
        assert.strictEqual((await signedVia('/api/v1/live/vods/2/signed-url', asUser(5))).status, 403, 'a call acting for a user does not sign');
        assert.strictEqual((await signedVia('/api/v1/live/vods/2/signed-url', {})).status, 401, 'no key, no URL');
        const late = signing.signedMediaUrl('vod', 2, 10 * 24 * 3600);
        assert.ok(Date.parse(late.expires_at) - Date.now() <= 6 * 3600 * 1000 + 5000, 'at most 6 hours');
        console.log('✅ /v /c: signed URLs for the owning app only');

        // ── Transcript companion ──
        r = await same(['/v/2/transcript.json'], ['/v/999/transcript.json'], 'private VOD transcript looks missing');
        r = await same(['/v/2/transcript.txt'], ['/v/999/transcript.txt'], 'private VOD plain text looks missing');
        assert.strictEqual(r.status, 404);
        assert.ok(!r.text.includes('Secret title'));
        await same(['/v/3/transcript.json'], ['/v/999/transcript.json'], 'legacy private transcript looks missing');
        await same(['/v/4/transcript.json'], ['/v/999/transcript.json'], 'clips-only transcript looks missing');
        console.log('✅ /v/:id/transcript.json: private looks missing');

        // ── transcript-current-access: the kept (30 s) answer goes out only while the recording may still be read ──
        const words = /fixture/i;
        for (const id of [7, 8, 9]) {
            for (const f of ['transcript.txt', 'transcript.json']) {
                r = await get(`/v/${id}/${f}`);
                assert.strictEqual(r.status, 200, `public control: ${id} ${f}`);
                assert.match(r.text, new RegExp(`fixture words spoken in ${id}`), `public control has its words: ${id} ${f}`);
            }
        }
        for (const slot of [70, 80]) assert.match((await get(`/live/${slot}/transcript.json?app=live`)).text, words, `slot ${slot} lists its public recording`);
        await raw.prepare("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = ?").run(7);
        for (const f of ['transcript.txt', 'transcript.json']) {
            r = await same([`/v/7/${f}`], [`/v/999/${f}`], `revoked while kept: ${f} looks missing`);
            assert.strictEqual(r.status, 404);
            assert.ok(!words.test(r.text), `no kept words after revoke: ${f}`);
        }
        r = await get('/live/70/transcript.json?app=live');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual([JSON.parse(r.text).sessions, JSON.parse(r.text).current, words.test(r.text)], [[], null, false], 'the kept slot timeline drops the revoked recording');
        app.locals.sharing = {
            shareOf: async (kind, id) => (kind === 'vod' && Number(id) === 8 ? { audience: 'people' } : null),
            canView: async () => false,
            audiencesOf: async (kind, ids) => {
                if (ids.map(Number).includes(9)) throw new Error('share store down');
                return new Map(ids.map((id) => [Number(id), Number(id) === 8 ? 'people' : 'public']));
            },
        };
        try {
            assert.strictEqual((await get('/v/8', video)).status, 404, 'restricted: the ordinary view refuses a non-member');
            for (const f of ['transcript.txt', 'transcript.json']) {
                r = await same([`/v/8/${f}`], [`/v/999/${f}`], `restricted audience: ${f} refuses like the view`);
                assert.ok(!words.test(r.text), `no kept words for a non-member: ${f}`);
                r = await get(`/v/9/${f}`);
                assert.strictEqual(r.status, 503, `an unreadable audience is not "public": ${f}`);
                assert.ok(!words.test(r.text), `no words when the audience is unknown: ${f}`);
            }
            r = await get('/live/80/transcript.json?app=live');
            assert.deepStrictEqual([JSON.parse(r.text).sessions, words.test(r.text)], [[], false], 'the kept slot timeline drops the restricted recording');
            assert.strictEqual((await get('/v/1/transcript.txt')).status, 200, 'a public recording still reads with the share store on');
        } finally { delete app.locals.sharing; }
        console.log('✅ transcripts: revoked, restricted and unreadable audiences refuse the kept answer');

        // ── transcript-revoke-during-preparation: the audience is read after every other wait, last before sending ──
        const aiTraining = require('../server/ai-training');
        const fetchAll = async (p) => {
            const x = await fetch(base + p, { redirect: 'manual' });
            return { status: x.status, text: await x.text(), robots: x.headers.get('x-robots-tag'), cache: x.headers.get('cache-control') };
        };
        const setPublic = async (id, on) => await raw.prepare('UPDATE vods SET visibility = ?, is_public = ? WHERE id = ?').run(on ? 'public' : 'private', on ? 1 : 0, id);
        const realAll = db.all;
        let duringOwners = null;   // the recording made private while the AI-training owner lookup is on its way
        db.all = async function (sql, ...rest) {
            if (duringOwners != null && /^SELECT id, app_id, object_id, user_id FROM vods WHERE id IN/.test(sql)) {
                const id = duringOwners;
                duringOwners = null;
                await setPublic(id, false);
            }
            return await realAll.call(this, sql, ...rest);
        };
        const savedSignals = process.env.MEDIA_AI_TRAINING_SIGNALS;
        process.env.MEDIA_AI_TRAINING_SIGNALS = '1';   // the owner lookup runs (Live user 5, no subject yet: off, no Network call)
        aiTraining._reset();
        try {
            for (const [p, missing] of [['/v/12/transcript.txt', '/v/999/transcript.txt'], ['/v/12/transcript.json', '/v/999/transcript.json'], ['/live/120/transcript.json?app=live', null]]) {
                await setPublic(12, true);
                r = await fetchAll(p);   // kept (30 s) while public
                assert.strictEqual(r.status, 200, `prepared control: ${p}`);
                assert.match(r.text, words, `prepared control has its words: ${p}`);
                assert.strictEqual(r.robots, 'noai, noimageai', `an unresolved owner is off: ${p}`);
                assert.strictEqual(r.cache, 'no-store', `revocable words are kept by no shared or browser cache: ${p}`);
                duringOwners = 12;
                r = await fetchAll(p);
                assert.strictEqual(duringOwners, null, `the revoke landed during preparation: ${p}`);
                assert.ok(!words.test(r.text), `no kept words after a revoke during preparation: ${p}`);
                if (missing) {
                    const m = await fetchAll(missing);
                    assert.deepStrictEqual(r, m, `revoked during preparation looks missing, headers included: ${p}`);
                    assert.strictEqual(r.status, 404);
                } else {
                    assert.strictEqual(r.status, 200);
                    assert.deepStrictEqual([JSON.parse(r.text).sessions, JSON.parse(r.text).current, r.robots, r.cache], [[], null, null, 'no-store'],
                        'the timeline drops a recording revoked during preparation, and its owner marks no answer');
                }
            }
        } finally {
            db.all = realAll;
            duringOwners = null;
            if (savedSignals === undefined) delete process.env.MEDIA_AI_TRAINING_SIGNALS; else process.env.MEDIA_AI_TRAINING_SIGNALS = savedSignals;
            aiTraining._reset();
        }
        let duringShares = false;   // recording 13 made private while the share store answers (its share row still says public)
        app.locals.sharing = {
            shareOf: async () => ({ audience: 'public' }),
            canView: async () => true,
            audiencesOf: async (kind, ids) => {
                if (duringShares) { duringShares = false; await setPublic(13, false); }
                return new Map(ids.map((id) => [Number(id), 'public']));
            },
        };
        try {
            for (const [p, missing] of [['/v/13/transcript.txt', '/v/999/transcript.txt'], ['/v/13/transcript.json', '/v/999/transcript.json'], ['/live/130/transcript.json?app=live', null]]) {
                await setPublic(13, true);
                r = await fetchAll(p);
                assert.strictEqual(r.status, 200, `shared control: ${p}`);
                assert.match(r.text, words, `shared control has its words: ${p}`);
                duringShares = true;
                r = await fetchAll(p);
                assert.strictEqual(duringShares, false, `the revoke landed while the share store answered: ${p}`);
                assert.ok(!words.test(r.text), `no kept words after a revoke during the share read: ${p}`);
                if (missing) assert.deepStrictEqual(r, await fetchAll(missing), `revoked during the share read looks missing: ${p}`);
                else assert.deepStrictEqual([r.status, JSON.parse(r.text).sessions], [200, []], 'the timeline drops it too');
            }
        } finally { delete app.locals.sharing; }
        console.log('✅ transcripts: a revoke during response preparation refuses the kept answer');

        // ── Retired predecessor routes (C-75): gone for every row, public ones included ──
        r = await get('/api/thumbnails/vod-1-0.jpg');
        assert.deepStrictEqual([r.status, r.location], [404, null], 'legacy thumbnail names neither redirect nor serve');
        assert.strictEqual((await get('/api/thumbnails/vod-1-111.jpg')).status, 404, 'not even the exact current file name');
        assert.strictEqual((await get('/f/screenshots/shot-1.png')).status, 404, 'screenshots by file name are gone (object URLs serve them)');
        console.log('✅ /v/<file name>, /api/thumbnails/<name>, /f/screenshots/<name>: retired');

        // ── /o: a private object is missing without a signature, whatever its lifecycle ──
        await same([`/o/${privDeleted}`], ['/o/med_01JAB2C3D4E5F6G7H8J9K0MNPQ'], 'deleted private object: 404, not 410');
        await same([`/o/${privUploading}`], ['/o/med_01JAB2C3D4E5F6G7H8J9K0MNPQ'], 'unfinished private object: 404');
        assert.strictEqual((await get(`/o/${pubDeleted}`)).status, 410, 'a deleted public object may say Gone');
        const s = signing.signedDownloadUrl(privDeleted, 60);
        assert.strictEqual((await get(s.url.replace('https://media.test', ''))).status, 410, 'with a valid signature the lifecycle answer is fine');
        console.log('✅ /o: private objects look missing before any lifecycle answer');

        // ── Paste routes: every slug is a 301 to Community, so private, public and missing answer in
        //    exactly the same shape and Media reads no row at all ──
        const redirectsTo = async (p) => { const x = await get(p); assert.strictEqual(x.status, 301, `${p} redirects`); return x.location; };
        assert.strictEqual(await redirectsTo('/p/priv-text'), 'https://openvibe.community/p/priv-text', 'a private paste page redirects like any other slug');
        assert.strictEqual(await redirectsTo('/p/no-such'), 'https://openvibe.community/p/no-such', 'a missing slug goes to Community too');
        assert.strictEqual(await redirectsTo('/p/pub-text'), 'https://openvibe.community/p/pub-text', 'and so does a public one');
        assert.strictEqual(await redirectsTo('/p/priv-text/raw'), 'https://openvibe.community/p/priv-text/raw', 'raw keeps the suffix; nothing singles out a private paste');
        // /p/:slug/screenshot: a slug Media doesn't hold (pastes made in Community since the move, whose
        // screenshots hero moments linked here) goes to Community; a private one answers the same way.
        assert.strictEqual(await redirectsTo('/p/no-such/screenshot'), 'https://openvibe.community/p/no-such/screenshot', 'an unknown screenshot slug goes to Community');
        assert.strictEqual(await redirectsTo('/p/priv-shot/screenshot'), 'https://openvibe.community/p/priv-shot/screenshot', 'a private screenshot looks like an unknown one');
        console.log('✅ /p/:slug: private looks missing (every slug redirects)');

        // ── v1 detail routes when the app acts for a user ──
        await same(['/api/v1/live/vods/2', asUser(77)], ['/api/v1/live/vods/999', asUser(77)], 'acting non-owner: private VOD looks missing');
        await same(['/api/v1/live/vods/3', asUser(77)], ['/api/v1/live/vods/999', asUser(77)], 'acting non-owner: legacy private VOD looks missing');
        await same(['/api/v1/live/clips/11', asUser(77)], ['/api/v1/live/clips/999', asUser(77)], 'acting non-owner: private clip looks missing');
        await same(['/api/v1/live/clips', asUser(77), 'POST', { vod_id: 2, start_s: 0, end_s: 5 }],
            ['/api/v1/live/clips', asUser(77), 'POST', { vod_id: 999, start_s: 0, end_s: 5 }], 'acting non-owner cannot probe a private VOD by clipping it');
        r = await get('/api/v1/live/vods/2', asUser(5));
        assert.strictEqual(r.status, 200, 'the owner, acting, sees their VOD');
        assert.strictEqual(JSON.parse(r.text).title, 'Secret title');
        assert.strictEqual((await get('/api/v1/live/vods/2', { authorization: 'Bearer live-key' })).status, 200, 'the app key alone sees the namespace');
        assert.strictEqual((await get('/api/v1/live/clips/11', asUser(5))).status, 200);
        assert.strictEqual((await get('/api/v1/live/vods/6', asUser(77))).status, 200, 'unlisted stays reachable by id');

        assert.strictEqual((await get('/api/v1/live/pastes/priv-text', asUser(5))).status, 404, 'the paste API is gone');
        console.log('✅ v1 detail: acting non-owners get the missing answer');

        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('private-not-found: all checks passed');
        process.exit(0);
    })().catch((err) => { console.error(err); server.close(); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
