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
    const { createFrameService } = require('../server/frames/service');
    const realDerive = require('../server/jobs/derive');
    const { createStore } = require('../server/timelines/store');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP1';
    const MOD = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP2';
    const now = Math.floor(Date.now() / 1000);
    const tokenFor = (subject, extra = {}) => jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: subject, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600, ...extra }, keys.privateKey, { algorithm: 'RS256' });
    const ownerToken = tokenFor(OWNER);
    const otherToken = tokenFor(OTHER);
    const modToken = tokenFor(MOD, { role: 'mod' });
    const delegatedFor = (subject) => jwt.sign({
        iss: 'https://openvibe.network', sub: subject, subject_id: subject, typ: 'delegated', svc: ['media'],
        act: { sub: 'svc:test' }, scope: 'read', role: 'user', aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600,
    }, keys.privateKey, { algorithm: 'RS256' });
    const delegatedOwnerToken = delegatedFor(OWNER);
    const delegatedOtherToken = delegatedFor(OTHER);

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
    const stale = await mk('Stale cursor frames', 'public');
    const crowded = await mk('Crowded frames', 'public');
    const slow = await mk('Slow search frames', 'public');
    const pinned = await mk('Pinned search frames', 'public');
    const bounded = await mk('Bounded marker load frames', 'public');
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, priv.objId]);

    const store = createStore();
    await store.upsertMarker(pub.objId, 'robot_chapter', { at_ms: 2000, kind: 'chapter' }, 'test');
    await store.upsertMarker(pub.objId, 'robot_highlight', { at_ms: 5000, kind: 'highlight' }, 'test');
    await store.upsertMarker(pub.objId, 'music_intro', { at_ms: 1000, kind: 'chapter' }, 'test');
    await store.upsertMarker(pub.objId, 'robot_late', { at_ms: 20000, kind: 'highlight' }, 'test');
    await store.upsertMarker(priv.objId, 'private_robot', { at_ms: 2000, kind: 'chapter' }, 'test');
    await store.upsertMarker(stale.objId, 'stale_alpha', { at_ms: 1000, kind: 'chapter' }, 'test');
    await store.upsertMarker(stale.objId, 'stale_beta', { at_ms: 3000, kind: 'chapter' }, 'test');
    await store.upsertMarker(crowded.objId, 'anchor_marker', { at_ms: 1000, kind: 'chapter' }, 'test');
    for (let i = 0; i < 70; i++) {
        await db.run('INSERT INTO media_timeline_markers (object_id, marker_id, at_ms, kind, updated_by) VALUES (?, ?, ?, ?, ?)',
            [crowded.objId, `ghost_${String(i).padStart(2, '0')}`, 20000 + i * 10, 'highlight', 'test']);
    }
    await store.upsertMarker(slow.objId, 'slow_robot', { at_ms: 2000, kind: 'chapter' }, 'test');
    await store.upsertMarker(pinned.objId, 'pin_robot_a', { at_ms: 2000, kind: 'chapter' }, 'test');
    await store.upsertMarker(pinned.objId, 'pin_robot_b', { at_ms: 5000, kind: 'chapter' }, 'test');
    await store.upsertMarker(bounded.objId, 'bound_anchor', { at_ms: 1000, kind: 'chapter' }, 'test');
    for (let start = 0; start < 500; start += 100) {
        const rows = Array.from({ length: 100 }, (_, j) => {
            const i = start + j;
            return [bounded.objId, `bound_${String(i).padStart(3, '0')}`, 2000 + i * 10, 'highlight', 'test'];
        });
        const values = rows.flat();
        await db.run(`INSERT INTO media_timeline_markers (object_id, marker_id, at_ms, kind, updated_by) VALUES ${rows.map(() => '(?, ?, ?, ?, ?)').join(', ')}`, values);
    }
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
    const until = async (fn, ms = 5000) => {
        const end = Date.now() + ms;
        while (!fn()) {
            if (Date.now() > end) throw new Error('timed out waiting for condition');
            await new Promise((r) => setTimeout(r, 5));
        }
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
        r = await post(pub.objId, { query: 'ROBOT', from_ms: 0, to_ms: 9000 });
        assert.strictEqual(r.status, 200, 'case folding stays case-insensitive');
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [2000, 5000], 'uppercase query matches lower-case marker tokens');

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
        assert.match(r.body.next_cursor, /^fs2\.[0-9a-z]+\.[0-9]+\.[a-f0-9]{16}$/);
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

        // A marker write changes the revision: an older page cursor is rejected instead of repeating/shifting rows.
        r = await post(stale.objId, { query: 'stale', from_ms: 0, to_ms: 9000, limit: 1 });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [1000]);
        const staleCursor = r.body.next_cursor;
        assert.ok(staleCursor);
        await store.upsertMarker(stale.objId, 'stale_early', { at_ms: 500, kind: 'chapter' }, 'test');
        {
            const realAllStale = db.all;
            let staleMarkerQueries = 0;
            db.all = async function (sql, params) {
                if (/FROM media_timeline_markers/.test(String(sql))) staleMarkerQueries++;
                return await realAllStale.call(this, sql, params);
            };
            try {
                r = await post(stale.objId, { query: 'stale', from_ms: 0, to_ms: 9000, limit: 1, cursor: staleCursor });
            } finally { db.all = realAllStale; }
            assert.strictEqual(staleMarkerQueries, 0, 'the stale cursor is rejected against the locked revision before any marker query');
        }
        assert.strictEqual(r.status, 400, 'a cursor from an older index revision is rejected');
        assert.strictEqual(r.body.code, 'frames.invalid_request');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'anonymous stale-cursor 400 responses carry CORS');
        r = await post(stale.objId, { query: 'stale', from_ms: 0, to_ms: 9000, limit: 1 });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [500], 'a fresh search starts from the updated consistent snapshot');
        assert.ok(r.body.next_cursor);

        // Attempts as well as successful frames are bounded; skipped unavailable markers page on with a cursor.
        r = await post(crowded.objId, { query: 'ghost', from_ms: 0, to_ms: 30000, limit: 1 });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.deepStrictEqual(r.body.matches, []);
        assert.ok(r.body.next_cursor, 'the page stops after 60 attempts and returns a cursor for the remaining markers');
        const ghostCursor = r.body.next_cursor;
        r = await post(crowded.objId, { query: 'ghost', from_ms: 0, to_ms: 30000, limit: 1, cursor: ghostCursor });
        assert.strictEqual(r.status, 200);
        valid(r.body);
        assert.deepStrictEqual(r.body.matches, []);
        assert.strictEqual(r.body.next_cursor, null, 'the remaining 10 candidates finish the bounded walk');

        // Marker search is bounded: an index-ordered LIMIT reads at most 1,001 markers, with no OFFSET over the window.
        {
            const realAll = db.all;
            let markerQueries = 0, maxMarkerRows = 0, markerSql = '';
            db.all = async function (sql, params) {
                const rows = await realAll.call(this, sql, params);
                if (/FROM media_timeline_markers/.test(String(sql))) {
                    markerQueries++;
                    markerSql = String(sql);
                    maxMarkerRows = Math.max(maxMarkerRows, rows.length);
                }
                return rows;
            };
            try {
                r = await post(bounded.objId, { query: 'bound', from_ms: 0, to_ms: 9000, limit: 30 });
            } finally { db.all = realAll; }
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            valid(r.body);
            assert.strictEqual(r.body.matches.length, 30, 'a full page of bounded marker matches');
            assert.ok(r.body.next_cursor, 'the remaining marker matches page on');
            assert.ok(markerQueries >= 1, 'the marker query ran');
            assert.match(markerSql, /ORDER BY at_ms, marker_id LIMIT \?/, 'marker query is index-ordered and LIMIT-bounded');
            assert.ok(!/OFFSET/i.test(markerSql), 'no OFFSET over the full marker window');
            assert.ok(maxMarkerRows <= 1001, `one search page loaded at most 1,001 markers (${maxMarkerRows})`);
        }

        // A marker window above the cap fails closed after the bounded probe instead of scanning/sorting the window.
        {
            const capService = createFrameService({ searchMaxMarkers: 8 });
            const capApp = require('express')();
            capApp.use(require('express').json({ limit: '64kb' }));
            capApp.use(createRoutes({ service: capService }));
            const capServer = http.createServer(capApp);
            await new Promise((r2) => capServer.listen(0, '127.0.0.1', r2));
            const capBase = 'http://127.0.0.1:' + capServer.address().port;
            const realAllCap = db.all;
            let capMarkerRows = 0;
            db.all = async function (sql, params) {
                const rows = await realAllCap.call(this, sql, params);
                if (/FROM media_timeline_markers/.test(String(sql))) capMarkerRows = Math.max(capMarkerRows, rows.length);
                return rows;
            };
            try {
                const res = await fetch(`${capBase}/v1/frames/${bounded.objId}/search`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ query: 'bound', from_ms: 0, to_ms: 9000 }),
                });
                const body = await res.json();
                assert.strictEqual(res.status, 503, JSON.stringify(body));
                assert.strictEqual(body.code, 'frames.unavailable');
                assert.match(body.detail || body.error || '', /too many markers/);
                assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', 'anonymous over-cap 503 keeps CORS');
                assert.ok(capMarkerRows <= 9, `the over-cap probe stopped at cap + 1 rows (${capMarkerRows})`);
            } finally {
                db.all = realAllCap;
                await new Promise((r2) => capServer.close(r2));
            }
        }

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
        assert.strictEqual(r.headers.get('access-control-allow-origin'), null, 'a private denial does not gain anonymous CORS');
        for (const [who, token] of [['another person', otherToken], ['a mod', modToken]]) {
            r = await post(priv.objId, { query: 'robot', from_ms: 0, to_ms: 9000 }, { Authorization: 'Bearer ' + token });
            assert.strictEqual(r.status, 404, `${who} cannot search a private object`);
            assert.strictEqual(r.body.code, 'resource.not_found');
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${who} refusal is not given anonymous CORS`);
        }
        r = await post(priv.objId, { query: 'robot', from_ms: 0, to_ms: 9000 }, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [2000]);
        const privateAsset = r.body.matches[0].frame.url;
        assert.strictEqual((await get(privateAsset)).status, 404, 'a private frame asset still needs access on every read');
        assert.strictEqual((await get(privateAsset, { Authorization: 'Bearer ' + ownerToken })).status, 200);
        // A delegated owner token returns the same private matches and can fetch their returned asset URLs.
        r = await post(priv.objId, { query: 'robot', from_ms: 0, to_ms: 9000 }, { Authorization: 'Bearer ' + delegatedOwnerToken });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.deepStrictEqual(r.body.matches.map((m) => m.frame.at_ms), [2000]);
        const delegatedAsset = r.body.matches[0].frame.url;
        assert.strictEqual((await get(delegatedAsset, { Authorization: 'Bearer ' + delegatedOwnerToken })).status, 200,
            'the same delegated credential fetches the returned frame asset URL');
        r = await post(priv.objId, { query: 'robot', from_ms: 0, to_ms: 9000 }, { Authorization: 'Bearer ' + delegatedOtherToken });
        assert.strictEqual(r.status, 404, 'a delegated token for another person cannot search a private object');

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

        // Route-scoped browser preflight answers on both mounts without touching other frame routes.
        for (const p of [`/v1/frames/${pub.objId}/search`, `/api/v1/frames/${pub.objId}/search`]) {
            const pre = await fetch(base + p, {
                method: 'OPTIONS',
                headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
            });
            assert.strictEqual(pre.status, 204, `OPTIONS ${p}`);
            assert.strictEqual(pre.headers.get('allow'), 'OPTIONS, POST');
            assert.strictEqual(pre.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(pre.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
            assert.match(pre.headers.get('access-control-allow-headers') || '', /Authorization/i);
            assert.match(pre.headers.get('access-control-allow-headers') || '', /Content-Type/i);
            assert.strictEqual(pre.headers.get('cache-control'), 'private, no-store');
        }

        // The /api/v1 prefix serves the same contract route.
        const api = await fetch(`${base}/api/v1/frames/${pub.objId}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: 'robot', from_ms: 0, to_ms: 9000 }),
        });
        assert.strictEqual(api.status, 200);
        valid(await api.json());

        // Elapsed search work is bounded even when a frame rebuild stalls (returns 503 within the deadline).
        {
            const slowDerive = {
                ...realDerive,
                probeStreams: async (...args) => { await new Promise((r) => setTimeout(r, 300)); return await realDerive.probeStreams(...args); },
            };
            const slowService = createFrameService({ deriveJobs: slowDerive, searchBudgetMs: 50 });
            const slowApp = require('express')();
            slowApp.use(require('express').json({ limit: '64kb' }));
            slowApp.use(createRoutes({ service: slowService }));
            const slowServer = http.createServer(slowApp);
            await new Promise((r) => slowServer.listen(0, '127.0.0.1', r));
            const slowBase = 'http://127.0.0.1:' + slowServer.address().port;
            const started = Date.now();
            try {
                const res = await fetch(`${slowBase}/v1/frames/${slow.objId}/search`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ query: 'robot', from_ms: 0, to_ms: 9000 }),
                });
                const body = await res.json();
                const elapsed = Date.now() - started;
                assert.strictEqual(res.status, 503, `a stalled rebuild is bounded: ${res.status} ${JSON.stringify(body)}`);
                assert.strictEqual(body.code, 'frames.unavailable');
                assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', 'anonymous retryable 503 responses carry CORS');
                assert.ok(elapsed < 250, `the search deadline returned in ${elapsed} ms, not after the 300 ms probe`);
            } finally {
                await new Promise((r) => slowServer.close(r));
                await new Promise((r) => setTimeout(r, 350));
            }
        }

        // Emitted frames share one source generation and stay pinned against disk pruning until the response ends.
        {
            const pinService = createFrameService({ maxDiskBytes: 1, maxDiskEntries: 1, config: { ...require('../server/config'), objects: { path: dir('objects-pin') } } });
            const pinApp = require('express')();
            pinApp.use(require('express').json({ limit: '64kb' }));
            pinApp.use(createRoutes({ service: pinService }));
            const pinServer = http.createServer(pinApp);
            await new Promise((r) => pinServer.listen(0, '127.0.0.1', r));
            const pinBase = 'http://127.0.0.1:' + pinServer.address().port;
            try {
                const res = await fetch(`${pinBase}/v1/frames/${pinned.objId}/search`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ query: 'pin', from_ms: 0, to_ms: 9000 }),
                });
                const body = await res.json();
                assert.strictEqual(res.status, 200, JSON.stringify(body));
                valid(body);
                assert.deepStrictEqual(body.matches.map((m) => m.frame.at_ms), [2000, 5000]);
                const generations = body.matches.map((m) => (m.frame.url.match(/\/assets\/(f[a-f0-9]{12})-[a-f0-9]{32}\.webp$/) || [])[1]);
                assert.ok(generations.every(Boolean) && generations[0] === generations[1], 'every frame URL comes from the same source generation');
                for (const match of body.matches) {
                    const asset = await fetch(pinBase + match.frame.url);
                    assert.strictEqual(asset.status, 200, `pinned frame asset ${match.frame.url} survived the tiny disk cap`);
                }
            } finally {
                await new Promise((r) => pinServer.close(r));
            }
        }

        // A timed-out search's queued rebuild is cancelled and never starts later when workers free up.
        {
            const mkFileVod = async (title, name) => {
                const file = path.join(process.env.VOD_PATH, name);
                fs.copyFileSync(video, file);
                const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: file, file_size: fs.statSync(file).size, duration_seconds: 9, visibility: 'public' });
                const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
                return obj.id;
            };
            const workerA = await mkFileVod('Worker A', 'worker-a.mp4');
            const workerB = await mkFileVod('Worker B', 'worker-b.mp4');
            const workerSearch = await mkFileVod('Worker search', 'worker-search.mp4');
            await store.upsertMarker(workerSearch, 'worker_robot', { at_ms: 2000, kind: 'chapter' }, 'test');
            const releases = [];
            let searchFfmpegStarts = 0;
            const wrapped = {
                ...realDerive,
                ffmpeg: async (args, opts) => {
                    const text = args.join(' ');
                    if (text.includes('worker-a.mp4') || text.includes('worker-b.mp4')) {
                        await new Promise((resolve) => releases.push(resolve));
                    }
                    if (text.includes('worker-search.mp4')) searchFfmpegStarts++;
                    return await realDerive.ffmpeg(args, opts);
                },
            };
            const service = createFrameService({ deriveJobs: wrapped, searchBudgetMs: 60 });
            const principal = { type: 'anonymous' };
            const pending = [
                service.frameAt(workerA, 1000, principal).catch((e) => e),
                service.frameAt(workerB, 1000, principal).catch((e) => e),
            ];
            await until(() => releases.length === 2);
            let err = null;
            try { await service.frameSearch(workerSearch, { query: 'worker', from_ms: 0, to_ms: 9000 }, principal); }
            catch (e) { err = e; }
            assert.ok(err && err.status === 503 && err.code === 'frames.unavailable', 'the queued search rebuild times out at its own deadline');
            for (const release of releases) release();
            await Promise.all(pending);
            await new Promise((r) => setTimeout(r, 120));
            assert.strictEqual(searchFfmpegStarts, 0, 'a timed-out search frame job was removed from the queue before it could start');
        }

        console.log('frame-search: marker index, contract, frames, generation-proof/pins, paging/cursors, revision/attempt/budget bounds, validation, preflight, access and active deferral ok');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((err) => { console.error(err); process.exit(1); });
