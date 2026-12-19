'use strict';
/**
 * Frame search over retained timeline-marker evidence (plan-frames §3/§5):
 *   POST /v1/frames/:objectId/search -> media.frames-search-result@1
 * Covers the marker index model/revision/coverage, contract validation, frame URLs, request validation, cursor
 * access binding, window boundaries, private access, missing timeline heads, active-recording deferral and refresh.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
        console.log('frame-search: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frame-search-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const video = path.join(process.env.VOD_PATH, 'clip.mp4');
    fs.copyFileSync(path.join(__dirname, 'fixtures/live-timeline/synthetic-cmaf.mp4'), video);

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const auth = require('../server/auth');
    const contracts = require('openvibe-contracts');
    const { createRoutes } = require('../server/frames/routes');
    const { createStore } = require('../server/timelines/store');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const now = Math.floor(Date.now() / 1000);
    const ownerToken = jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: OWNER, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title, visibility) => {
        const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: video, file_size: fs.statSync(video).size, duration_seconds: 9, visibility });
        const id = Number(r.lastInsertRowid);
        const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${id}`);
        assert.ok(obj && obj.lifecycle_status === 'ready', 'the fixture VOD projects a ready object');
        return { rowId: id, objId: obj.id };
    };
    const pub = await mk('Searchable frames', 'public');
    const priv = await mk('Private searchable frames', 'private');
    const nohead = await mk('No timeline head', 'public');
    const active = await mk('Active searchable frames', 'public');
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, priv.objId]);

    const store = createStore();
    await store.upsertMarker(pub.objId, 'robot_chapter', { at_ms: 2000, kind: 'chapter' }, 'test');
    await store.upsertMarker(pub.objId, 'robot_highlight', { at_ms: 5000, kind: 'highlight' }, 'test');
    await store.upsertMarker(pub.objId, 'music_intro', { at_ms: 1000, kind: 'chapter' }, 'test');
    await store.upsertMarker(pub.objId, 'robot_late', { at_ms: 20000, kind: 'highlight' }, 'test');
    await store.upsertMarker(priv.objId, 'private_robot', { at_ms: 2000, kind: 'chapter' }, 'test');
    await db.run("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'frame-search-active', 'open')", [active.objId]);

    const app = require('express')();
    app.use(require('express').json({ limit: '64kb' }));
    app.use(createRoutes());
    const liveHandler = (req, res) => res.status(202).set('X-Live-Handler', '1').json({ deferred: req.path });
    app.use('/v1/frames', liveHandler);
    app.use('/api/v1/frames', liveHandler);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = async (id, body, headers = {}) => {
        const res = await fetch(`${base}/v1/frames/${id}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
        });
        const buf = Buffer.from(await res.arrayBuffer());
        let parsed = null; try { parsed = JSON.parse(buf.toString('utf8')); } catch { /* bytes */ }
        return { status: res.status, headers: res.headers, body: parsed, buf, text: buf.toString('utf8') };
    };
    const get = async (leaf, headers = {}) => {
        const res = await fetch(base + leaf, { headers });
        const buf = Buffer.from(await res.arrayBuffer());
        return { status: res.status, headers: res.headers, buf };
    };
    const valid = (body) => {
        const v = contracts.validate('media.frames-search-result@1', body);
        assert.strictEqual(v.valid, true, JSON.stringify(v.errors || v));
    };

    try {
        // A public search returns the marker index model/revision/coverage and valid frames with working asset URLs.
        let r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        valid(r.body);
        assert.deepStrictEqual([r.body.object_id, r.body.from_ms, r.body.to_ms], [pub.objId, 0, 9000]);
        assert.strictEqual(r.body.index_model, 'timeline-markers@1');
        assert.match(r.body.index_revision, /^tl_[0-9]+$/);
        assert.strictEqual(r.body.coverage, 'partial');
        assert.deepStrictEqual(r.body.matches.map((m) => [m.frame.at_ms, m.similarity]), [[2000, 1], [5000, 1]]);
        assert.strictEqual(r.body.next_cursor, null);
        for (const match of r.body.matches) {
            assert.deepStrictEqual([match.frame.source, match.frame.reasons], ['vod_rebuilt', ['rebuilt']]);
            const asset = await get(match.frame.url);
            assert.strictEqual(asset.status, 200, `frame URL ${match.frame.url} works through the real asset route`);
            assert.match(asset.headers.get('content-type') || '', /^image\/webp/);
        }
        const rev1 = r.body.index_revision;

        // Kind matching and chronological ordering within a similarity score.
        r = await post(pub.objId, { query: 'chapter', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [1000, 2000]);
        r = await post(pub.objId, { query: 'music', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [1000]);

        // The search window is half-open [from_ms, to_ms): boundary markers are excluded.
        r = await post(pub.objId, { query: 'robot', from_ms: 3000, to_ms: 5000 });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.deepStrictEqual(r.body.matches, []);
        assert.strictEqual(r.body.next_cursor, null);

        // A marker matched by the index whose elapsed time has no decodable frame is skipped, not a failed page.
        r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 30000 });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [2000, 5000]);

        // Pagination: limit=1 returns one match and an access-bound cursor; changing query or tampering is rejected.
        r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 9000, limit: 1 });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.strictEqual(r.body.matches.length, 1);
        assert.strictEqual(r.body.matches[0].frame.at_ms, 2000);
        assert.match(r.body.next_cursor, /^fs1\.[0-9a-z]+\.[a-f0-9]{16}$/);
        const cursor = r.body.next_cursor;
        r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 9000, limit: 1, cursor });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.strictEqual(r.body.matches.length, 1);
        assert.strictEqual(r.body.matches[0].frame.at_ms, 5000);
        assert.strictEqual(r.body.next_cursor, null);
        for (const badCursor of [cursor.slice(0, -1) + (cursor.endsWith('0') ? '1' : '0'), 'short', 'x'.repeat(513)]) {
            r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 9000, cursor: badCursor });
            assert.strictEqual(r.status, 400, `bad cursor: ${badCursor}`);
            assert.strictEqual(r.body.code, 'frames.invalid_request');
        }
        r = await post(pub.objId, { query: 'chapter', from_ms: 0, to_ms: 9000, cursor });
        assert.strictEqual(r.status, 400, 'a cursor bound to one query cannot be reused for another');
        assert.strictEqual(r.body.code, 'frames.invalid_request');
        r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 8000, cursor });
        assert.strictEqual(r.status, 400, 'a cursor bound to one window cannot be reused for another');

        // Request validation: shape, bounds, limit, query length and unexpected fields all answer 400.
        const noBody = await fetch(`${base}/v1/frames/${pub.objId}/search`, { method: 'POST' });
        assert.strictEqual(noBody.status, 400, 'a missing body is refused');
        assert.strictEqual((await noBody.json()).code, 'frames.invalid_request');
        for (const body of [
            [],
            {},
            { query: 'robot', from_ms: 0 },
            { query: 'robot', from_ms: 10, to_ms: 10 },
            { query: 'robot', from_ms: -1, to_ms: 10 },
            { query: 'robot', from_ms: 0, to_ms: 24 * 3600 * 1000 + 1 },
            { query: '', from_ms: 0, to_ms: 10 },
            { query: 'x'.repeat(401), from_ms: 0, to_ms: 10 },
            { query: 42, from_ms: 0, to_ms: 10 },
            { query: 'robot', from_ms: 0, to_ms: 10, limit: 0 },
            { query: 'robot', from_ms: 0, to_ms: 10, limit: 31 },
            { query: 'robot', from_ms: 0, to_ms: 10, limit: 1.5 },
            { query: 'robot', from_ms: 0, to_ms: 10, extra: true },
        ]) {
            r = await post(pub.objId, body);
            assert.strictEqual(r.status, 400, `bad body ${JSON.stringify(body)}: ${r.status} ${r.text.slice(0, 120)}`);
            assert.strictEqual(r.body.code, 'frames.invalid_request');
        }
        // Unicode query length is code points, matching the SDK validation.
        r = await post(pub.objId, { query: '\u{1F916}'.repeat(201), from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200, '201 emoji is 402 UTF-16 units but 201 code points');
        valid(r.body);

        // Private objects look missing anonymously and are searchable by their verified owner.
        r = await post(priv.objId, { query: 'robot', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.code, 'resource.not_found');
        r = await post(priv.objId, { query: 'robot', from_ms: 0, to_ms: 9000 }, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [2000]);
        const privateAsset = r.body.matches[0].frame.url;
        assert.strictEqual((await get(privateAsset)).status, 404, 'a private frame asset still needs access on every read');
        assert.strictEqual((await get(privateAsset, { Authorization: 'Bearer ' + ownerToken })).status, 200);

        // An object without a timeline head has no marker index yet (coverage none is not proof of no frame).
        r = await post(nohead.objId, { query: 'robot', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.deepStrictEqual({ coverage: r.body.coverage, matches: r.body.matches, next: r.body.next_cursor },
            { coverage: 'none', matches: [], next: null });
        assert.strictEqual(r.body.index_revision, 'tl_0');

        // A marker write bumps the timeline revision, so a later search reports a fresher index revision and marker.
        await store.upsertMarker(pub.objId, 'robot_new', { at_ms: 3000, kind: 'highlight' }, 'test');
        r = await post(pub.objId, { query: 'robot', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.notStrictEqual(r.body.index_revision, rev1, 'a marker write changes the index revision');
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [2000, 3000, 5000]);
        assert.ok(r.body.matches.every((m) => m.similarity === 1));

        // Active recordings stay with the live timeline handler after authorization (never a cold marker result).
        r = await post(active.objId, { query: 'robot', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 202);
        assert.strictEqual(r.headers.get('x-live-handler'), '1');
        assert.deepStrictEqual(r.body, { deferred: `/${active.objId}/search` });
        const activePrivate = await mk('Active private search', 'private');
        await db.run("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'frame-search-active-private', 'open')", [activePrivate.objId]);
        r = await post(activePrivate.objId, { query: 'robot', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 404, 'authorization runs before active-state disclosure');
        assert.strictEqual(r.body.code, 'resource.not_found');

        // The /api/v1 prefix serves the same contract route.
        const api = await fetch(`${base}/api/v1/frames/${pub.objId}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: 'robot', from_ms: 0, to_ms: 9000 }),
        });
        assert.strictEqual(api.status, 200);
        valid(await api.json());

        console.log('frame-search: marker index, contract, frames, paging/cursors, validation, access and active deferral ok');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((err) => { console.error(err); process.exit(1); });
