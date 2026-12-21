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
    await raw.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, duration_seconds) OVERRIDING SYSTEM VALUE
                       VALUES (1, 'live', 5, 'Public', ?, 1, 'public', 600) RETURNING id`).run(vodFile);
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status) OVERRIDING SYSTEM VALUE
                       VALUES (10, 'live', 1, 5, 'Public clip', ?, 1, 'public', 'ready') RETURNING id`).run(clipFile);
    // A recording over the VOD: the two aliases read it, and its counts are the VOD's.
    const model = require('../server/objects/model');
    const objectId = await model.createObject({ kind: 'vod', app_id: 'live', owner_user_id: 5, visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 64, metadata: {} });
    await raw.prepare("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'rec-1', 'open')").run(objectId);
    await raw.prepare("INSERT INTO media_recording_parts (recording_object_id, vod_id, seq) VALUES (?, 1, 1)").run(objectId);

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

    await new Promise((r) => server.close(r));
    if (failures) { console.error('\n' + failures + ' check(s) failed'); process.exit(1); }
    console.log('media views real gate: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
