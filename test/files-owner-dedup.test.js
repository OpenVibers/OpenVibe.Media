'use strict';
// v1 Files: an identical upload (same bytes, same name) is deduplicated only onto the caller's own file.
// Two users of one app each get their own row and key; when the first deletes theirs, the second's file is
// still served at /f/<key>. Uploads at the same moment, rows made before the owner tag, and the app's own
// (user-less) uploads keep working.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-files-owner-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'test-signing-secret', MEDIA_JOBS_ENABLED: '0',
    });
    for (const k of ['EVENTS_URL', 'MEDIA_B2_ENDPOINT', 'MEDIA_R2_ENDPOINT', 'PASTES_MOVED_TO']) process.env[k] = '';

    const db = require('../server/db/database');
    const express = require('express');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const raw = db.getDb();

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/files', require('../server/files/routes'));
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);

    try {
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const call = async (method, p, headers = {}, body) => {
            const res = await fetch(base + p, { method, headers, body });
            const text = await res.text();
            let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
            return { status: res.status, text, json };
        };
        const appKey = { authorization: 'Bearer live-key' };
        const asUser = (id) => ({ ...appKey, 'x-ov-user-id': String(id) });
        const put = (headers, name, bytes) => {
            const fd = new FormData();
            fd.append('file', new Blob([Buffer.from(bytes)], { type: 'text/plain' }), name);
            return call('POST', '/api/v1/live/files', headers, fd);
        };
        const del = (headers, key) => call('DELETE', `/api/v1/live/files/${encodeURIComponent(key)}`, headers);
        const served = (key) => call('GET', `/f/${encodeURIComponent(key)}`);

        // ── Two users, one app, the same bytes under the same name ──
        const a = await put(asUser(5), 'same.txt', 'the same bytes');
        assert.strictEqual(a.status, 201, a.text);
        assert.strictEqual(String(a.json.user_id), '5');
        const again = await put(asUser(5), 'same.txt', 'the same bytes');
        assert.deepStrictEqual([again.status, again.json.key, again.json.deduplicated], [200, a.json.key, true], 'the same user\'s repeat upload is their own file');
        const b = await put(asUser(77), 'same.txt', 'the same bytes');
        assert.strictEqual(b.status, 201, `user 77 gets a file of their own, not user 5's: ${b.text}`);
        assert.notStrictEqual(b.json.key, a.json.key, 'its own key');
        assert.strictEqual(String(b.json.user_id), '77');
        assert.ok(!b.json.deduplicated);
        assert.ok(b.json.key.endsWith('-same.txt'), 'the name stays at the end of the key');

        // The first user deletes theirs: the second user's file stays, readable and theirs to delete.
        assert.strictEqual((await del(asUser(5), a.json.key)).status, 200);
        assert.strictEqual((await served(a.json.key)).status, 404, 'user 5\'s file is gone');
        let r = await served(b.json.key);
        assert.deepStrictEqual([r.status, r.text], [200, 'the same bytes'], 'user 77\'s file is still served at /f/<key>');
        r = await call('GET', `/api/v1/live/files/${encodeURIComponent(b.json.key)}`, asUser(77));
        assert.deepStrictEqual([r.status, String(r.json.user_id)], [200, '77']);
        assert.strictEqual((await del(asUser(5), b.json.key)).status, 403, 'user 5 cannot delete user 77\'s file');
        assert.strictEqual((await del(asUser(77), b.json.key)).status, 200, 'user 77 can');
        console.log('✅ two users of one app uploading the same bytes and name each get their own file');

        // ── At the same moment: two users each get their own; one user twice gets one file ──
        const [c8, c9] = await Promise.all([put(asUser(8), 'race.txt', 'race bytes'), put(asUser(9), 'race.txt', 'race bytes')]);
        assert.deepStrictEqual([c8.status, c9.status], [201, 201], `${c8.text} ${c9.text}`);
        assert.notStrictEqual(c8.json.key, c9.json.key);
        assert.deepStrictEqual([String(c8.json.user_id), String(c9.json.user_id)], ['8', '9']);
        const twice = await Promise.all([put(asUser(10), 'race.txt', 'race bytes'), put(asUser(10), 'race.txt', 'race bytes')]);
        assert.deepStrictEqual(twice.map((x) => x.status).sort(), [200, 201], twice.map((x) => x.text).join(' '));
        assert.strictEqual(twice[0].json.key, twice[1].json.key, 'one file for one user');
        assert.strictEqual(Number((await raw.prepare("SELECT COUNT(*) AS n FROM files WHERE original_name = 'race.txt'").get()).n), 3);
        console.log('✅ uploads at the same moment: one file per user');

        // ── A row made before the owner tag (key = <sha>-<name>) ──
        const legacy = await put(appKey, 'old.txt', 'old bytes');          // the app's own upload has the untagged key
        assert.strictEqual(legacy.status, 201, legacy.text);
        assert.strictEqual(legacy.json.user_id, null);
        r = await put(appKey, 'old.txt', 'old bytes');
        assert.deepStrictEqual([r.status, r.json.key, r.json.deduplicated], [200, legacy.json.key, true], 'the app\'s repeat upload is the app\'s file');
        await raw.prepare('UPDATE files SET user_id = 5 WHERE key = ?').run(legacy.json.key);   // as the old release stored a user's file
        r = await put(asUser(5), 'old.txt', 'old bytes');
        assert.deepStrictEqual([r.status, r.json.key, r.json.deduplicated], [200, legacy.json.key, true], 'its owner\'s repeat upload still finds it');
        r = await put(asUser(77), 'old.txt', 'old bytes');
        assert.strictEqual(r.status, 201, `another user gets their own: ${r.text}`);
        assert.notStrictEqual(r.json.key, legacy.json.key);
        r = await put(appKey, 'old.txt', 'old bytes');
        assert.strictEqual(r.status, 409, `the app is not answered with user 5's file: ${r.text}`);
        assert.strictEqual(String((await raw.prepare('SELECT user_id FROM files WHERE key = ?').get(legacy.json.key)).user_id), '5', 'user 5\'s file is unchanged');
        console.log('✅ files stored before the owner tag: found by their owner only');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
