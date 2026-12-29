'use strict';
/**
 * The real numbers (the creator's own view counts: people, watched, engaged, completed, watch time, the per-site
 * split) are the creator's, an admin's and a first-party service's — one rule, in server/views/real.js. The VOD and
 * clip APIs published them to whoever asked with ?real=1: a tenant app key, or a person acting for one of the app's
 * users (X-OV-User-Id), read another creator's numbers for every item in a list. This test holds the tenant routes
 * to the one rule, and holds the public counts in place.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-real-gate-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    // The in-place virtual trim (a clip with no file of its own, narrowed over the window its source plays) is only
    // reachable with the timeline on, so the HLS tier is on for this run.
    process.env.MEDIA_HLS_ENABLED = '1';
    // The embedded database is this run's own: the rows below are the run's, not a leftover.
    process.env.MEDIA_PGLITE_DIR = path.join(tmp, 'pglite');
    delete process.env.EVENTS_URL;

    const db = require('../server/db/database');
    await db.initDb();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const raw = db.getDb();
    const vodFile = path.join(process.env.VOD_PATH, 'vod-1.webm');
    fs.writeFileSync(vodFile, Buffer.alloc(64, 1));
    const clipFile = path.join(process.env.CLIPS_PATH, 'clip-10.webm');
    fs.writeFileSync(clipFile, Buffer.alloc(32, 2));
    await raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds, unique_views) OVERRIDING SYSTEM VALUE
                       VALUES (1, 'live', 5, 'Public', ?, 1, 'public', 600, 5) RETURNING id`).run(vodFile);
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status, start_time, end_time, duration_seconds, unique_views) OVERRIDING SYSTEM VALUE
                       VALUES (10, 'live', 1, 5, 'Public clip', ?, 1, 'public', 'ready', 0, 30, 30, 7) RETURNING id`).run(clipFile);
    // A recording over the VOD: the two aliases read it, and its counts are the VOD's.
    const model = require('../server/objects/model');
    const objectId = await model.createObject({ kind: 'vod', app_id: 'live', owner_user_id: 5, visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 64, metadata: {} });
    await raw.prepare("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'rec-1', 'open')").run(objectId);
    await raw.prepare("INSERT INTO media_recording_parts (recording_object_id, vod_id, seq) VALUES (?, 1, 1)").run(objectId);
    // The source's own timeline: a virtual clip (no file of its own) is trimmed in place over the window its source
    // plays, and the segments under that window are the source's rows.
    await raw.prepare('UPDATE vods SET object_id = ? WHERE id = 1').run(objectId);
    const timeline = require('../server/objects/timeline');
    const seg = (seq, start, end, len = 1000) => ({ seq, name: timeline.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq ? start : null,
        key: `${objectId}/source/${timeline.segmentName(seq)}`, local_path: null, durable_provider: null, packed_object_id: null, byte_offset: null,
        byte_length: len, sha256: 'a'.repeat(64), durability: 'local' });
    await timeline.replace(objectId, 'source', [seg(0, 0, 0, 500), seg(1, 0, 3000, 30000), seg(2, 3000, 4500)]);
    // A recording with two parts: its joined timeline is ready, so a clip over it is made in the recording's own
    // time and the answer names the recording it is over. Each part is a VOD with an object and a source timeline.
    const partSegment = (objId, seq, start, end, len = 1000) => ({ seq, name: timeline.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq ? start : null,
        key: `${objId}/source/${timeline.segmentName(seq)}`, local_path: null, durable_provider: null, packed_object_id: null, byte_offset: null,
        byte_length: len, sha256: 'c'.repeat(64), durability: 'local' });
    await raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds, unique_views) OVERRIDING SYSTEM VALUE
                       VALUES (30, 'live', 5, 'Part one', NULL, 1, 'public', 5, 4) RETURNING id`).run();
    await raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds, unique_views) OVERRIDING SYSTEM VALUE
                       VALUES (31, 'live', 5, 'Part two', NULL, 1, 'public', 5, 3) RETURNING id`).run();
    const partOne = await model.createObject({ kind: 'vod', app_id: 'live', owner_user_id: 5, visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 64, metadata: {} });
    const partTwo = await model.createObject({ kind: 'vod', app_id: 'live', owner_user_id: 5, visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 64, metadata: {} });
    await raw.prepare('UPDATE vods SET object_id = ? WHERE id = ?').run(partOne, 30);
    await raw.prepare('UPDATE vods SET object_id = ? WHERE id = ?').run(partTwo, 31);
    await timeline.replace(partOne, 'source', [partSegment(partOne, 0, 0, 0, 500), partSegment(partOne, 1, 0, 5000)]);
    await timeline.replace(partTwo, 'source', [partSegment(partTwo, 0, 0, 0, 500), partSegment(partTwo, 1, 0, 5000)]);
    // The recording itself is an asset: that is what the joined timeline is cut from.
    const joinedObject = await model.createObject({ kind: 'asset', app_id: 'live', owner_user_id: 5, visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 64, metadata: { recording: true } });
    await raw.prepare("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'rec-2', 'open')").run(joinedObject);
    await raw.prepare("INSERT INTO media_recording_parts (recording_object_id, vod_id, seq) VALUES (?, 30, 1)").run(joinedObject);
    await raw.prepare("INSERT INTO media_recording_parts (recording_object_id, vod_id, seq) VALUES (?, 31, 2)").run(joinedObject);
    // A virtual clip over that VOD: no file of its own, playing 3-5 s of the source.
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, storage_provider, start_time, end_time,
                       duration_seconds, is_public, visibility, status, unique_views) OVERRIDING SYSTEM VALUE
                       VALUES (11, 'live', 1, 5, 'A virtual clip', NULL, 'timeline', 3, 5, 2, 1, 'public', 'ready', 9) RETURNING id`).run();

    // The view store's numbers, with the item's creator: these are the creator's numbers.
    const views = require('../server/views/unified');
    const CREATOR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const record = async (kind, id) => await views.record([{ ref: { service: 'media', kind, id: String(id), site: 'live', creator: CREATOR }, how: 'watch', seconds: 30, session: 'session-' + kind + '-0001' }],
        { req: { ip: '203.0.113.7', get: () => 'Mozilla/5.0 Test' } });
    await record('vod', 1);
    await record('clip', 10);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/api/v1/:app/recordings', require('../server/vod/recordings').router);
    app.use('/api/v1/:app/views', require('../server/views/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/live`;

    const get = async (p, headers = {}) => {
        const res = await fetch(base + p, { headers });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, text, json, headers: res.headers };
    };
    const post = async (p, headers = {}, body = {}) => {
        const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, text, json, headers: res.headers };
    };
    const put = async (p, headers = {}, body = {}) => {
        const res = await fetch(base + p, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, text, json, headers: res.headers };
    };
    // A multipart write (the direct clip upload): the body is the form, not JSON.
    const postForm = async (p, headers = {}, form) => {
        const res = await fetch(base + p, { method: 'POST', headers, body: form });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, text, json, headers: res.headers };
    };
    const appKey = { authorization: 'Bearer live-key' };
    const asUser = (id) => ({ ...appKey, 'x-ov-user-id': String(id) });
    // A first-party service's token: the one tenant caller that may read a creator's real numbers.
    const crypto = require('crypto');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    require('../server/auth')._setNetworkPublicKeyForTests(keys.publicKey);
    const { serviceAuth } = require('openvibe-contracts');
    const now = Math.floor(Date.now() / 1000);
    const svcToken = () => serviceAuth.signServiceToken({
        iss: 'https://openvibe.network', sub: 'svc:live', actor_type: 'service', aud: ['openvibe.media'],
        cap: ['media.object.read', 'media.object.list', 'media.object.upload'], ns: ['live'],
        iat: now, exp: now + 300, jti: 'tok_' + crypto.randomBytes(6).toString('hex'),
    }, keys.privateKey);

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); process.stdout.write('  ok - ' + name + '\n'); }
        catch (e) { failures++; process.stdout.write('  FAIL - ' + name + ': ' + e.message + '\n'); }
    };

    await check('the VOD read publishes the public counts and not the creator\'s real ones', async () => {
        const r = await get('/vods/1?real=1', appKey);
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(r.json.counts, 'the counts are there');
        assert.strictEqual(r.json.counts.views, 1, 'the public count is published');
        assert.strictEqual(r.json.counts.real, undefined, 'the creator\'s real numbers are not published');
    });

    await check('a person acting for an app user reads no real numbers either', async () => {
        const r = await get('/vods/1?real=1', asUser(5));
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.strictEqual(r.json.counts.views, 1, 'the public count is published');
        assert.strictEqual(r.json.counts.real, undefined, 'the creator\'s real numbers are not published');
    });

    await check('the VOD list publishes no real numbers for any item', async () => {
        const r = await get('/vods?real=1', appKey);
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(Array.isArray(r.json.vods) && r.json.vods.length, 'the list has items');
        for (const v of r.json.vods) {
            assert.ok(v.counts, 'the counts are there');
            assert.strictEqual(v.counts.real, undefined, 'the creator\'s real numbers are not published');
        }
    });

    await check('the clip read publishes the public counts and not the creator\'s real ones', async () => {
        const r = await get('/clips/10?real=1', appKey);
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(r.json.counts, 'the counts are there');
        assert.strictEqual(r.json.counts.views, 1, 'the public count is published');
        assert.strictEqual(r.json.counts.real, undefined, 'the creator\'s real numbers are not published');
    });

    await check('the clip list publishes no real numbers for any item', async () => {
        const r = await get('/clips?real=1', appKey);
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(Array.isArray(r.json.clips), 'the list has items');
        for (const c of r.json.clips) {
            assert.ok(c.counts, 'the counts are there');
            assert.strictEqual(c.counts.real, undefined, 'the creator\'s real numbers are not published');
        }
    });

    await check('one rule: a first-party service reads them, an app key and a person do not', async () => {
        const { tenantRealFor, realReader } = require('../server/views/real');
        const ref = { service: 'media', kind: 'vod', id: '1' };
        const service = tenantRealFor({ query: { real: '1' }, principal: { sub: 'svc:live' } });
        assert.strictEqual(service(CREATOR, ref), true, 'a first-party service reads them');
        const tenantKey = tenantRealFor({ query: { real: '1' } });
        assert.strictEqual(tenantKey(CREATOR, ref), false, 'a tenant app key reads none');
        const person = tenantRealFor({ query: { real: '1' }, authType: 'user', principal: { sub: 'svc:live' } });
        assert.strictEqual(person(CREATOR, ref), false, 'a person acting for a user reads none');
        const notAsked = tenantRealFor({ query: {}, principal: { sub: 'svc:live' } });
        assert.strictEqual(notAsked(CREATOR, ref), false, 'without ?real=1 the real numbers are not asked for');
        // The views API's own rule is this one.
        const creator = realReader({ subject: CREATOR });
        assert.strictEqual(creator(CREATOR, ref), true, 'the creator reads their own');
        assert.strictEqual(creator('usr_someone_else', ref), false, 'another person reads none');
        assert.strictEqual(realReader({ admin: true })('usr_someone_else', ref), true, 'an admin reads them');
        assert.strictEqual(realReader({ subject: CREATOR })(CREATOR, { service: 'wiki', kind: 'page', id: 'w' }), false, 'a Wiki item is not the creator\'s');
        assert.strictEqual(realReader({ service: true, claims: { sub: 'svc:wiki' } })(CREATOR, { service: 'wiki', kind: 'page', id: 'w' }), true, 'the Wiki service reads a Wiki item');
    });

    await check('the distinct-visitor count is the creator\'s number: only a first-party service reads it', async () => {
        const detail = await get('/vods/1?real=1', appKey);
        assert.strictEqual(detail.status, 200, detail.text.slice(0, 200));
        assert.strictEqual(detail.json.unique_views, undefined, 'the VOD read publishes no distinct-visitor count');
        assert.strictEqual(detail.json.counts.views, 1, 'the public count is published');
        assert.ok(!/no-store/.test(detail.headers.get('cache-control') || ''), 'and the answer may be cached');
        const list = await get('/vods?real=1', appKey);
        for (const v of list.json.vods) assert.strictEqual(v.unique_views, undefined, 'the VOD list publishes no distinct-visitor count');
        const clip = await get('/clips/10?real=1', appKey);
        assert.strictEqual(clip.json.unique_views, undefined, 'the clip read publishes no distinct-visitor count');
        const clips = await get('/clips?real=1', appKey);
        for (const c of clips.json.clips) assert.strictEqual(c.unique_views, undefined, 'the clip list publishes no distinct-visitor count');
        const legacy = await get('/views?type=vod&ids=1', appKey);
        assert.strictEqual(legacy.json.counts['1'].view_count, 0, 'the legacy read keeps the public count');
        assert.strictEqual(legacy.json.counts['1'].unique_views, undefined, 'and drops the distinct-visitor count');
        const written = await post('/views', appKey, { type: 'vod', id: 1 });
        assert.strictEqual(written.status, 200, written.text.slice(0, 200));
        assert.strictEqual(written.json.unique_views, undefined, 'the write response publishes no distinct-visitor count');
    });

    await check('a person acting for an app user reads no distinct-visitor count either', async () => {
        const r = await get('/vods/1?real=1', asUser(5));
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.strictEqual(r.json.unique_views, undefined, 'the distinct-visitor count is not published');
        assert.ok(Number(r.json.counts.views) >= 1, 'the public count is published');
    });

    await check('a first-party service reads the real numbers, and that answer is never cached', async () => {
        const r = await get('/vods/1?real=1', { authorization: 'Bearer ' + svcToken() });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(r.json.counts.real, 'the real numbers are there');
        assert.ok(r.json.unique_views !== undefined, 'the distinct-visitor count comes with them');
        assert.match(r.headers.get('cache-control') || '', /private/, 'the answer is private');
        assert.match(r.headers.get('cache-control') || '', /no-store/, 'and is not stored');
    });

    await check('the default query reads no real numbers, not even from a first-party service', async () => {
        const r = await get('/vods/1', { authorization: 'Bearer ' + svcToken() });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.strictEqual(r.json.counts.real, undefined, 'the real numbers are not published without ?real=1');
        assert.strictEqual(r.json.unique_views, undefined, 'and neither is the distinct-visitor count');
        assert.ok(!/no-store/.test(r.headers.get('cache-control') || ''), 'and the answer may be cached');
    });

    await check('both recording aliases answer, and neither hides a real number behind a cache', async () => {
        const byKey = await get('/recordings/rec-1?real=1', appKey);
        assert.strictEqual(byKey.status, 200, byKey.text.slice(0, 200));
        assert.strictEqual(byKey.json.counts.real, undefined, 'no real numbers for an app key');
        const byObject = await get('/recordings/object/' + objectId + '?real=1', appKey);
        assert.strictEqual(byObject.status, 200, byObject.text.slice(0, 200));
        assert.strictEqual(byObject.json.counts.real, undefined, 'no real numbers for an app key');
        const service = await get('/recordings/rec-1?real=1', { authorization: 'Bearer ' + svcToken() });
        assert.strictEqual(service.status, 200, service.text.slice(0, 200));
        assert.ok(service.json.counts && service.json.counts.real, 'a first-party service reads them');
        assert.match(service.headers.get('cache-control') || '', /no-store/, 'and that answer is never cached');
    });

    // ── Every read path, both methods, every caller ──
    // The rule is one: the creator's numbers (the real counts and the distinct-visitor count) go to a first-party
    // service that asked for them, and to nobody else. A HEAD answer carries the headers a GET does, and a shared
    // cache reads those headers, so an answer that carries a creator's number has to say so on HEAD as well.
    const READ_PATHS = [
        ['the VOD read', '/vods/1', true],
        ['the VOD list', '/vods', true],
        ['the clip read', '/clips/10', true],
        ['the clip list', '/clips', true],
        ['the recording by key', '/recordings/rec-1', false],
        ['the recording by object', '/recordings/object/' + objectId, false],
    ];
    // Four callers, and only one of them is a first-party service: a service token on its own. A service token
    // that also names the viewer it acts for is a delegated service - it acts for somebody, so it reads no
    // creator's numbers, exactly like a person acting for an app user. The third field says who may read them.
    const CALLERS = [
        ['a first-party service', () => ({ authorization: 'Bearer ' + svcToken() }), true],
        ['a delegated service (acting for a viewer)', () => ({ authorization: 'Bearer ' + svcToken(), 'x-ov-user-id': '5' }), false],
        ['a person acting for an app user', () => asUser(5), false],
        ['the app key', () => appKey, false],
    ];
    const itemsOf = (json, path) => (path === '/vods' ? json.vods || [] : path === '/clips' ? json.clips || [] : [json]);
    for (const [pathName, path, carriesDistinct] of READ_PATHS) {
        for (const [callerName, headers, privileged] of CALLERS) {
            for (const asked of [true, false]) {
                const url = asked ? path + '?real=1' : path;
                const mayRead = asked && privileged;
                for (const method of ['GET', 'HEAD']) {
                    await check(`${method} ${pathName} for ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                        const res = await fetch(base + url, { method, headers: headers() });
                        const text = await res.text();
                        assert.strictEqual(res.status, 200, text.slice(0, 200));
                        const cacheControl = res.headers.get('cache-control') || '';
                        if (mayRead) {
                            assert.match(cacheControl, /private/, 'the answer is private');
                            assert.match(cacheControl, /no-store/, 'and is not stored');
                        } else {
                            assert.ok(!/no-store/.test(cacheControl), 'the answer may be cached');
                        }
                        if (method === 'HEAD') return;
                        for (const item of itemsOf(JSON.parse(text), path)) {
                            assert.ok(item.counts, 'the public counts are there');
                            assert.strictEqual(typeof item.counts.views, 'number', 'the public count is a number');
                            if (mayRead) {
                                assert.ok(item.counts.real, 'the creator\'s real numbers are there');
                                if (carriesDistinct) assert.ok(item.unique_views !== undefined, 'the distinct-visitor count comes with them');
                            } else {
                                assert.strictEqual(item.counts.real, undefined, 'the creator\'s real numbers are not published');
                                if (carriesDistinct) assert.strictEqual(item.unique_views, undefined, 'the distinct-visitor count is not published');
                            }
                        }
                    });
                }
            }
        }
    }

    // ── The two trim answers ──
    // The whole clip (nothing changes) and the in-place virtual trim (the window it plays over the source). Both
    // answer the clip, so both carry the distinct-visitor count, and both are answers that must not be cached.
    const TRIMS = [
        ['the whole clip (no change)', '/clips/10/trim', { start_s: 0, end_s: 30 }, null],
        ['the in-place virtual trim', '/clips/11/trim', { start_s: 0, end_s: 1 }, "UPDATE clips SET start_time = 3, end_time = 5, duration_seconds = 2 WHERE id = 11"],
        ['the re-cut answer', '/clips/11/recut', {}, "UPDATE clips SET start_time = 3, end_time = 5, duration_seconds = 2 WHERE id = 11"],
    ];
    for (const [trimName, trimPath, body, reset] of TRIMS) {
        for (const [callerName, headers, privileged] of CALLERS) {
            for (const asked of [true, false]) {
                const url = asked ? trimPath + '?real=1' : trimPath;
                const mayRead = asked && privileged;
                await check(`the trim answer for ${trimName} for ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                    // The virtual trim narrows the clip's own window, so every case starts from the same fixture.
                    if (reset) await raw.prepare(reset).run();
                    const r = await post(url, headers(), body);
                    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
                    const cacheControl = r.headers.get('cache-control') || '';
                    if (mayRead) {
                        assert.ok(r.json.unique_views !== undefined, 'the distinct-visitor count is there');
                        assert.match(cacheControl, /private/, 'the answer is private');
                        assert.match(cacheControl, /no-store/, 'and is not stored');
                    } else {
                        assert.strictEqual(r.json.unique_views, undefined, 'the distinct-visitor count is not published');
                    }
                });
            }
        }
    }


    // ── The update answers that carry a creator's number ──
    // An update answers the item, and the item carries the creator's numbers to a caller that may read them: such an
    // answer is marked private and never stored, so no shared cache keeps a part of it.
    const WRITES = [
        ['the VOD update', '/vods/1', { title: 'Public' }, (json) => [json.vod]],
        ['the clip update', '/clips/10', { title: 'Public clip' }, (json) => [json.clip]],
    ];
    for (const [writeName, writePath, body, items] of WRITES) {
        for (const [callerName, headers, privileged] of CALLERS) {
            for (const asked of [true, false]) {
                const url = asked ? writePath + '?real=1' : writePath;
                const mayRead = asked && privileged;
                await check(`the answer of ${writeName} for ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                    const r = await put(url, headers(), body);
                    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
                    const cacheControl = r.headers.get('cache-control') || '';
                    if (mayRead) {
                        assert.match(cacheControl, /private/, 'the answer is private');
                        assert.match(cacheControl, /no-store/, 'and is not stored');
                    }
                    for (const item of items(r.json)) {
                        assert.ok(item.counts, 'the public counts are there');
                        if (mayRead) {
                            assert.ok(item.counts.real, 'the creator\'s real numbers are there');
                            assert.ok(item.unique_views !== undefined, 'the distinct-visitor count comes with them');
                        } else {
                            assert.strictEqual(item.counts.real, undefined, 'the creator\'s real numbers are not published');
                            assert.strictEqual(item.unique_views, undefined, 'the distinct-visitor count is not published');
                        }
                    }
                });
            }
        }
    }

    // ── The write side, mounted (the review's follow-up) ──
    // Two kinds of write answer, and the rule is one. The answers that are id-only - a VOD is created, a recording is
    // finalized, a clip's create answers the clip it reused - carry no number at all: there is nothing to gate and
    // nothing to keep out of a shared cache. Not even the one caller that may read the creator's numbers gets one
    // from them, because there is none to give.
    // The fixture rows carry explicit ids, so the sequences are behind them: a created row would collide with one.
    await raw.prepare("SELECT setval(pg_get_serial_sequence('vods', 'id'), (SELECT MAX(id) FROM vods))").run();
    await raw.prepare("SELECT setval(pg_get_serial_sequence('clips', 'id'), (SELECT MAX(id) FROM clips))").run();

    await check('a VOD is created with its id and nothing else', async () => {
        const r = await post('/vods', appKey, { title: 'A new recording' });
        assert.strictEqual(r.status, 201, r.text.slice(0, 200));
        assert.deepStrictEqual(Object.keys(r.json), ['id'], 'the answer is the id and nothing else');
        assert.strictEqual(r.json.unique_views, undefined, 'no distinct-visitor count');
        assert.strictEqual(r.json.counts, undefined, 'no counts');
    });

    await check('the create answers no count to the caller who may read the creator\'s numbers either', async () => {
        const r = await post('/vods?real=1', { authorization: 'Bearer ' + svcToken() }, { title: 'A recording by a service' });
        assert.strictEqual(r.status, 201, r.text.slice(0, 200));
        assert.deepStrictEqual(Object.keys(r.json), ['id'], 'the answer is the id and nothing else');
        assert.strictEqual(r.json.unique_views, undefined, 'no distinct-visitor count');
        assert.strictEqual(r.json.counts, undefined, 'no counts');
    });

    await check('the finalize of a recording still running answers an id and a status', async () => {
        // The recorder's own map says the VOD is being recorded, so the finalize stops the recorder and answers
        // instead of running the whole remux-and-probe pipeline. The answer is id-only: no count, nothing to gate.
        const recorder = require('../server/vod/recorder');
        for (const alias of ['complete', 'finalize']) {
            const made = await post('/vods', appKey, { title: 'A recording to finalize' });
            assert.strictEqual(made.status, 201, made.text.slice(0, 200));
            const id = made.json.id;
            recorder.activeRecordings.set(id, { filePath: '' });
            const r = await post('/vods/' + id + '/' + alias, appKey);
            recorder.activeRecordings.delete(id);
            assert.strictEqual(r.status, 202, r.text.slice(0, 200));
            assert.deepStrictEqual(Object.keys(r.json).sort(), ['id', 'status'], 'the answer is the id and the status');
            assert.strictEqual(r.json.unique_views, undefined, 'no distinct-visitor count');
            assert.strictEqual(r.json.counts, undefined, 'no counts');
            }
    });

    await check('the clip create that reuses a clip answers an id and a status', async () => {
        // The window is the one the fixture's clip already covers, made for the same person (user 5), so the create
        // answers the clip it reused.
        const body = { vod_id: 1, start_s: 0, end_s: 1, user_id: 5 };
        for (const [callerName, headers] of [['the app key', () => appKey], ['a first-party service', () => ({ authorization: 'Bearer ' + svcToken() })]]) {
            const r = await post('/clips?real=1', headers(), body);
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.deepStrictEqual(Object.keys(r.json).sort(), ['deduplicated', 'id', 'status'], 'the answer is the id and the status');
            assert.strictEqual(r.json.unique_views, undefined, 'no distinct-visitor count for ' + callerName);
            assert.strictEqual(r.json.counts, undefined, 'no counts for ' + callerName);
            }
    });

    await check('the write routes refuse a caller with no key', async () => {
        for (const p of ['/vods', '/clips']) {
            const r = await post(p, {}, { vod_id: 1, start_s: 0, end_s: 1 });
            assert.ok(r.status === 401 || r.status === 403, p + ' is refused without a key (' + r.status + ')');
        }
    });


    // ── The write answers that carry the item ──
    // Three of the write answers answer the item itself: the finalize of a recording, a clip that is made (over a
    // recording or over a VOD) and a clip that is uploaded whole. Each carries the item's counts, so the rule is
    // the read rule: the creator's numbers go to the one caller that asked for them, and an answer that carries
    // them is never kept by a shared cache. An answer that carries none says nothing about the cache - an
    // authenticated write may be private for other reasons - so this test does not ask for that.

    // A VOD with a real file, so the finalize is the whole pipeline (remux, probe, decode, thumbnail).
    const finalizable = async (id) => {
        const file = path.join(process.env.VOD_PATH, 'vod-finalize-' + id + '.webm');
        fs.copyFileSync(path.join(__dirname, 'fixtures', 'watch-bar.webm'), file);
        await raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds, unique_views) OVERRIDING SYSTEM VALUE
                       VALUES (?, 'live', 5, 'A recording to finalize', ?, 1, 'public', 6, 5) RETURNING id`).run([id, file]);
        await record('vod', id);
        return id;
    };

    let finalized = 0;
    for (const alias of ['complete', 'finalize']) {
        for (const [callerName, headers, privileged] of CALLERS) {
            for (const asked of [true, false]) {
                await check(`the finalize answer of ${alias} for ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                    const id = await finalizable(40 + finalized++);
                    const r = await post(`/vods/${id}/${alias}${asked ? '?real=1' : ''}`, headers(), {});
                    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
                    const vod = r.json.vod;
                    assert.ok(vod, 'the answer is the VOD');
                    assert.strictEqual(vod.id, id, 'it is the VOD that was finalized');
                    assert.strictEqual(vod.title, 'A recording to finalize', 'the public fields are there');
                    // The finalize measured the media, so the answer is a ready VOD - not a quarantined one. A
                    // quarantined 200 is a failure dressed as a success (health_status needs_review, the duration
                    // unknown), and this answer may not accept one: the media was given, so it has to be measured.
                    assert.strictEqual(vod.status, 'ready', 'the VOD is ready');
                    assert.strictEqual(vod.health_status, 'ok', 'the media measured clean');
                    assert.strictEqual(vod.duration_source, 'probe', 'the duration was measured, not guessed');
                    assert.strictEqual(vod.duration_seconds, 6, 'the duration is the one the probe measured');
                    assert.strictEqual(vod.is_public, true, 'it is public');
                    assert.ok(vod.counts, 'the public counts are there');
                    assert.strictEqual(typeof vod.counts.views, 'number', 'the public count is a number');
                    assert.strictEqual(vod.counts.views, 1, 'the seeded view count is the one that was recorded');
                    if (asked && privileged) {
                        assert.ok(vod.counts.real, 'the creator\'s real numbers are there');
                        assert.strictEqual(vod.counts.real.plays, 1, 'the seeded play count is there');
                        assert.strictEqual(vod.counts.real.people, 1, 'the seeded people count is there');
                        assert.strictEqual(vod.counts.real.watch_seconds, 30, 'the seeded watch time is there');
                        assert.strictEqual(vod.unique_views, 5, 'the seeded distinct-visitor count is there');
                        assert.match(r.headers.get('cache-control') || '', /private/, 'the answer is private');
                        assert.match(r.headers.get('cache-control') || '', /no-store/, 'and is not stored');
                    } else {
                        assert.strictEqual(vod.counts.real, undefined, 'the creator\'s real numbers are not published');
                        assert.strictEqual(vod.unique_views, undefined, 'the distinct-visitor count is not published');
                    }
                });
            }
        }
    }

    // The duplicate check is generous (the same window within eight seconds, made in the last ten minutes), so
    // every clip the fixture and the earlier cases left behind is moved out of the window first, and the clip a
    // call makes is moved out of the way again, so the next call is fresh too.
    const clearWindow = async () => {
        await raw.prepare('UPDATE clips SET start_time = 900, end_time = 930, duration_seconds = 30').run();
    };
    // The answer of a clip that was made: the clip itself, the public fields of a ready clip, and the creator's
    // count for the one caller that asked. A clip answer carries no counts object at all: the public view count is
    // there (a clip that was just made has none), the creator's real numbers are not, and the distinct-visitor
    // count is there for the one caller that may read it - as a number, not as a field that happens to exist.
    const assertClip = (r, mayRead, why) => {
        assert.ok(r.json.id, 'the clip is there');
        assert.strictEqual(r.json.status, 'ready', 'the clip is ready for ' + why);
        assert.strictEqual(r.json.view_count, 0, 'the public view count is preserved for ' + why);
        assert.strictEqual(r.json.counts, undefined, 'the answer carries no counts object for ' + why);
        if (mayRead) {
            assert.strictEqual(r.json.unique_views, 0, 'the distinct-visitor count is there for ' + why);
            assert.match(r.headers.get('cache-control') || '', /private/, 'the answer is private');
            assert.match(r.headers.get('cache-control') || '', /no-store/, 'and is not stored');
        } else {
            assert.strictEqual(r.json.unique_views, undefined, 'the distinct-visitor count is not published for ' + why);
        }
    };

    for (const [callerName, headers, privileged] of CALLERS) {
        for (const asked of [true, false]) {
            await check(`the clip that is made answers ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                await clearWindow();
                const r = await post('/clips' + (asked ? '?real=1' : ''), headers(), { vod_id: 1, start_s: 2, end_s: 3 });
                assert.strictEqual(r.status, 201, r.text.slice(0, 200));
                assertClip(r, asked && privileged, callerName);
                assert.strictEqual(r.json.vod_id, 1, 'the clip is over the VOD');
                assert.strictEqual(r.json.title, 'Clip: Public', 'the public fields are there');
                assert.strictEqual(r.json.duration_seconds, 1, 'the window is the one that was asked for');
            });
        }
    }

    for (const [callerName, headers, privileged] of CALLERS) {
        for (const asked of [true, false]) {
            await check(`the clip made over a recording answers ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                await clearWindow();
                const r = await post('/clips' + (asked ? '?real=1' : ''), headers(), { vod_id: 30, start_s: 1, end_s: 2, recording_time: 1 });
                assert.strictEqual(r.status, 201, r.text.slice(0, 200));
                assertClip(r, asked && privileged, callerName);
                assert.strictEqual(r.json.recording_id, joinedObject, 'the answer names the recording it is over');
                assert.strictEqual(r.json.time_base, 'recording', 'the window is the recording\'s own');
            });
        }
    }

    for (const [callerName, headers, privileged] of CALLERS) {
        for (const asked of [true, false]) {
            await check(`the clip over a recording that is not joined yet answers ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                // The fixture's first recording has one part, so its joined timeline is not ready: the clip is
                // made over that part, in the part's own time, and the answer names no recording.
                await clearWindow();
                const r = await post('/clips' + (asked ? '?real=1' : ''), headers(), { vod_id: 1, start_s: 1, end_s: 2, recording_time: 1 });
                assert.strictEqual(r.status, 201, r.text.slice(0, 200));
                assertClip(r, asked && privileged, callerName);
                assert.strictEqual(r.json.recording_id, undefined, 'the answer names no recording');
                assert.strictEqual(r.json.time_base, undefined, 'the window is the part\'s own');
            });
        }
    }

    for (const [callerName, headers, privileged] of CALLERS) {
        for (const asked of [true, false]) {
            await check(`the uploaded clip answers ${callerName}${asked ? ' asking for the real numbers' : ''}`, async () => {
                const form = new FormData();
                form.append('video', new Blob([fs.readFileSync(path.join(__dirname, 'fixtures', 'watch-bar.webm'))], { type: 'video/webm' }), 'clip.webm');
                form.append('title', 'An uploaded clip');
                const r = await postForm('/clips' + (asked ? '?real=1' : ''), headers(), form);
                assert.strictEqual(r.status, 201, r.text.slice(0, 200));
                assertClip(r, asked && privileged, callerName);
                assert.strictEqual(r.json.title, 'An uploaded clip', 'the public fields are there');
                assert.ok(r.json.duration_seconds >= 5 && r.json.duration_seconds <= 7, 'the duration is the one the probe measured');
            });
        }
    }

    await new Promise((r) => server.close(r));
    if (failures) { console.error('\n' + failures + ' check(s) failed'); process.exit(1); }
    console.log('media views real gate: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
