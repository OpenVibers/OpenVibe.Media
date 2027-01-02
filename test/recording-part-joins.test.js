'use strict';
// A part that joins a recording (docs/recordings.md) gets the recording's visibility and share audience: one added
// after its owner chose Private, Unlisted or Specific people on the share sheet does not start out public, through the
// app's PUT /recordings/:key and through Live's timeline (attachTimelineVod). Never raised: a part already more private
// keeps its choice, and a part that has joined is the owner's to open again.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-recording-joins-'));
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
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-recording-joins' });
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
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { body, as, headers = {} } = {}) => {
        const h = { 'sec-fetch-site': 'same-origin', ...headers };
        if (as) h.cookie = `ov_token=${token(as)}`;
        else if (p.startsWith('/api/v1/live/')) h.authorization = 'Bearer live-key-recording-joins';
        let payload = body;
        if (body && !(body instanceof FormData)) { payload = JSON.stringify(body); h['content-type'] = 'application/json'; }
        const r = await fetch(base + p, { method, headers: h, body: payload, redirect: 'manual' });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch { /* bytes */ }
        return { status: r.status, text, body: json };
    };
    const bytes = { accept: 'video/webm', 'sec-fetch-dest': 'video' };

    // One finished part of a stream, public, owned by OWNER, with its share row (as the app's POST /vods leaves it).
    let n = 0;
    const part = async (stream, visibility = 'public') => {
        const r = await call('POST', '/api/v1/live/vods', { body: { title: `GARDEN (Part ${++n})`, user_id: 5, stream_id: stream } });
        assert.strictEqual(r.status, 201, r.text);
        const f = new FormData();
        f.append('chunk', new Blob([Buffer.alloc(40000, 1)], { type: 'video/webm' }), 'a.webm');
        await call('POST', `/api/v1/live/vods/${r.body.id}/chunks`, { body: f });
        const objectId = (await finalizeVod(r.body.id)).object_id;
        await raw.prepare('UPDATE media_objects SET owner_subject = ? WHERE id = ?').run(OWNER, objectId);
        await raw.prepare("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?").run(String(r.body.id));
        if (visibility !== 'public') await db.setVodVisibility(r.body.id, visibility);
        await sharing.register('vod', r.body.id, visibility);
        return r.body.id;
    };
    const shareOf = async (id) => (await sharing.shareOf('vod', id)).audience;
    const columnOf = async (id) => (await db.getVodById(id)).visibility;
    const seen = async (id) => [await columnOf(id), await shareOf(id)];
    const sheet = async (id, audience) => {
        const r = await call('PUT', `/api/v1/vod/${id}/share`, { as: OWNER, body: { audience, ...(audience === 'people' ? { members: [] } : {}) } });
        assert.strictEqual(r.status, 200, r.text);
    };
    const group = async (key, list) => {
        const r = await call('PUT', `/api/v1/live/recordings/${key}`, { body: { parts: list } });
        assert.strictEqual(r.status, 200, r.text);
        return r.body;
    };

    try {
        // ── Private on the sheet, then a part joins through PUT /recordings/:key ──
        const p1 = await part(4510), p2 = await part(4510);
        const rec = (await group('stream:4510', [p1, p2])).id;
        await sheet(p1, 'private');
        assert.strictEqual((await model.getObject(rec)).visibility, 'private');
        const p3 = await part(4510);
        assert.deepStrictEqual(await seen(p3), ['public', 'public'], 'a new part starts public on its own');
        await group('stream:4510', [p1, p2, p3]);
        assert.deepStrictEqual(await seen(p3), ['private', 'private'], 'the part that joined gets the recording\'s row and share row');
        assert.strictEqual((await model.getObject((await db.getVodById(p3)).object_id)).visibility, 'private', 'and its object');
        assert.strictEqual((await call('GET', `/v/${p3}`, { as: STRANGER, headers: bytes })).status, 404, 'a stranger gets no part 3');
        assert.strictEqual((await call('GET', `/v/${p3}`, { headers: bytes })).status, 404, 'nor does anyone signed out');
        console.log('✅ a part that joins a private recording is private, row, object and share row');

        // A new first part is the recording's face: it no longer brings the recording object back to public.
        const p0 = await part(4510);
        await group('stream:4510', [p0, p1, p2, p3]);
        assert.deepStrictEqual(await seen(p0), ['private', 'private']);
        assert.strictEqual((await model.getObject(rec)).visibility, 'private', 'a public part put first does not open the recording');
        console.log('✅ a part put first does not open the recording');

        // Joined, a part is the owner's again: Everyone on its sheet opens the whole video, and the same grouping sent
        // again (Live repeats it) leaves that choice alone.
        await sheet(p3, 'public');
        await group('stream:4510', [p0, p1, p2, p3]);
        assert.deepStrictEqual(await seen(p3), ['public', 'public']);
        assert.deepStrictEqual(await seen(p1), ['public', 'public']);
        assert.strictEqual((await model.getObject(rec)).visibility, 'public');
        // Never raised: a part already private keeps it when it joins a public recording.
        const pPrivate = await part(4510, 'private');
        await group('stream:4510', [p0, p1, p2, p3, pPrivate]);
        assert.deepStrictEqual(await seen(pPrivate), ['private', 'private'], 'a private part stays private');
        assert.deepStrictEqual(await seen(p1), ['public', 'public'], 'and the parts already there are not touched');
        console.log('✅ a repeated grouping keeps the owner\'s later choice; a more private part is never raised');

        // ── Unlisted: the part joins unlisted, its share row a link ──
        const u1 = await part(4511), u2 = await part(4511);
        await group('stream:4511', [u1, u2]);
        await sheet(u1, 'link');
        const u3 = await part(4511);
        await group('stream:4511', [u1, u2, u3]);
        assert.deepStrictEqual(await seen(u3), ['unlisted', 'link']);
        console.log('✅ an unlisted recording: the part joins unlisted');

        // ── Specific people: the part joins private, as the other parts are ──
        const s1 = await part(4512), s2 = await part(4512);
        await group('stream:4512', [s1, s2]);
        await sheet(s1, 'people');
        const s3 = await part(4512);
        await group('stream:4512', [s1, s2, s3]);
        assert.deepStrictEqual(await seen(s3), ['private', 'private']);
        assert.strictEqual((await call('GET', `/v/${s3}`, { as: STRANGER, headers: bytes })).status, 404);
        console.log('✅ Specific people: the part joins private');

        // ── Born before #886: a second part made private alone, the first part and the object left public ──
        const b1 = await part(4513), b2 = await part(4513);
        const bRec = (await group('stream:4513', [b1, b2])).id;
        await db.setVodVisibility(b2, 'private');
        await sharingLib.syncShareAudience(raw, 'vod', b2, 'private');
        assert.strictEqual((await model.getObject(bRec)).visibility, 'public');
        const b3 = await part(4513);
        await group('stream:4513', [b1, b2, b3]);
        assert.deepStrictEqual(await seen(b3), ['private', 'private'], 'the lowest of the recording and its parts');
        console.log('✅ a recording left half private before #886: the part joins private');

        // ── A recording formed now: the second part gets the first part's choice ──
        const f1 = await part(4514);
        await sheet(f1, 'private');
        const f2 = await part(4514);
        const fRec = (await group('stream:4514', [f1, f2])).id;
        assert.deepStrictEqual(await seen(f2), ['private', 'private']);
        assert.strictEqual((await model.getObject(fRec)).visibility, 'private');
        console.log('✅ a recording formed after Private on its first part: the second part is private');

        // ── Two at once: Private on the sheet while a part joins. Whichever goes first, the new part ends private ──
        const c1 = await part(4515), c2 = await part(4515);
        await group('stream:4515', [c1, c2]);
        const c3 = await part(4515);
        await Promise.all([sheet(c1, 'private'), group('stream:4515', [c1, c2, c3])]);
        assert.deepStrictEqual(await seen(c3), ['private', 'private']);
        assert.deepStrictEqual(await seen(c2), ['private', 'private']);
        console.log('✅ Private on the sheet and a joining part at once: every part ends private');

        // ── Live's timeline: a part that joins after Private joins private (before, it was refused and left public) ──
        const t1 = await part(4516);
        const tRec = await recordings.attachTimelineVod(await db.getVodById(t1));
        assert.ok(tRec && tRec.id, 'the timeline recording forms on its first part');
        await sheet(t1, 'private');
        assert.strictEqual((await model.getObject(tRec.id)).visibility, 'private');
        const t2 = await part(4516);
        const joined = await recordings.attachTimelineVod(await db.getVodById(t2));
        assert.strictEqual(joined.id, tRec.id, 'the part joins the same recording');
        assert.deepStrictEqual((await recordings.get('live', tRec.id, { hls: false })).parts.map((p) => p.vod_id), [t1, t2]);
        assert.deepStrictEqual(await seen(t2), ['private', 'private']);
        assert.strictEqual((await call('GET', `/v/${t2}`, { as: STRANGER, headers: bytes })).status, 404);
        console.log('✅ the timeline path: the part joins private');

        // ── Joined before this release: the part kept its public visibility in a private or unlisted recording ──
        // (the previous release's setParts added the part row and nothing else). Once at boot (vod/recording-part-caps.js)
        // it gets the recording's visibility; a part made private alone before #886 and the parts beside it are untouched.
        const partCaps = require('../server/vod/recording-part-caps');
        const joinedBefore = async (key, list, extra) => {
            const recId = (await recordings.byKey('live', key, { hls: false })).id;
            await raw.prepare('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, ?, ?, 0, NULL)')
                .run(recId, list.length + 1, extra);
            return recId;
        };
        const o1 = await part(4517), o2 = await part(4517);
        await group('stream:4517', [o1, o2]);
        await sheet(o1, 'private');
        const o3 = await part(4517);
        const oRec = await joinedBefore('stream:4517', [o1, o2], o3);
        const l1 = await part(4518), l2 = await part(4518);
        await group('stream:4518', [l1, l2]);
        await sheet(l1, 'link');
        const l3 = await part(4518);
        await joinedBefore('stream:4518', [l1, l2], l3);
        assert.deepStrictEqual(await seen(o3), ['public', 'public']);
        assert.strictEqual((await call('GET', `/v/${o3}`, { as: STRANGER, headers: bytes })).status, 200, 'before the sweep, part 3 plays to anyone');
        await group('stream:4517', [o1, o2, o3]);
        assert.deepStrictEqual(await seen(o3), ['public', 'public'], 'the same grouping sent again does not reach a part already joined');
        // legacy-first-before-sweep: the part that joined before, put first, does not open the recording object, so the
        // sweep below still finds it above its recording.
        await group('stream:4517', [o3, o1, o2]);
        assert.strictEqual((await model.getObject(oRec)).visibility, 'private', 'a public part that joined before, put first, does not open the recording');
        assert.deepStrictEqual(await seen(o1), ['private', 'private'], 'and the parts beside it stay private');
        // A viewer's clip of part 3, public with it: it follows the part down (vod-clip-caps.js).
        const o3clip = (await db.createClip({ app_id: 'live', vod_id: o3, stream_id: 4517, user_id: 9, title: 'part 3 moment',
            start_time: 1, end_time: 3, duration_seconds: 2, visibility: 'public', status: 'ready' })).lastInsertRowid;
        await sharing.register('clip', o3clip, 'public');
        const swept = await partCaps.sweep({ log: { warn() {} } });
        assert.deepStrictEqual(swept, { skipped: false, checked: 2, capped: 2, failed: 0 }, 'only the two parts that joined above their recording');
        assert.deepStrictEqual(await seen(o3), ['private', 'private'], 'the part gets the recording\'s row and share row');
        assert.strictEqual((await model.getObject((await db.getVodById(o3)).object_id)).visibility, 'private', 'and its object');
        assert.strictEqual((await call('GET', `/v/${o3}`, { as: STRANGER, headers: bytes })).status, 404, 'a stranger gets no part 3');
        assert.strictEqual((await call('GET', `/v/${o3}`, { headers: bytes })).status, 404, 'nor does anyone signed out');
        assert.deepStrictEqual([(await db.getClipById(o3clip)).visibility, (await sharing.shareOf('clip', o3clip)).audience], ['private', 'private'],
            'part 3\'s clip follows it, with its share row');
        assert.strictEqual((await model.getObject((await db.getClipById(o3clip)).object_id)).visibility, 'private', 'and its object');
        assert.deepStrictEqual(await seen(l3), ['unlisted', 'link'], 'an unlisted recording: its part is unlisted');
        assert.strictEqual((await model.getObject(oRec)).visibility, 'private');
        assert.deepStrictEqual([await seen(b1), await seen(b2)], [['public', 'public'], ['private', 'private']], 'a part private alone before #886 leaves the others');
        assert.deepStrictEqual(await partCaps.sweep(), { skipped: true, checked: 0, capped: 0, failed: 0 }, 'once');
        // Opened again by its owner, the whole recording is public, and a later boot leaves it so.
        await sheet(o3, 'public');
        assert.deepStrictEqual([await seen(o1), await seen(o3)], [['public', 'public'], ['public', 'public']]);
        await partCaps.sweep();
        assert.deepStrictEqual(await seen(o3), ['public', 'public']);
        await group('stream:4517', [o3, o1, o2]);
        assert.strictEqual((await model.getObject(oRec)).visibility, 'public', 'the owner\'s Everyone holds across a regroup');
        console.log('✅ a part that joined a private recording before this release is brought down once at boot');
        console.log('recording part joins: all passed');
    } finally {
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
