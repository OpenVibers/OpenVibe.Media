'use strict';
// Clips: a repeat of the same window is reused only from the same maker. Two people who clip the same moment of a
// recording within minutes each get a clip of their own, which they can open and edit; the same person's repeat still
// answers their own clip (deduplicated), and the app's own clips (no person) are reused only by the app.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-clip-dedupe-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'test-signing-secret', MEDIA_JOBS_ENABLED: '0',
        MEDIA_HLS_ENABLED: '0',
    });
    for (const k of ['EVENTS_URL', 'MEDIA_B2_ENDPOINT', 'MEDIA_R2_ENDPOINT', 'PASTES_MOVED_TO']) process.env[k] = '';

    const db = require('../server/db/database');
    const express = require('express');
    const vodStorage = require('../server/vod/vod-storage');
    await vodStorage.tierConfig.init(vodStorage.DEFAULTS);
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const vodFile = path.join(process.env.VOD_PATH, 'river.webm');
    fs.writeFileSync(vodFile, Buffer.alloc(4096, 1));
    const vodId = Number((await db.createVod({ app_id: 'live', user_id: 5, stream_id: 4811, title: 'River', file_path: vodFile, duration_seconds: 60, visibility: 'public' })).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    const server = http.createServer(app);

    try {
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const call = async (method, p, headers = {}, body) => {
            const h = { ...headers };
            if (body !== undefined) h['content-type'] = 'application/json';
            const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
            const text = await res.text();
            let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
            return { status: res.status, text, json };
        };
        const appKey = { authorization: 'Bearer live-key' };
        const asUser = (id) => ({ ...appKey, 'x-ov-user-id': String(id) });
        const clip = (headers, body = {}) => call('POST', '/api/v1/live/clips', headers, { vod_id: vodId, start_s: 10, end_s: 20, ...body });

        // ── One person clips a moment, privately ──
        const first = await clip(asUser(5), { visibility: 'private', title: 'Mine' });
        assert.ok([201, 202].includes(first.status), first.text);
        const mine = first.json.id;
        const again = await clip(asUser(5), { start_s: 11, end_s: 21 });
        assert.deepStrictEqual([again.status, again.json.id, again.json.deduplicated], [200, mine, true], 'the same person\'s repeat is their own clip');

        // ── Someone else clips the same moment a minute later: a clip of their own ──
        const theirs = await clip(asUser(77), { title: 'Theirs' });
        assert.ok([201, 202].includes(theirs.status), `another person gets a clip of their own: ${theirs.text}`);
        assert.notStrictEqual(theirs.json.id, mine, 'not the first person\'s clip');
        assert.ok(!theirs.json.deduplicated);
        const row = await db.getClipById(theirs.json.id);
        assert.strictEqual(String(row.user_id), '77', 'it is theirs');
        assert.strictEqual((await call('GET', `/api/v1/live/clips/${theirs.json.id}`, asUser(77))).status, 200, 'they can open it');
        const edit = await call('PUT', `/api/v1/live/clips/${theirs.json.id}`, asUser(77), { title: 'Renamed' });
        assert.strictEqual(edit.status, 200, `they can edit it: ${edit.text}`);
        const theirAgain = await clip(asUser(77));
        assert.deepStrictEqual([theirAgain.status, theirAgain.json.id, theirAgain.json.deduplicated], [200, theirs.json.id, true], 'their repeat is their own clip');
        assert.strictEqual((await db.getClipById(mine)).title, 'Mine', 'the first person\'s clip is untouched');

        // ── The app's own clip (no person) is reused by the app only; acting for a person reuses that person's ──
        const byApp = await clip(appKey);
        assert.ok([201, 202].includes(byApp.status), byApp.text);
        assert.ok(![mine, theirs.json.id].includes(byApp.json.id), 'the app\'s own clip, not a person\'s');
        assert.strictEqual((await db.getClipById(byApp.json.id)).user_id, null);
        const appAgain = await clip(appKey);
        assert.deepStrictEqual([appAgain.status, appAgain.json.id], [200, byApp.json.id], 'the app\'s repeat is the app\'s clip');
        const forFive = await clip(appKey, { user_id: 5 });
        assert.deepStrictEqual([forFive.status, forFive.json.id], [200, mine], 'the app acting for a person reuses that person\'s clip');

        console.log('clip dedupe owner: all tests passed');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
