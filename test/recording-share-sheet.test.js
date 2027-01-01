'use strict';
// A recording in two parts (docs/recordings.md) follows the share sheet like it follows PUT /vods/:id: Private on part
// 1's sheet makes the joined video's object and part 2 private, part 2's share row with its column, so the joined
// playlist and part 2's watch page are missing to a stranger. Everyone puts them all back. A late call for an older
// choice never brings the video back, and the app's PUT /vods/:id keeps part 2's share row in step too.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-recording-share-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'), MEDIA_PUBLIC_URL: 'https://media.test',
        MEDIA_HLS_ENABLED: '1', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_SIGNING_SECRET: 'test-signing-secret',
        OV_NETWORK_URL: 'https://openvibe.network', OV_NETWORK_INTERNAL_URL: 'https://openvibe.network',
    });
    delete process.env.EVENTS_URL;
    delete process.env.OV_OAUTH_CLIENT_SECRET;

    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const model = require('../server/objects/model');
    const timeline = require('../server/objects/timeline');
    const tools = require('../server/vod/media-tools');
    const recordings = require('../server/vod/recordings');
    const sharingLib = require('../server/sharing');
    const { ids } = require('openvibe-contracts');
    const vodStorage = require('../server/vod/vod-storage');
    await vodStorage.tierConfig.init(vodStorage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    const { finalizeVod } = require('../server/vod/finalize');
    require('../server/thumbnails/thumbnail-service').generateVodThumbnail = async () => null;
    tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: 30, error: null });
    tools.probeDuration = async () => ({ ok: true, seconds: 30, format: {}, streams: [], error: null });
    tools.remuxForSeeking = async () => true;
    tools.probeVodInfo = async () => ({ duration: 30 });
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-recording-share' });
    const raw = db.getDb();

    const OWNER = ids.newId('user');
    const STRANGER = ids.newId('user');
    const PEOPLE = { [OWNER]: 'carol', [STRANGER]: 'sam' };
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    auth._setNetworkPublicKeyForTests(keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const now = () => Math.floor(Date.now() / 1000);
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = (subject) => {
        const claims = { sub: 1, subject_id: subject, username: PEOPLE[subject], role: 'user', iss: 'https://openvibe.network', aud: ['openvibe.network', 'openvibe.media'], iat: now(), exp: now() + 600 };
        const input = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}`;
        return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), keys.privateKey).toString('base64url')}`;
    };
    const networkJson = async ({ path: p, method = 'GET' } = {}) => {
        if (p === '/internal/identity/resolve-batch') return { results: {} };
        if (p === '/internal/notifications/push') return { queued: true };
        const err = new Error(`no mock Network route ${method} ${p}`); err.status = 404; throw err;
    };
    const sharing = sharingLib.createSharing({ db: raw, config: require('../server/config'), networkJson, log: console });

    const app = express();
    app.locals.sharing = sharing;
    app.use(express.json());
    app.use((req, _res, next) => {
        req.cookies = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
            const i = part.indexOf('=');
            if (i > 0) req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
        }
        next();
    });
    {   // the share API as server/index.js mounts it
        const routed = Object.create(sharing.shares);
        routed.update = async (viewer, ref, body, opts) => { await sharing.ensure(ref.kind, ref.id); return await sharing.shares.update(viewer, ref, body, opts); };
        const shareApi = express.Router();
        shareApi.use(sharingLib.attachViewer);
        shareApi.use(sharing.shares.router({ service: 'media', authenticate: (req) => (req.shareClaims ? sharingLib.shareViewer(req.shareClaims) : null), describe: sharingLib.describeRef(raw) }));
        app.use((req, res, next) => (/^\/api\/v1\/(?:vod|clip)\/[^/]+\/share(?:\/|$)/.test(req.path) ? shareApi(req, res, next) : next()));
    }
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/recordings', recordings.router);
    app.use('/o', require('../server/objects/routes').publicRouter);
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { body, as, headers = {} } = {}) => {
        const h = { 'sec-fetch-site': 'same-origin', ...headers };
        if (as) h.cookie = `ov_token=${token(as)}`;
        else if (p.startsWith('/api/v1/live/')) h.authorization = 'Bearer live-key-recording-share';
        let payload = body;
        if (body && !(body instanceof FormData)) { payload = JSON.stringify(body); h['content-type'] = 'application/json'; }
        const r = await fetch(base + p, { method, headers: h, body: payload, redirect: 'manual' });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch { /* bytes */ }
        return { status: r.status, text, body: json };
    };
    const bytes = { accept: 'video/webm', 'sec-fetch-dest': 'video' };

    try {
        // Two finished parts of stream 4410 with timelines on this node's disk, owned by OWNER.
        const row = (seq, start, end) => ({ seq, name: timeline.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq > 0 ? start : null,
            key: `x/source/${timeline.segmentName(seq)}`, local_path: null, durable_provider: null, packed_object_id: null, byte_offset: null,
            byte_length: 10, sha256: String(Math.abs(seq) % 10).repeat(64), durability: 'local', init_name: null });
        const parts = [];
        for (const title of ['GARDEN (Part 1)', 'GARDEN (Part 2)']) {
            const r = await call('POST', '/api/v1/live/vods', { body: { title, user_id: 5, stream_id: 4410 } });
            assert.strictEqual(r.status, 201, r.text);
            const f = new FormData();
            f.append('chunk', new Blob([Buffer.alloc(40000, 1)], { type: 'video/webm' }), 'a.webm');
            await call('POST', `/api/v1/live/vods/${r.body.id}/chunks`, { body: f });
            const objectId = (await finalizeVod(r.body.id)).object_id;
            const obj = await model.getObject(objectId);
            await timeline.replace(objectId, 'source', [row(0, 0, 0), row(1, 0, 4000), row(2, 4000, 8000)].map((s) => {
                const p = timeline.localPathFor(obj, 'source', s.name, 'v1');
                fs.mkdirSync(path.dirname(p), { recursive: true });
                const b = Buffer.from(`${title}:${s.name}`);
                fs.writeFileSync(p, b);
                return { ...s, local_path: p, byte_length: b.length };
            }));
            // The person behind the part (the owner-subject job's answer); its share row is registered again with them.
            await raw.prepare('UPDATE media_objects SET owner_subject = ? WHERE id = ?').run(OWNER, objectId);
            await raw.prepare("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?").run(String(r.body.id));
            await sharing.register('vod', r.body.id, 'public');
            parts.push(r.body.id);
        }
        const [p1, p2] = parts;
        const put = await call('PUT', '/api/v1/live/recordings/stream:4410', { body: { parts: [p1, p2] } });
        assert.strictEqual(put.status, 200, put.text);
        const rec = put.body.id;
        const shareOf = async (id) => (await sharing.shareOf('vod', id)).audience;
        // A viewer's clip of part 2 cut in that part's own time, not in recording time (server/vod/vod-clip-caps.js).
        const ownTime = (await db.createClip({ app_id: 'live', vod_id: p2, stream_id: 4410, user_id: 9, title: 'garden moment',
            start_time: 1, end_time: 3, duration_seconds: 2, visibility: 'public', status: 'ready' })).lastInsertRowid;
        await sharing.register('clip', ownTime, 'public');
        const clipNow = async () => [(await db.getClipById(ownTime)).visibility, (await sharing.shareOf('clip', ownTime)).audience];
        const columnOf = async (id) => (await db.getVodById(id)).visibility;

        assert.strictEqual((await call('GET', `/o/${rec}/master.m3u8`)).status, 200, 'the joined video plays while public');
        assert.strictEqual((await call('GET', `/v/${p2}`, { as: STRANGER, headers: bytes })).status, 200, 'and part 2 by itself');

        // ── Private on part 1's share sheet ──
        let r = await call('PUT', `/api/v1/vod/${p1}/share`, { as: OWNER, body: { audience: 'private' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(await columnOf(p1), 'private');
        assert.strictEqual((await model.getObject(rec)).visibility, 'private', 'the recording object follows the sheet');
        assert.strictEqual((await call('GET', `/o/${rec}/master.m3u8`)).status, 404, 'the joined playlist is missing unsigned');
        assert.strictEqual((await call('GET', `/o/${rec}/source/index.m3u8`)).status, 404, 'and its media playlist');
        assert.strictEqual(await columnOf(p2), 'private', 'part 2\'s row follows');
        assert.strictEqual(await shareOf(p2), 'private', 'and its share row');
        assert.strictEqual((await call('GET', `/v/${p2}`, { as: STRANGER, headers: bytes })).status, 404, 'a stranger gets no part 2');
        assert.strictEqual((await call('GET', `/v/${p2}`, { headers: bytes })).status, 404, 'nor does anyone signed out');
        assert.deepStrictEqual(await clipNow(), ['private', 'private'], 'a clip cut on part 2 in its own time follows the sheet');
        console.log('✅ Private on the sheet: the joined video, every part and their clips follow');

        // ── A late call carrying the older choice never brings the video back ──
        await recordings.syncPart(p1, { visibility: 'public', syncAudience: sharing.syncAudience });
        assert.strictEqual((await model.getObject(rec)).visibility, 'private', 'the part\'s own column decides');
        assert.strictEqual(await columnOf(p2), 'private');
        assert.strictEqual(await shareOf(p2), 'private');
        // Two saves at once end on the same answer everywhere.
        await Promise.all([recordings.syncPart(p1, { visibility: 'private', syncAudience: sharing.syncAudience }),
            recordings.syncPart(p1, { visibility: 'private', syncAudience: sharing.syncAudience })]);
        assert.strictEqual((await model.getObject(rec)).visibility, 'private');
        console.log('✅ a late or repeated call keeps the latest choice');

        // ── A failure with the other parts never leaves the joined video public ──
        await model.updateObject(rec, { visibility: 'public' });   // as main left it before this change
        const broken = async () => { throw new Error('share store down'); };
        await assert.rejects(recordings.syncPart(p1, { visibility: 'private', syncAudience: broken }), /share store down/, 'the failure is the caller\'s to see');
        assert.strictEqual((await model.getObject(rec)).visibility, 'private', 'the recording object changed first');
        assert.strictEqual((await call('GET', `/o/${rec}/master.m3u8`)).status, 404);
        console.log('✅ a failure with the parts still makes the joined video private');

        // ── Everyone on the sheet: all of it plays again ──
        r = await call('PUT', `/api/v1/vod/${p1}/share`, { as: OWNER, body: { audience: 'public' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((await call('GET', `/o/${rec}/master.m3u8`)).status, 200, 'the joined video plays');
        assert.deepStrictEqual([await columnOf(p2), await shareOf(p2)], ['public', 'public']);
        assert.strictEqual((await call('GET', `/v/${p2}`, { as: STRANGER, headers: bytes })).status, 200);
        assert.deepStrictEqual(await clipNow(), ['private', 'private'], 'Everyone again never opens the clip');

        // ── Specific people on the sheet: private for everyone else, every part too ──
        r = await call('PUT', `/api/v1/vod/${p1}/share`, { as: OWNER, body: { audience: 'people', members: [] } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((await call('GET', `/o/${rec}/master.m3u8`)).status, 404);
        assert.deepStrictEqual([await columnOf(p2), await shareOf(p2)], ['private', 'private']);
        assert.strictEqual((await call('GET', `/v/${p2}`, { as: STRANGER, headers: bytes })).status, 404);
        r = await call('PUT', `/api/v1/vod/${p1}/share`, { as: OWNER, body: { audience: 'public' } });
        assert.strictEqual(r.status, 200, r.text);
        console.log('✅ Everyone and Specific people on the sheet reach every part');

        // ── The app's PUT /vods/:id: part 2's share row follows its column ──
        r = await call('PUT', `/api/v1/live/vods/${p1}`, { body: { visibility: 'private' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([await columnOf(p2), await shareOf(p2)], ['private', 'private'], 'the share row, not only the column');
        assert.strictEqual((await call('GET', `/v/${p2}`, { as: STRANGER, headers: bytes })).status, 404, 'so part 2 is missing to a stranger');
        assert.strictEqual((await call('GET', `/o/${rec}/master.m3u8`)).status, 404);
        console.log('✅ PUT /vods/:id keeps the other parts\' share rows in step');

        // ── A VOD of one part made private on its sheet while its clip can't be lowered: the save fails, not read as done ──
        // The sheet saved the audience and lowered the clips after commit, where a failure was only logged; the same
        // audience saved again is no change (the sheet does nothing), so the clip stayed public for good.
        {
            const made = await call('POST', '/api/v1/live/vods', { body: { title: 'SOLO', user_id: 5, stream_id: 4420 } });
            assert.strictEqual(made.status, 201, made.text);
            const solo = made.body.id;
            await raw.prepare('UPDATE media_objects SET owner_subject = ? WHERE id = ?').run(OWNER, (await db.getVodById(solo)).object_id);
            await raw.prepare("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?").run(String(solo));
            await sharing.register('vod', solo, 'public');
            const clip = (await db.createClip({ app_id: 'live', vod_id: solo, stream_id: 4420, user_id: 9, title: 'solo moment',
                start_time: 1, end_time: 3, duration_seconds: 2, visibility: 'public', status: 'ready' })).lastInsertRowid;
            await sharing.register('clip', clip, 'public');
            const soloNow = async () => [(await db.getVodById(solo)).visibility, (await db.getClipById(clip)).visibility, (await sharing.shareOf('clip', clip)).audience];
            const caps = require('../server/vod/vod-clip-caps');
            const realCap = caps.capInTx;
            caps.capInTx = async () => { caps.capInTx = realCap; throw new Error('clip row locked'); };
            r = await call('PUT', `/api/v1/vod/${solo}/share`, { as: OWNER, body: { audience: 'private' } });
            caps.capInTx = realCap;
            assert.ok(r.status >= 500, `a lowering that failed is not a saved sheet: ${r.status} ${r.text}`);
            assert.deepStrictEqual(await soloNow(), ['public', 'public', 'public'], 'nothing half done');
            r = await call('PUT', `/api/v1/vod/${solo}/share`, { as: OWNER, body: { audience: 'private' } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(await soloNow(), ['private', 'private', 'private'], 'the owner\'s retry lowers the clip');
            assert.strictEqual((await call('GET', `/c/${clip}`)).status, 404, 'and its watch page is missing signed out');
        }
        console.log('✅ a sheet whose clip lowering fails answers an error, and saving again lowers the clip');

        // ── A public VOD that joins the private recording is made private there (#1021), and its own clips with it ──
        {
            const made = await call('POST', '/api/v1/live/vods', { body: { title: 'GARDEN (Part 3)', user_id: 5, stream_id: 4410 } });
            assert.strictEqual(made.status, 201, made.text);
            const p3 = made.body.id;
            const f = new FormData();
            f.append('chunk', new Blob([Buffer.alloc(40000, 1)], { type: 'video/webm' }), 'a.webm');
            await call('POST', `/api/v1/live/vods/${p3}/chunks`, { body: f });
            await finalizeVod(p3);
            const clip = (await db.createClip({ app_id: 'live', vod_id: p3, stream_id: 4410, user_id: 9, title: 'late moment',
                start_time: 1, end_time: 3, duration_seconds: 2, visibility: 'public', status: 'ready' })).lastInsertRowid;
            await sharing.register('clip', clip, 'public');
            assert.strictEqual(await columnOf(p1), 'private', 'the recording is private now');
            r = await call('PUT', '/api/v1/live/recordings/stream:4410', { body: { parts: [p1, p2, p3] } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(await columnOf(p3), 'private', 'the part joins private');
            assert.deepStrictEqual([(await db.getClipById(clip)).visibility, (await sharing.shareOf('clip', clip)).audience], ['private', 'private'],
                'a clip of the joining part follows it');
            assert.strictEqual((await model.getObject((await db.getClipById(clip)).object_id)).visibility, 'private', 'and its object');
            assert.strictEqual((await call('GET', `/c/${clip}`)).status, 404, 'its watch page is missing signed out');
        }
        console.log('✅ a part that joins a private recording takes its clips along');
        console.log('recording share sheet: all passed');
    } finally {
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
